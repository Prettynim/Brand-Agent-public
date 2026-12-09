/**
 * tests/waitlisted-ingestion.spec.ts
 *
 * "For the Waitlisted MCP run, I want to see the ProductIngestion error, to see if that is
 * blocked by merchant — the merchant issue function should support Waitlisted as well."
 * (2026-11-05, ops.) Pinned here:
 *
 *   1. the retrigger-only workbook carries `Merchant-Side Ingestion` from the SAME builder
 *      as the full export (`merchantSideIngestionSheet`), so one merchant reads one way;
 *   2. `ProductIngestion Errors` lists EVERY ingestion error with its owner — Merchant, Ours,
 *      JSON, REVIEW — worst first, a stale failure kept and labelled;
 *   3. no index run ⇒ both headers say so: UNKNOWN, never "nobody is blocked".
 *
 * Pure logic. Run with: npm run test:unit
 */

import { test, expect } from "@playwright/test";
import * as XLSX from "xlsx";
import { buildOutputExcel, categorize, LIVE_DATASETS } from "../tools/modules/mcp-validation";
import { ingestionErrorRows, type PiRow } from "../tools/modules/product-index";

type Row = Record<string, string>;
const row = (over: Partial<Row> & { AdID: string }): Row => ({
  Status: "Waitlisted", Experience: "MCP", Platform: "Shopify",
  CosmosMetadata: '{"isEligible":"NotEligible"}', SafetyCheckStatus: "", EnrichmentStage2Status: "NotStarted",
  IsBrandVoiceEnabled: "", IsClientConfigEnabled: "", ...over,
});
const pi = (over: Partial<PiRow> & { adID: string }): PiRow => ({
  verdict: "pass", statusLabel: "Success", errorDetails: "",
  failedSteps: [], skippedSteps: [], missingRequired: [], manualTriggers: [], ...over,
} as PiRow);
const failed = (stepName: string, errorMessage: string, verified?: string) =>
  ({ stepName, status: "Failed", errorMessage, ...(verified ? { verified } : {}) });

const ds = LIVE_DATASETS.waitlisted_retrigger;
const parse = (rows: Row[]) => categorize(rows, {
  sheetName: "Index", sheetNames: ["Index"], reupload: false,
  population: ds.population, datasetLabel: ds.label, retriggerStates: ds.statuses,
});
const sheet = (wb: XLSX.WorkBook, name: string) =>
  XLSX.utils.sheet_to_json<Record<string, string>>(wb.Sheets[name], { defval: "" });
const header = (wb: XLSX.WorkBook, name: string) =>
  (XLSX.utils.sheet_to_json<string[]>(wb.Sheets[name], { header: 1 })[0] ?? []).map(String);

const SUSPENDED = "Failed to fetch products: account has been suspended by the host";
const PI = [
  pi({ adID: "merchant.myshopify.com", failedSteps: [failed("productIngestion", SUSPENDED)] as PiRow["failedSteps"] }),
  pi({ adID: "ours.myshopify.com", failedSteps: [failed("productIngestion", "System.OutOfMemoryException: Insufficient memory")] as PiRow["failedSteps"] }),
  pi({ adID: "review.myshopify.com", failedSteps: [failed("productIngestion", "Something nobody has a rule for", "stale")] as PiRow["failedSteps"] }),
  pi({ adID: "clean.myshopify.com" }),
];

test("ingestionErrorRows: every ingestion error, owner from classifyIngestError, stale kept", () => {
  const rs = ingestionErrorRows(PI);
  expect(rs.map(r => [r.adID, r.cls.verdict])).toEqual([
    ["merchant.myshopify.com", "Merchant"], ["ours.myshopify.com", "Ours"], ["review.myshopify.com", "REVIEW"],
  ]);
  expect(rs[2].verified).toMatch(/^FALSE/);
});

test("Waitlisted workbook: Merchant-Side Ingestion + ProductIngestion Errors", async () => {
  const r = parse(PI.map(p => row({ AdID: p.adID })));
  const wb = XLSX.read(await buildOutputExcel(r, PI), { type: "buffer" });

  const msi = sheet(wb, "Merchant-Side Ingestion");
  expect(msi.map(x => x.adID)).toEqual(["merchant.myshopify.com"]);
  expect(Object.values(msi[0]).some(v => /Found in this pull/.test(String(v)))).toBe(true);

  const ie = sheet(wb, "ProductIngestion Errors");
  const owner = header(wb, "ProductIngestion Errors")[4];
  // Worst first: REVIEW → JSON → Merchant → Ours.
  expect(ie.map(x => [x.adID, x[owner]])).toEqual([
    ["review.myshopify.com", "REVIEW"], ["merchant.myshopify.com", "Merchant"], ["ours.myshopify.com", "Ours"],
  ]);
  expect(ie.find(x => x.adID === "merchant.myshopify.com")!["Merchant-Side Blocked?"]).toMatch(/^YES — Hosting account suspended/);
  expect(ie.find(x => x.adID === "ours.myshopify.com")!["Merchant-Side Blocked?"]).toMatch(/^No/);
  expect(ie.find(x => x.adID === "merchant.myshopify.com")!["Error (verbatim)"]).toBe(SUSPENDED);
});

test("no index run ⇒ both sheets say UNKNOWN in the header", async () => {
  const wb = XLSX.read(await buildOutputExcel(parse([row({ AdID: "a.myshopify.com" })]), null), { type: "buffer" });
  expect(header(wb, "Merchant-Side Ingestion").find(h => h.startsWith("Scope"))).toMatch(/NO INDEX RUN/);
  expect(header(wb, "ProductIngestion Errors")[4]).toMatch(/NO INDEX RUN/);
});
