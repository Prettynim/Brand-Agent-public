/**
 * tests/clarity-project-gap.spec.ts
 *
 * "Clarity Project is missing on the SemantIQ Overview" (2026-09-22, ops) — the fleet-wide
 * check over `CosmosMetadata.clarityProjectId`, the same field `team-map.ts` resolves per
 * adID and reports as "No Clarity Project".
 *
 * The whole point of the check is the three-way split. MISSING (the blob was read and the
 * key is not there) is a finding; UNKNOWN (no CosmosMetadata column, an empty cell, or a
 * blob that will not parse) is a gap in what could be read and must NEVER be counted as
 * missing — sending somebody to create a project that already exists is the failure this
 * guards against.
 *
 * Pure logic — no browser, no network. Run with: npm run test:unit
 */

import { test, expect } from "@playwright/test";
import * as XLSX from "xlsx";
import {
  buildOutputExcel, categorize, clarityProject, clarityProjectGaps,
  extractCosmosClarityProject, type ParsedResult,
} from "../tools/modules/mcp-validation";
import { type PiRow, type StepIssue } from "../tools/modules/product-index";

type Row = Record<string, string>;

const cosmos = (over: Record<string, unknown> = {}) =>
  JSON.stringify({ isEligible: "Eligible", status: "Shipped", createdAt: "2026-08-01T00:00:00Z", ...over });

const row = (over: Partial<Row> & { AdID: string }): Row => ({
  Status: "Shipped", Experience: "MCP", Platform: "Shopify",
  CosmosMetadata: cosmos({ clarityProjectId: "abc123xyz" }),
  SafetyCheckStatus: "Safe", EnrichmentStage2Status: "Completed",
  IsBrandVoiceEnabled: "True", IsClientConfigEnabled: "True",
  ...over,
});

const parse = (rows: Row[]): ParsedResult =>
  categorize(rows, { sheetName: "Index", sheetNames: ["Index"], reupload: false });

// ── 1. The field reader ───────────────────────────────────────────────────────

test.describe("extractCosmosClarityProject", () => {
  test("reads the id out of clean JSON", () => {
    expect(extractCosmosClarityProject(cosmos({ clarityProjectId: "p1" }))).toBe("p1");
  });

  test("reads it out of a blob that will not parse — the regex fallback", () => {
    expect(extractCosmosClarityProject('{"clarityProjectId":"p2", "broken" ')).toBe("p2");
  });

  test('null / "" / "undefined" are not ids — a placeholder is not a linked project', () => {
    for (const v of [null, "", "undefined", "null", "n/a"]) {
      expect(extractCosmosClarityProject(cosmos({ clarityProjectId: v })), String(v)).toBe("");
    }
  });
});

// ── 2. The verdict — MISSING is never UNKNOWN, and never the reverse ─────────

test.describe("clarityProject", () => {
  test("a linked project", () => {
    const v = clarityProject(cosmos({ clarityProjectId: "p1" }), true);
    expect(v.state).toBe("Linked");
    expect(v.projectId).toBe("p1");
  });

  test("the blob was READ and the key is absent — MISSING, the finding", () => {
    const v = clarityProject(cosmos(), true);
    expect(v.state).toBe("MISSING");
    expect(v.reason).toMatch(/no clarityProjectId/i);
  });

  test("no CosmosMetadata column at all — UNKNOWN, never missing", () => {
    const v = clarityProject("", false);
    expect(v.state).toBe("UNKNOWN");
    expect(v.reason).toMatch(/no CosmosMetadata column/i);
  });

  test("an empty cell — UNKNOWN: nothing was read", () => {
    expect(clarityProject("", true).state).toBe("UNKNOWN");
  });

  test("a blob that neither parses nor names the key — UNKNOWN, not proof of absence", () => {
    const v = clarityProject("<!DOCTYPE html> not json at all", true);
    expect(v.state).toBe("UNKNOWN");
    expect(v.reason).toMatch(/UNREADABLE/);
  });
});

// ── 3. The fleet scan ─────────────────────────────────────────────────────────

const FLEET = [
  row({ AdID: "has-project" }),
  row({ AdID: "no-project",      CosmosMetadata: cosmos() }),
  row({ AdID: "no-project-mt",   Status: "Merchant Testing", CosmosMetadata: cosmos({ status: "Merchant Testing" }) }),
  // Out of the export's main scope — still scanned: a merchant has no Clarity project
  // whatever list we keep them on.
  row({ AdID: "no-project-oos",  Status: "Waitlisted", CosmosMetadata: cosmos({ status: "Waitlisted" }) }),
  row({ AdID: "unreadable",      CosmosMetadata: "{{{not json" }),
];

test.describe("clarityProjectGaps", () => {
  test("counts the three states apart and lists only the gaps", () => {
    const cg = clarityProjectGaps(parse(FLEET));
    expect(cg.scanned).toBe(5);
    expect(cg.linked).toBe(1);
    expect(cg.missing).toBe(3);
    expect(cg.unknown).toBe(1);
    // The out-of-scope merchant is counted in `missing` but not in `missingInScope`.
    expect(cg.missingInScope).toBe(2);
    expect(cg.rows.map(r => r.adID)).not.toContain("has-project");
  });

  test("EVERY state is SCANNED, but a carved-out merchant is COUNTED, never listed", () => {
    // An out-of-scope adID may not appear on a sheet that is not its own — the rule six
    // sheets broke in 2026-08-31 (tests/export-scope.spec.ts). So the Waitlisted merchant
    // is in the counts and off the rows, and the count says it is there.
    const cg = clarityProjectGaps(parse(FLEET));
    expect(cg.rows.map(r => r.adID)).not.toContain("no-project-oos");
    expect(cg.carvedOutMissing).toBe(1);
    expect(cg.missing, "it is still counted in the fleet total").toBe(3);
    expect(cg.rows.every(r => r.inScope)).toBe(true);
  });

  test("an UNKNOWN merchant is never LISTED — an unreadable blob is already out of scope", () => {
    // Not an arbitrary choice: UNKNOWN means the CosmosMetadata could not be read, and the
    // same unreadable blob makes `isEligible` unknown, which puts the merchant out of the
    // export's scope. So an UNKNOWN is always a carved-out count, never a listed row.
    const cg = clarityProjectGaps(parse(FLEET));
    expect(cg.unknown).toBe(1);
    expect(cg.unknownInScope).toBe(0);
    expect(cg.carvedOutUnknown).toBe(1);
    expect(cg.rows.map(r => r.adID)).not.toContain("unreadable");
  });

  test("only the in-scope gaps are listed, worst first", () => {
    const cg = clarityProjectGaps(parse(FLEET));
    expect(cg.rows.map(r => r.adID)).toEqual(["no-project", "no-project-mt"]);
    expect(cg.rows.every(r => r.state === "MISSING")).toBe(true);
  });

  test("no CosmosMetadata column ⇒ EVERY row is UNKNOWN and nothing is a finding", () => {
    const noCosmos = FLEET.map(({ CosmosMetadata, ...rest }) => rest as Row);
    const cg = clarityProjectGaps(parse(noCosmos));
    expect(cg.hasCosmosColumn).toBe(false);
    expect(cg.missing).toBe(0);
    expect(cg.unknown).toBe(5);
  });

  test("a merchant-side blocked merchant leaves the list — a blocker outranks the state", () => {
    const cg = clarityProjectGaps(parse(FLEET), ad => ad === "no-project");
    expect(cg.rows.map(r => r.adID), "Shipped does not keep a blocked merchant on a list")
      .not.toContain("no-project");
    expect(cg.missingInScope).toBe(1);
    expect(cg.carvedOutMissing, "…and it is counted on its way out").toBe(2);
    expect(cg.missing, "the fleet total does not move").toBe(3);
  });
});

// ── 4. The workbook ───────────────────────────────────────────────────────────

const piRow = (adID: string, steps: Array<[string, string]>): PiRow => ({
  adID, verdict: "failed", statusLabel: "Blocked on ProductIngestion", errorDetails: "",
  failedSteps: steps.map(([stepName, errorMessage]): StepIssue => ({ stepName, status: "Failed", errorMessage })),
  skippedSteps: [], missingRequired: [], allSteps: [],
  readinessEnrichmentStatus: "", discussionRead: true,
} as PiRow);

test.describe("the export", () => {
  const build = async (rows: Row[], pi: PiRow[] = []) =>
    XLSX.read(await buildOutputExcel(parse(rows), pi, null), { type: "buffer" });
  const aoaOf = (wb: XLSX.WorkBook, name: string) =>
    XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1 }) as (string | number)[][];

  test("the sheet lists the gaps, states the population in its header, and counts in the Summary", async () => {
    const wb  = await build(FLEET);
    const aoa = aoaOf(wb, "No Clarity Project");
    const head = aoa[0].map(String);
    expect(head.find(h => h.startsWith("Clarity Project —")))
      .toMatch(/5 merchant\(s\) scanned: 1 linked · 3 MISSING · 1 UNKNOWN · 2 gap\(s\) on carved-out merchants COUNTED here, NOT listed/);
    expect(aoa.slice(1).map(r => String(r[0])).sort())
      .toEqual(["no-project", "no-project-mt"]);

    const sum = aoaOf(wb, "Summary").map(r => [String(r[0] ?? ""), r[1]] as [string, unknown]);
    const find = (needle: string) => sum.find(([k]) => k.includes(needle));
    expect(find("Clarity Project MISSING on the SemantIQ Overview")?.[1]).toBe(3);
    expect(find("of those, in export scope")?.[1]).toBe(2);
    expect(find("on carved-out merchants — counted, NOT listed")?.[1]).toBe(1);
    expect(find("Clarity Project UNKNOWN")?.[1]).toBe(1);
    expect(find("Clarity Project linked")?.[1]).toBe(1);
  });

  test("written even when EVERY merchant has a project — 'no rows' must not read as 'not checked'", async () => {
    const wb  = await build([row({ AdID: "has-project" })]);
    const aoa = aoaOf(wb, "No Clarity Project");
    expect(aoa).toHaveLength(1);                       // header only
    expect(aoa[0].map(String).find(h => h.startsWith("Clarity Project —")))
      .toMatch(/1 linked · 0 MISSING · 0 UNKNOWN/);
  });

  test("a merchant-side blocked merchant is off the sheet, and the header still counts it", async () => {
    const blockedText = "WooCommerce credentials not found for advertiser no-project";
    const wb  = await build(FLEET, [piRow("no-project", [["productIngestion", blockedText]])]);
    const aoa = aoaOf(wb, "No Clarity Project");
    expect(aoa.slice(1).map(r => String(r[0]))).not.toContain("no-project");
    expect(aoa[0].map(String).find(h => h.startsWith("Clarity Project —")))
      .toMatch(/3 MISSING · 1 UNKNOWN · 3 gap\(s\) on carved-out merchants/);
  });
});
