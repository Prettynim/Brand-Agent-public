/**
 * tests/ui-mismatch.spec.ts
 *
 * SemantIQ UI Mismatch (2026-10-12): the portal contradicting itself for one merchant.
 * Anchor — nei9t7-pf.myshopify.com: Onboarding tab "Enrichment Pipeline: Success" while the
 * Readiness tab and the Failed-Steps rollup say "Enrichment Stage 2 status: NotStarted".
 * The payload below is that merchant's live shape (enrichment keys only).
 *
 * Pure logic — no browser, no network. Run with: npm run test:unit
 */

import { test, expect } from "@playwright/test";
import * as XLSX from "xlsx";
import { buildOutputExcel, categorize, type ParsedResult } from "../tools/modules/mcp-validation";
import { partSheet, mergedSheetOf, readSheetPart } from "../tools/modules/mcp-validation";
import { analyzeSteps, uiMismatches, type PiRow } from "../tools/modules/product-index";

const BFAB = {
  onboardingSummary: { steps: {
    enrichment: { stepName: "Enrichment Pipeline", success: true, timestamp: "2026-10-10T11:42:58.955359Z",
                  elapsedTimeSeconds: 0.145, startTimestamp: "2026-10-10T11:42:58.8003817Z", endTimestamp: "2026-10-10T11:42:58.9458781Z" },
  } },
  onboardingStepsStatus: { steps: {
    enrichment:           { timestamp: "2026-10-12T17:46:18.6965471Z", stepName: "Enrichment Pipeline", status: "InProgress" },
    enrichmentCompletion: { timestamp: "2026-10-10T11:42:59.0161099Z", stepName: "Enrichment Complete Callback", status: "Started" },
  } },
  onboardingOverallStatus: { isCompletedSuccessfully: false, missingSteps: [], failedSteps: ["Enrichment Stage 2 status: NotStarted"] },
};

const rowFrom = (payload: unknown, readiness: string | undefined, adID = "nei9t7-pf.myshopify.com"): PiRow =>
  ({ adID, verdict: "pass", statusLabel: "OK", errorDetails: "", ...analyzeSteps(payload, readiness ?? ""),
     ...(readiness !== undefined ? { readinessEnrichmentStatus: readiness } : {}) } as PiRow);

test("nei9t7-pf: Pipeline Success + Stage 2 NotStarted is flagged once, with both surfaces named", () => {
  const mm = uiMismatches(rowFrom(BFAB, "NotStarted"))!;
  expect(mm.map(m => m.check)).toEqual(["pipeline_success_e2_not_started"]);
  expect(mm[0].shows).toMatch(/Enrichment Pipeline: Success/);
  expect(mm[0].butShows).toMatch(/Stage 2: NotStarted/);
  expect(mm[0].detail).toMatch(/InProgress/);
});

test("the step table's Success survives the merge — the status container no longer hides it", () => {
  const pipe = rowFrom(BFAB, "NotStarted").allSteps!.find(s => s.stepName === "Enrichment Pipeline")!;
  expect(pipe).toMatchObject({ success: true, tableStatus: "InProgress", status: "InProgress" });
});

test("the rollup alone is enough when Readiness was not read", () => {
  expect(uiMismatches(rowFrom(BFAB, undefined))!.map(m => m.check)).toEqual(["pipeline_success_e2_not_started"]);
});

test("Stage 2 null with Pipeline Success is its own check; Queued is in flight, not a mismatch", () => {
  const noRollup = { ...BFAB, onboardingOverallStatus: { isCompletedSuccessfully: false, missingSteps: [], failedSteps: [] } };
  expect(uiMismatches(rowFrom(noRollup, ""))!.map(m => m.check)).toContain("pipeline_success_e2_blank");
  expect(uiMismatches(rowFrom(noRollup, "Queued"))).toEqual([]);
});

test("Readiness Completed while the callback never completed", () => {
  const ok = { ...BFAB, onboardingOverallStatus: { isCompletedSuccessfully: true, missingSteps: [], failedSteps: [] } };
  expect(uiMismatches(rowFrom(ok, "Completed"))!.map(m => m.check)).toEqual(["readiness_vs_onboarding_e2"]);
});

test("one step, Success in the summary but Failed in the status container", () => {
  const p = {
    onboardingSummary: { steps: { productIngestion: { stepName: "Product Ingestion", success: true } } },
    onboardingStepsStatus: { steps: { productIngestion: { stepName: "Product Ingestion", status: "Failed" } } },
    onboardingOverallStatus: { isCompletedSuccessfully: false, missingSteps: [], failedSteps: [] },
  };
  expect(uiMismatches(rowFrom(p, undefined))!.map(m => m.check)).toContain("step_summary_vs_status");
});

test("'Completed Successfully: Yes' with a non-empty missing list", () => {
  const p = { onboardingSummary: { steps: {} }, onboardingStepsStatus: { steps: {} },
              onboardingOverallStatus: { isCompletedSuccessfully: true, missingSteps: ["MetadataUpdate"], failedSteps: [] } };
  expect(uiMismatches(rowFrom(p, undefined))!.map(m => m.check)).toEqual(["fully_onboarded_with_failures"]);
});

test("UNKNOWN ≠ consistent: a never-analysed payload answers undefined", () => {
  expect(uiMismatches(undefined)).toBeUndefined();
  expect(uiMismatches({ adID: "x" } as PiRow)).toBeUndefined();
});

test.describe("the 'SemantIQ UI Mismatch' sheet", () => {
  const row = (AdID: string) => ({ AdID, Status: "Shipped", Experience: "MCP", CosmosMetadata: '{"isEligible":"Eligible"}',
    SafetyCheckStatus: "Safe", EnrichmentStage2Status: "NotStarted", IsBrandVoiceEnabled: "True", IsClientConfigEnabled: "True" });
  const parse = (ads: string[]): ParsedResult => categorize(ads.map(row), { sheetName: "Index", sheetNames: ["Index"], reupload: false });

  test("lists the anchor merchant and reports per check in the Summary", async () => {
    const wb = XLSX.read(await buildOutputExcel(parse(["nei9t7-pf.myshopify.com"]), [rowFrom(BFAB, "NotStarted")], null), { type: "buffer" });
    const rows = XLSX.utils.sheet_to_json<Record<string, string>>(partSheet(wb, "SemantIQ UI Mismatch"));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ adID: "nei9t7-pf.myshopify.com", Status: "Shipped", Step: "Enrichment Pipeline" });
    expect(rows[0].Check).toMatch(/Stage 2 NotStarted/);
    const summary = (XLSX.utils.sheet_to_json(partSheet(wb, "Summary"), { header: 1, blankrows: false }) as unknown[][]).flat().join("\n");
    expect(summary).toContain("SEMANTIQ UI MISMATCH");
  });

  test("written even when EMPTY", async () => {
    const wb = XLSX.read(await buildOutputExcel(parse(["a.myshopify.com"]), [rowFrom(BFAB, "Completed", "a.myshopify.com")].map(r => ({ ...r, allSteps: [], verify: undefined })), null), { type: "buffer" });
    expect(wb.SheetNames).toContain(mergedSheetOf("SemantIQ UI Mismatch"));
    expect(readSheetPart(wb, "SemantIQ UI Mismatch")[0]?.length, "its header survives the merge").toBeGreaterThan(0);
  });
});
