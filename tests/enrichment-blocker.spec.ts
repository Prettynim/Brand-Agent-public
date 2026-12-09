/**
 * tests/enrichment-blocker.spec.ts
 *
 * The "Enrichment Blocker" column on the EnrichmentStage2 Issues sheet used to go BLANK,
 * and a blank meant five different things at once:
 *
 *   1. the step that failed was not an *ingestion* step (only /ingest/ was scanned)
 *   2. a required step is MISSING rather than failed — it has no row to scan
 *   3. the merchant was never covered by the index run, so nothing was read
 *   4. the Discussion could not be read, so an "enrichment skipped" reason could not show
 *   5. genuinely nothing wrong — enrichment just never ran (a RETRIGGER candidate)
 *
 * (1) and (2) are real blockers that were being hidden; (3) and (4) are UNKNOWN; only
 * (5) is "no cause", and it is the actionable one. The column is never blank now and
 * `Blocker Source` splits the five.
 *
 * Pure logic — no browser, no network. Run with: npm run test:unit
 */

import { test, expect } from "@playwright/test";
import * as XLSX from "xlsx";
import { buildOutputExcel, categorize, type ParsedResult } from "../tools/modules/mcp-validation";
import { partSheet, mergedSheetOf } from "../tools/modules/mcp-validation";
import { analyzeSteps, type PiRow, type StepIssue } from "../tools/modules/product-index";

type Row = Record<string, string>;

/** A live, in-scope MCP merchant whose enrichment is Missing. */
const row = (over: Partial<Row> & { AdID: string }): Row => ({
  Status: "Shipped", Experience: "MCP", CosmosMetadata: '{"isEligible":"Eligible"}', SafetyCheckStatus: "Safe",
  EnrichmentStage2Status: "", IsBrandVoiceEnabled: "True", IsClientConfigEnabled: "True",
  ...over,
});

const pi = (over: Partial<PiRow> & { adID: string }): PiRow => ({
  verdict: "pass", statusLabel: "OK", errorDetails: "",
  failedSteps: [], skippedSteps: [], missingRequired: [], allSteps: [],
  readinessEnrichmentStatus: "",       // → Missing
  discussionRead: true,
  ...over,
} as PiRow);

const step = (stepName: string, errorMessage = "boom", verified: StepIssue["verified"] = "confirmed"): StepIssue =>
  ({ stepName, status: "Failed", errorMessage, verified });

const parse = (rows: Row[]): ParsedResult =>
  categorize(rows, { sheetName: "Index", sheetNames: ["Index"], reupload: false });

const sheet = async (rows: Row[], piRows: PiRow[] | null) => {
  const wb = XLSX.read(await buildOutputExcel(parse(rows), piRows, null), { type: "buffer" });
  return XLSX.utils.sheet_to_json<Record<string, string>>(partSheet(wb, "EnrichmentStage2 Issues"));
};
const cellFor = async (adID: string, piRows: PiRow[] | null) =>
  (await sheet([row({ AdID: adID })], piRows)).find(r => r.AdID === adID)!;

// ── The bug: only /ingest/ steps were ever scanned ─────────────────────────────

test.describe("a failed step that is not an INGESTION step is still the blocker", () => {
  const cases: [string, string][] = [
    ["Product Index Creation",     "no available index resources in any region"],
    ["Advertiser eligibility check", "NotEligible/InProgress"],
    ["Enrichment Trigger Index",   "Milvus timeout after 30s"],
    ["Shop Policies Configuration", "policy fetch returned 500"],
    ["Milvus Collection Index Creation", "failed to validate storage resources"],
  ];
  for (const [stepName, err] of cases) {
    test(`${stepName} — was blank, now names the step and the error`, async () => {
      const c = await cellFor("m", [pi({ adID: "m", failedSteps: [step(stepName, err)] })]);
      expect(c["Enrichment Blocker"]).toContain(stepName);
      expect(c["Enrichment Blocker"]).toContain(err);
      expect(c["Blocker Source"]).toBe("Failed step (other)");
    });
  }

  // The error text here has to be one that is OURS. Since 2026-08-31 a merchant-side
  // ingest blocker is excluded from every sheet, so a merchant carrying one would have no
  // row on EnrichmentStage2 Issues at all and this rule could not be observed.
  test("an ingestion failure still wins over a later step — it is the upstream gate", async () => {
    const c = await cellFor("m", [pi({ adID: "m", failedSteps: [
      step("Product Index Creation", "no index resources"),
      step("Product Ingestion", "Shopify API error: 502 Bad Gateway"),
    ] })]);
    expect(c["Enrichment Blocker"]).toContain("Product Ingestion");
    expect(c["Enrichment Blocker"]).toContain("502 Bad Gateway");
    expect(c["Enrichment Blocker"]).toContain("+1 more failed step");
    expect(c["Blocker Source"]).toBe("Failed step (ingestion)");
  });

  test("a failed step with no error text says THAT, rather than reading blank", async () => {
    const c = await cellFor("m", [pi({ adID: "m", failedSteps: [step("Search Configuration", "")] })]);
    expect(c["Enrichment Blocker"]).toContain("Search Configuration");
    expect(c["Enrichment Blocker"]).toContain("no error text");
  });

  test("a verified FALSE error is never reported as the blocker", async () => {
    const c = await cellFor("m", [pi({ adID: "m", failedSteps: [
      step("Product Index Creation", "no available index resources", "stale"),
    ] })]);
    expect(c["Enrichment Blocker"]).not.toContain("no available index resources");
    expect(c["Enrichment Blocker"]).toContain("verified FALSE");
    expect(c["Blocker Source"]).toBe("No blocker — RETRIGGER");
  });
});

// ── A step that is MISSING has no row to scan ─────────────────────────────────

test("a MISSING required step is reported — it never had a row to fail on", async () => {
  const c = await cellFor("m", [pi({ adID: "m", missingRequired: ["AdvertiserEnrichmentConfig"] })]);
  expect(c["Enrichment Blocker"]).toContain("AdvertiserEnrichmentConfig");
  expect(c["Enrichment Blocker"]).toContain("MISSING");
  expect(c["Blocker Source"]).toBe("Missing step");
});

// ── UNKNOWN is never rendered as "no cause" ───────────────────────────────────

test.describe("the two UNKNOWNs say which they are", () => {
  test("a merchant the index run never covered", async () => {
    const c = await cellFor("m", []);          // index ran, but produced no row for it
    expect(c["Enrichment Blocker"]).toContain("UNKNOWN");
    expect(c["Enrichment Blocker"]).toContain("not covered by the index run");
    expect(c["Blocker Source"]).toBe("UNKNOWN — not indexed");
  });

  test("a merchant whose Discussion could not be read", async () => {
    const c = await cellFor("m", [pi({ adID: "m", discussionRead: false })]);
    expect(c["Enrichment Blocker"]).toContain("UNKNOWN");
    expect(c["Enrichment Blocker"]).toContain("Discussion was NOT read");
    expect(c["Blocker Source"]).toBe("UNKNOWN — discussion not read");
  });

  test("an unreadable onboarding payload", async () => {
    const c = await cellFor("m", [pi({
      adID: "m", verdict: "unknown", statusLabel: "Product Index Unknown",
      errorDetails: "onboarding-summary HTTP 500",
    })]);
    expect(c["Enrichment Blocker"]).toContain("UNKNOWN");
    expect(c["Enrichment Blocker"]).toContain("HTTP 500");
    expect(c["Blocker Source"]).toBe("UNKNOWN — payload unreadable");
  });
});

// ── The one case that really is "no cause" ────────────────────────────────────

test("a clean payload with the Discussion read is a RETRIGGER candidate, and says so", async () => {
  const c = await cellFor("m", [pi({ adID: "m" })]);
  expect(c["Enrichment Blocker"]).toContain("No blocker found");
  expect(c["Enrichment Blocker"]).toContain("RETRIGGER");
  expect(c["Blocker Source"]).toBe("No blocker — RETRIGGER");
});

// ── The behaviour that must NOT have changed ──────────────────────────────────

test.describe("existing rules are untouched", () => {
  test("Missing on a NOT-live merchant is still expected by design", async () => {
    const rows = [row({ AdID: "m", Status: "Processing" })];
    const c = (await sheet(rows, [pi({ adID: "m" })])).find(r => r.AdID === "m")!;
    expect(c["Enrichment Blocker"]).toContain("Not shipped — rollout 0%");
    expect(c["Blocker Source"]).toBe("Expected (not live)");
  });

  test("a real failure outranks the by-design line even on a non-live merchant", async () => {
    const rows = [row({ AdID: "m", Status: "Processing" })];
    const c = (await sheet(rows, [pi({ adID: "m", failedSteps: [step("Product Ingestion", "Shopify 502")] })]))
      .find(r => r.AdID === "m")!;
    expect(c["Enrichment Blocker"]).toContain("Shopify 502");
    expect(c["Blocker Source"]).toBe("Failed step (ingestion)");
  });

  test("an enrichment-skipped reason from the Discussion is still surfaced verbatim", async () => {
    const c = await cellFor("m", [pi({ adID: "m", enrichSkipReason: "already_triggered", enrichSkipAt: "2026-08-20T13:00:00Z" })]);
    expect(c["Enrichment Blocker"]).toContain("already_triggered");
    expect(c["Blocker Source"]).toBe("Enrichment skipped (discussion)");
  });

  test("not_live routes to the by-design text, not to the skip-reason text", async () => {
    const rows = [row({ AdID: "m", Status: "Processing" })];
    const c = (await sheet(rows, [pi({ adID: "m", enrichSkipReason: "not_live" })])).find(r => r.AdID === "m")!;
    expect(c["Enrichment Blocker"]).toContain("Not shipped — rollout 0%");
  });
});

// ── The invariant ─────────────────────────────────────────────────────────────

test("NO row on the sheet has a blank Enrichment Blocker", async () => {
  const rows = [
    row({ AdID: "not-indexed" }),
    row({ AdID: "other-step" }),
    row({ AdID: "missing-step" }),
    row({ AdID: "no-discussion" }),
    row({ AdID: "clean" }),
    row({ AdID: "failed-enr", EnrichmentStage2Status: "Failed" }),
    row({ AdID: "processing", Status: "Processing" }),
    row({ AdID: "in-progress" }),
  ];
  const piRows = [
    pi({ adID: "other-step",    failedSteps: [step("Product Index Creation", "no index resources")] }),
    pi({ adID: "missing-step",  missingRequired: ["AdvertiserEnrichmentConfig"] }),
    pi({ adID: "no-discussion", discussionRead: false }),
    pi({ adID: "clean" }),
    pi({ adID: "failed-enr",    readinessEnrichmentStatus: "Failed" }),
    pi({ adID: "processing" }),
    pi({ adID: "in-progress",   readinessEnrichmentStatus: "Queued" }),
  ];
  const rowsOut = await sheet(rows, piRows);
  expect(rowsOut.length).toBeGreaterThanOrEqual(8);
  for (const r of rowsOut) {
    expect((r["Enrichment Blocker"] ?? "").trim(), `${r.AdID} has a blank blocker`).not.toBe("");
    expect((r["Blocker Source"] ?? "").trim(), `${r.AdID} has a blank source`).not.toBe("");
  }
});

test("the sheet's columns did not drift", async () => {
  const wb = XLSX.read(await buildOutputExcel(parse([row({ AdID: "m" })]), [pi({ adID: "m" })], null), { type: "buffer" });
  const aoa = XLSX.utils.sheet_to_json<string[]>(partSheet(wb, "EnrichmentStage2 Issues"), { header: 1, blankrows: false });
  expect(aoa[0]).toContain("Blocker Source");
  expect(aoa[0]).toContain("Enrichment Blocker");
  expect(new Set(aoa[0]).size).toBe(aoa[0].length);
  for (const r of aoa.slice(1)) expect(r.length).toBeLessThanOrEqual(aoa[0].length);
});

// ── The real payload shape reaches the column ─────────────────────────────────

test("a productIndexCreation failure read from a real payload lands in the column", async () => {
  const a = analyzeSteps({
    onboardingSummary: {
      steps: {
        productIngestion: { stepName: "Product Ingestion", success: true },
        productIndexCreation: { stepName: "Product Index Creation", success: false,
          errorMessage: "Index creation failed for advertiser m: no available index resources in any region." },
      },
    },
    onboardingOverallStatus: { failedSteps: [], missingSteps: [] },
  });
  const c = await cellFor("m", [pi({
    adID: "m", verdict: "failed", statusLabel: "Product Index Failed",
    failedSteps: a.failedSteps, allSteps: a.allSteps, verify: a.verify,
  })]);
  expect(c["Enrichment Blocker"]).toContain("Product Index Creation");
  expect(c["Enrichment Blocker"]).toContain("no available index resources");
});
