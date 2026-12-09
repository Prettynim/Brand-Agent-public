/**
 * tests/green-test-not-run.spec.ts
 *
 * "Find all readiness green but test not run, so I can sort the queue the tests."
 * (2026-10-20, ops.) `greenTestNotRun()` is the queue; the `Green - Test Not Run` sheet
 * writes it in order. Pinned: only green + no verdict; tiers Queue now → Confirm first
 * (UNKNOWN verdict / enrichment disagreement) → Not testable (IsJSEnabled false); a blank
 * IsJSEnabled is UNKNOWN and NOT cut; band first inside a tier, oldest enrichment first.
 *
 * Pure logic — no browser, no network. Run with: npm run test:unit
 */

import { test, expect } from "@playwright/test";
import * as XLSX from "xlsx";
import { buildOutputExcel, categorize, greenTestNotRun, type ParsedResult } from "../tools/modules/mcp-validation";
import { type PiRow, type StepIssue } from "../tools/modules/product-index";

type Row = Record<string, string>;
const row = (over: Partial<Row> & { AdID: string }): Row => ({
  Status: "Shipped", Experience: "MCP", Platform: "Shopify",
  CosmosMetadata: '{"isEligible":"Eligible","clarityProjectId":"p1"}',
  SafetyCheckStatus: "Safe", EnrichmentStage2Status: "Completed",
  IsBrandVoiceEnabled: "True", IsClientConfigEnabled: "True",
  ...over,
});
const parse = (rows: Row[]): ParsedResult =>
  categorize(rows, { sheetName: "Index", sheetNames: ["Index"], reupload: false });

const pi = (adID: string, over: Partial<PiRow> = {}): PiRow => ({
  adID, verdict: "pass", statusLabel: "Completed", errorDetails: "",
  failedSteps: [] as StepIssue[], skippedSteps: [], missingRequired: [], allSteps: [],
  readinessEnrichmentStatus: "Completed", enrichmentStage2Status: "Completed",
  readinessEnrichmentAt: "2026-10-10T00:00:00Z",
  discussionRead: true, testStatus: "not_run",
  ...over,
} as PiRow);

test.describe("greenTestNotRun — the test queue", () => {
  const rows = [
    row({ AdID: "22rco-mi.myshopify.com", Status: "Processing" }),
    row({ AdID: "ready-old.myshopify.com" }),
    row({ AdID: "ready-new.myshopify.com" }),
    row({ AdID: "passed.myshopify.com" }),
    row({ AdID: "failed.myshopify.com" }),
    row({ AdID: "unknown.myshopify.com" }),
    row({ AdID: "jsoff.myshopify.com", IsJSEnabled: "false" }),
    row({ AdID: "notgreen.myshopify.com", IsBrandVoiceEnabled: "" }),
  ];
  const piRows = [
    pi("22rco-mi.myshopify.com"),
    pi("ready-old.myshopify.com", { readinessEnrichmentAt: "2026-10-01T00:00:00Z" }),
    pi("ready-new.myshopify.com", { readinessEnrichmentAt: "2026-10-15T00:00:00Z" }),
    pi("passed.myshopify.com", { testStatus: "pass" }),
    pi("failed.myshopify.com", { testStatus: "fail" }),
    pi("unknown.myshopify.com", { testUnavailable: "discussion HTTP 500" }),
    pi("jsoff.myshopify.com"),
    pi("notgreen.myshopify.com"),
  ];

  test("only green merchants with no verdict, in queue order", () => {
    const q = greenTestNotRun(parse(rows), piRows);
    expect(q.map(r => r.adID)).toEqual([
      "ready-old.myshopify.com",   // tier 1 · P1 · oldest enrichment
      "ready-new.myshopify.com",   // tier 1 · P1
      "22rco-mi.myshopify.com",    // tier 1 · P3
      "unknown.myshopify.com",     // tier 2 — verdict UNKNOWN
      "jsoff.myshopify.com",       // tier 3 — IsJSEnabled false
    ]);
    expect(q.find(r => r.adID === "unknown.myshopify.com")!.testStatus).toMatch(/^UNKNOWN/);
    expect(q[0].jsEnabled).toMatch(/UNKNOWN/);   // blank flag is not cut
  });

  test("no index run ⇒ nothing claimed", () => {
    expect(greenTestNotRun(parse(rows), null)).toEqual([]);
  });

  test("the sheet carries the queue in the same order", async () => {
    const buf = await buildOutputExcel(parse(rows), piRows, null);
    const wb  = XLSX.read(buf, { type: "buffer" });
    const aoa = XLSX.utils.sheet_to_json<(string | number)[]>(wb.Sheets["Green - Test Not Run"], { header: 1 });
    expect(aoa.slice(1).map(r => r[1])).toEqual(greenTestNotRun(parse(rows), piRows).map(r => r.adID));
  });
});
