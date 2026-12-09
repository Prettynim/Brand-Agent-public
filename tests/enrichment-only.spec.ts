/**
 * tests/enrichment-only.spec.ts
 *
 * Enrichment Issues answers "is enrichment this merchant's ONLY issue, and if not, what else
 * remains?" — `Enrichment Only?` + `Other Issues Remaining`. Unread is UNKNOWN, never "only".
 *
 * Pure logic — no browser, no network. Run with: npm run test:unit
 */

import { test, expect } from "@playwright/test";
import * as XLSX from "xlsx";
import { buildOutputExcel, categorize, partSheet } from "../tools/modules/mcp-validation";
import { enrichmentOnlyCheck, EXPECTED_STEPS, type PiRow, type StepGap } from "../tools/modules/product-index";

const pi = (over: Partial<PiRow> = {}): PiRow => ({
  adID: "m", verdict: "pass", statusLabel: "OK", errorDetails: "",
  failedSteps: [], skippedSteps: [], missingRequired: [], allSteps: [],
  readinessEnrichmentStatus: "", discussionRead: true,
  ...over,
} as PiRow);

const gap = (step: string, kind: StepGap["kind"] = "missing"): StepGap =>
  ({ step, kind, kindLabel: "", severity: 2, status: "", elapsed: "N/A", detail: "", extra: false });

const none = { brandVoiceMissing: false, clientConfigMissing: false, testFailed: false };

test.describe("enrichmentOnlyCheck", () => {
  test("nothing else wrong — enrichment only", () => {
    expect(enrichmentOnlyCheck(pi(), [], new Set(), none)).toEqual({ verdict: "Enrichment only", issues: [] });
  });

  test("enrichment-named steps are not 'other' issues", () => {
    const r = pi({ failedSteps: [{ stepName: "Enrichment Trigger Index", status: "Failed", errorMessage: "x", verified: "confirmed" }] });
    expect(enrichmentOnlyCheck(r, [gap("Enrichment Pipeline")], new Set(), none).verdict).toBe("Enrichment only");
  });

  test("names every other issue", () => {
    const r = pi({ failedSteps: [{ stepName: "Product Index Creation", status: "Failed", errorMessage: "no index", verified: "confirmed" }] });
    const c = enrichmentOnlyCheck(r, [gap("Search Configuration")], new Set(),
      { brandVoiceMissing: true, clientConfigMissing: true, testFailed: true });
    expect(c.verdict).toBe("Other issues too");
    expect(c.issues).toEqual([
      "Failed step: Product Index Creation — no index",
      "Missing steps: Search Configuration",
      "BrandVoice not enabled", "ClientConfig not enabled", "Test failed",
    ]);
  });

  test("verified-FALSE errors and fleet-wide missing steps are not issues", () => {
    const r = pi({ failedSteps: [{ stepName: "Product Index Creation", status: "Failed", errorMessage: "x", verified: "stale" }] });
    expect(enrichmentOnlyCheck(r, [gap("Metadata Update")], new Set(["Metadata Update"]), none).verdict).toBe("Enrichment only");
  });

  test("unread is UNKNOWN, never enrichment only", () => {
    expect(enrichmentOnlyCheck(undefined, undefined, new Set(), none).verdict).toBe("UNKNOWN — not indexed");
    expect(enrichmentOnlyCheck(pi(), undefined, new Set(), none).verdict).toBe("UNKNOWN — step table not read");
    expect(enrichmentOnlyCheck(pi({ testUnavailable: "Discussion unread" } as Partial<PiRow>), [], new Set(), none).verdict)
      .toBe("Enrichment only — test verdict UNKNOWN");
  });

  test("a known issue still shows when the rest could not be read", () => {
    const c = enrichmentOnlyCheck(undefined, undefined, new Set(), { ...none, brandVoiceMissing: true });
    expect(c).toEqual({ verdict: "Other issues too", issues: ["BrandVoice not enabled"] });
  });
});

test("a gap shared by everyone on the sheet is not fleet-wide while the rest of the fleet ran it", async () => {
  const base = {
    Status: "Shipped", Experience: "MCP", CosmosMetadata: '{"isEligible":"Eligible"}', SafetyCheckStatus: "Safe",
    IsBrandVoiceEnabled: "True", IsClientConfigEnabled: "True",
  };
  const complete = EXPECTED_STEPS.map(e => ({ stepName: e.label, status: "Success", elapsedSec: 1 }));
  const without = complete.filter(s => s.stepName !== "Search Configuration");
  const rows = [
    { ...base, AdID: "listed", EnrichmentStage2Status: "" },
    { ...base, AdID: "done", EnrichmentStage2Status: "Completed" },
  ];
  const parsed = categorize(rows, { sheetName: "Index", sheetNames: ["Index"], reupload: false });
  const wb = XLSX.read(await buildOutputExcel(parsed, [
    pi({ adID: "listed", allSteps: without } as Partial<PiRow>),
    pi({ adID: "done", allSteps: complete, readinessEnrichmentStatus: "Completed" } as Partial<PiRow>),
  ], null), { type: "buffer" });
  const out = XLSX.utils.sheet_to_json<Record<string, string>>(partSheet(wb, "EnrichmentStage2 Issues"));
  const c = out.find(r => r.AdID === "listed")!;
  expect(c["Enrichment Only?"]).toBe("Other issues too");
  expect(c["Other Issues Remaining"]).toContain("Search Configuration");
});

test("the sheet carries both columns", async () => {
  const row = {
    AdID: "m", Status: "Shipped", Experience: "MCP", CosmosMetadata: '{"isEligible":"Eligible"}', SafetyCheckStatus: "Safe",
    EnrichmentStage2Status: "", IsBrandVoiceEnabled: "True", IsClientConfigEnabled: "True",
  };
  const parsed = categorize([row], { sheetName: "Index", sheetNames: ["Index"], reupload: false });
  const r = pi({ failedSteps: [{ stepName: "Search Configuration", status: "Failed", errorMessage: "boom", verified: "confirmed" }] });
  const wb = XLSX.read(await buildOutputExcel(parsed, [r], null), { type: "buffer" });
  const [c] = XLSX.utils.sheet_to_json<Record<string, string>>(partSheet(wb, "EnrichmentStage2 Issues"));
  expect(c["Enrichment Only?"]).toBe("Other issues too");
  expect(c["Other Issues Remaining"]).toContain("Search Configuration");
});
