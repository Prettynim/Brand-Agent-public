/**
 * tests/merged-sheets.spec.ts
 *
 * "combine the multiple sheets if that is relative, so we can have less sheets" and "easily
 * check if onboarding message appeared as partial onboarding … only Partial or In Progress"
 * (2026-10-20, ops).
 *
 * Pinned: every MERGED_SHEETS part is gone as a tab and present as a `Kind`; the merged sheet
 * carries every part's columns (nothing deleted); the guide lists every Kind with its rows,
 * 0 included; `readSheetPart` gives the old sheet back exactly; and the Partial / In Progress
 * list takes only the portal's not-finished verdict — never Fully Onboarded, never UNKNOWN.
 *
 * Pure logic — no browser, no network. Run with: npm run test:unit
 */

import { test, expect } from "@playwright/test";
import * as XLSX from "xlsx";
import { buildOutputExcel, categorize, MERGED_SHEETS, readSheetPart, type ParsedResult } from "../tools/modules/mcp-validation";
import { onboardingProgress, type PiRow, type StepIssue } from "../tools/modules/product-index";

type Row = Record<string, string>;
const row = (over: Partial<Row> & { AdID: string }): Row => ({
  Status: "Processing", Experience: "MCP", Platform: "Shopify",
  CosmosMetadata: '{"isEligible":"Eligible","clarityProjectId":"p1"}',
  SafetyCheckStatus: "Safe", EnrichmentStage2Status: "",
  IsBrandVoiceEnabled: "True", IsClientConfigEnabled: "True",
  ...over,
});
const parse = (rows: Row[]): ParsedResult =>
  categorize(rows, { sheetName: "Index", sheetNames: ["Index"], reupload: false });
const pi = (adID: string, over: Partial<PiRow> = {}): PiRow => ({
  adID, verdict: "pass", statusLabel: "Completed", errorDetails: "",
  failedSteps: [] as StepIssue[], skippedSteps: [], missingRequired: [], allSteps: [],
  discussionRead: true, testStatus: "not_run",
  ...over,
} as PiRow);

const ROWS = [row({ AdID: "partial.myshopify.com" }), row({ AdID: "inprog.myshopify.com", Status: "Merchant Testing" }),
              row({ AdID: "done.myshopify.com" }), row({ AdID: "unknown.myshopify.com" })];
const PI = [
  pi("partial.myshopify.com", { onboardingFully: false, onboardingStatusDetail: "status: Partially Onboarded",
    failedSteps: [{ stepName: "Product Ingestion", status: "Failed", errorMessage: "Shopify returned 500" } as StepIssue] }),
  pi("inprog.myshopify.com", { onboardingFully: false, onboardingStatusDetail: "status: In Progress", missingRequired: ["Webhook Registration"] }),
  pi("done.myshopify.com", { onboardingFully: true, onboardingStatusDetail: "Fully Onboarded" }),
  pi("unknown.myshopify.com"),
];
const build = async () => XLSX.read(await buildOutputExcel(parse(ROWS), PI, null), { type: "buffer" });

test.describe("onboardingProgress", () => {
  test("Partial · In Progress · never Fully Onboarded or UNKNOWN", () => {
    expect(onboardingProgress(PI[0])).toBe("Partial");
    expect(onboardingProgress(PI[1])).toBe("In Progress");
    expect(onboardingProgress(PI[2])).toBeUndefined();
    expect(onboardingProgress(PI[3])).toBeUndefined();
    expect(onboardingProgress(undefined)).toBeUndefined();
  });
});

test.describe("merged sheets", () => {
  test("no part is its own tab any more; every merged sheet leads with Kind · adID", async () => {
    const wb = await build();
    for (const [merged, parts] of Object.entries(MERGED_SHEETS)) {
      for (const p of parts) if (p !== merged) expect(wb.SheetNames, p).not.toContain(p);
      if (!wb.Sheets[merged]) continue;
      const head = XLSX.utils.sheet_to_json<string[]>(wb.Sheets[merged], { header: 1 })[0];
      expect(head[0]).toBe("Kind");
    }
    expect(wb.SheetNames.some(n => n.startsWith("~")), "no staging placeholder leaks").toBe(false);
  });

  test("the Partial / In Progress list: the portal's message, verbatim, and where to start", async () => {
    const part = readSheetPart(await build(), "Onboarding Partial / In Progress");
    const [head, ...rows] = part;
    const col = (n: string) => head.indexOf(n);
    expect(rows.map(r => r[0]).sort()).toEqual(["inprog.myshopify.com", "partial.myshopify.com"]);
    const p = rows.find(r => r[0] === "partial.myshopify.com")!;
    expect(p[col("Onboarding Status (portal)")]).toBe("Partial");
    expect(p[col("Portal Message (verbatim)")]).toContain("Partially Onboarded");
    expect(p[col("Look At First")]).toBe("FAILED: Product Ingestion");
    expect(p[col("Error (verbatim)")]).toBe("Shopify returned 500");
    const ip = rows.find(r => r[0] === "inprog.myshopify.com")!;
    expect(ip[col("Onboarding Status (portal)")]).toBe("In Progress");
    expect(ip[col("Look At First")]).toBe("MISSING: Webhook Registration");
  });

  test("a merchant on Partial / In Progress AND Onboarding Failures is ONE row (2026-12-07)", async () => {
    const wb = await build();
    const merged = XLSX.utils.sheet_to_json<Record<string, string>>(wb.Sheets["Onboarding Failures"]);
    const mine = merged.filter(r => r.adID === "partial.myshopify.com");
    expect(mine, "no duplicate row").toHaveLength(1);
    expect(mine[0].Kind).toBe("Onboarding Partial / In Progress + Onboarding Failures");
    expect(mine[0]["Look At First"]).toBe("FAILED: Product Ingestion");      // Partial part's column
    // …and each part still reads back with the merchant on it.
    expect(readSheetPart(wb, "Onboarding Failures").slice(1).map(r => r[0])).toContain("partial.myshopify.com");
    expect(readSheetPart(wb, "Onboarding Partial / In Progress").slice(1).map(r => r[0])).toContain("partial.myshopify.com");
  });

  test("an EMPTY part's columns are hidden, and its 'why empty' sentence is in the guide, not a header (2026-12-07)", async () => {
    // No probe ran (null) ⇒ Store Unavailable (Confirmed) has 0 rows.
    const wb = XLSX.read(await buildOutputExcel(parse(ROWS), PI, null), { type: "buffer", cellStyles: true });
    const ws = wb.Sheets["Merchant-Side Ingestion"];
    const head = XLSX.utils.sheet_to_json<string[]>(ws, { header: 1 })[0].map(String);
    const move = head.findIndex(h => h.startsWith("Move?"));
    expect(move).toBeGreaterThanOrEqual(0);
    expect(head[move]).toBe("Move? — NOT PROBED (UNKNOWN)");                 // a tag, not a paragraph
    expect(ws["!cols"]?.[move]?.hidden, "empty part ⇒ its column is hidden").toBe(true);
    expect(ws["!cols"]?.[head.indexOf("adID")]?.hidden ?? false).toBe(false); // identity never hidden
    const vs = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets["Visual Summary"], { header: 1 }).map(r => (r ?? []).map(String));
    const at = vs.findIndex(r => (r[0] ?? "").includes("↳ Kind = Store Unavailable (Confirmed)"));
    expect(vs[at][1]).toBe("0");
    expect(vs[at + 1][0]).toContain("NOT PROBED — the storefront probe is opt-in");
  });

  test("the guide lists every Kind with its rows — an empty part still says 0", async () => {
    const wb = await build();
    const vs = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets["Visual Summary"], { header: 1 }).map(r => (r ?? []).map(String));
    const kinds = vs.filter(r => (r[0] ?? "").trim().startsWith("↳ Kind = "));
    expect(kinds.some(r => r[0].includes("Onboarding Partial / In Progress") && r[1] === "2")).toBe(true);
    expect(kinds.some(r => r[1] === "0"), "a zero-row Kind is still listed").toBe(true);
  });
});

// ── G5 — one JS-unknown worklist (2026-12-07, §4.5) ─────────────────────────────

test.describe("JS Unknown sheet", () => {
  const JS_ROWS = [row({ AdID: "blank.myshopify.com", IsJSEnabled: "" }), row({ AdID: "unk.myshopify.com", IsJSEnabled: "Unknown" }),
                   row({ AdID: "on.myshopify.com", IsJSEnabled: "True" }), row({ AdID: "off.myshopify.com", IsJSEnabled: "False" })];
  const JS_PI = [pi("blank.myshopify.com"), pi("unk.myshopify.com"), pi("on.myshopify.com"), pi("off.myshopify.com")];

  test("only a blank / Unknown flag is listed — true and false are verdicts, not unknowns", async () => {
    const wb = XLSX.read(await buildOutputExcel(parse(JS_ROWS), JS_PI, null), { type: "buffer" });
    const rows = XLSX.utils.sheet_to_json<Record<string, string>>(wb.Sheets["JS Unknown"]);
    expect(rows.map(r => r.adID).sort()).toEqual(["blank.myshopify.com", "unk.myshopify.com"]);
    const u = rows.find(r => r.adID === "unk.myshopify.com")!;
    expect(u["IsJSEnabled (portal)"]).toBe("Unknown — UNKNOWN");
    expect(u["Latest Ingestion Step"]).toBe("none — no ingestion error");
    expect(u["Recommended Move"]).toMatch(/Check JS by hand/);
  });

  test("not indexed is UNKNOWN, never a move", async () => {
    const wb = XLSX.read(await buildOutputExcel(parse(JS_ROWS), [], null), { type: "buffer" });
    const rows = XLSX.utils.sheet_to_json<Record<string, string>>(wb.Sheets["JS Unknown"]);
    expect(rows.every(r => /^UNKNOWN — not indexed/.test(r["Recommended Move"]))).toBe(true);
  });
});
