/**
 * tests/waitlisted-retrigger.spec.ts
 *
 * "For MCP, can we add waitlist only? MCP + non MCP. but on this, i want retrigger only that
 * missing steps. so export just need missing steps that i need to retrigger." (2026-10-15, ops.)
 *
 * Waitlisted is P5 — off the export's main scope — so the normal workbook would carve every
 * row out. The `waitlisted_retrigger` dataset makes its own states the whole scope, asks the
 * guardrail about THEIR band, and exports only the retrigger list. Pinned here:
 *
 *   1. the dataset pulls Waitlisted, both experiences, and is retrigger-only;
 *   2. Waitlisted rows are IN scope whatever their eligibility / safety (the fixer's write path
 *      has neither gate), every other state is out;
 *   3. a MISSING, never-triggered step is on `Retrigger Now` — not refused as out_of_priority;
 *   4. every refusal is on `Held by Guardrail`, an unindexed merchant on `Not Indexed`, and the
 *      workbook carries nothing else;
 *   5. the normal export is untouched — no retrigger-only flag, P1-P3 scope.
 *
 * Pure logic — no browser, no network. Run with: npm run test:unit
 */

import { test, expect } from "@playwright/test";
import * as XLSX from "xlsx";
import {
  buildOutputExcel, categorize, LIVE_DATASETS, msPrioritiesOf,
} from "../tools/modules/mcp-validation";
import { DEFAULT_PRIORITIES } from "../tools/modules/retrigger-policy";
import type { PiRow } from "../tools/modules/product-index";

type Row = Record<string, string>;

const row = (over: Partial<Row> & { AdID: string }): Row => ({
  Status: "Waitlisted", Experience: "MCP", Platform: "Shopify",
  CosmosMetadata: '{"isEligible":"NotEligible"}',
  SafetyCheckStatus: "", EnrichmentStage2Status: "NotStarted",
  IsBrandVoiceEnabled: "", IsClientConfigEnabled: "",
  ...over,
});

// `manualTriggers: []` = the Discussion was READ and is clean; absent would be history_unknown.
const pi = (over: Partial<PiRow> & { adID: string }): PiRow => ({
  verdict: "pass", statusLabel: "Success", errorDetails: "",
  failedSteps: [], skippedSteps: [], missingRequired: [], manualTriggers: [],
  ...over,
} as PiRow);

const ds = LIVE_DATASETS.waitlisted_retrigger;
const parse = (rows: Row[]) => categorize(rows, {
  sheetName: "Index", sheetNames: ["Index"], reupload: false,
  population: ds.population, datasetLabel: ds.label, retriggerStates: ds.statuses,
});
const sheet = (wb: XLSX.WorkBook, name: string) =>
  XLSX.utils.sheet_to_json<Record<string, string>>(wb.Sheets[name], { defval: "" });

test("dataset: Waitlisted only, MCP + non-MCP, retrigger-only, its OWN baseline", () => {
  expect(ds.statuses).toEqual(["Waitlisted"]);
  expect(ds.experience).toBeUndefined();
  expect(ds.excludeMcp).toBeFalsy();
  expect(ds.retriggerOnly).toBe(true);
  expect(ds.persist).toBe(false);
  // 2026-10-23, ops: compared with its own last day (index-snapshots/waitlisted_retrigger/).
  expect(ds.baseline).toBe("own");
});

test("scope: Waitlisted is in whatever eligibility / safety says; other states are out", () => {
  const r = parse([
    row({ AdID: "a.myshopify.com" }),
    row({ AdID: "b.example.com", Experience: "BA", Platform: "WooCommerce", SafetyCheckStatus: "Unsafe" }),
    row({ AdID: "c.myshopify.com", Status: "Processing" }),
  ]);
  expect(r.inScopeAdIds.sort()).toEqual(["a.myshopify.com", "b.example.com"]);
  expect(r.outOfScope).toHaveLength(1);
  expect(r.safetyExcluded).toHaveLength(0);
  expect(r.notEligible).toHaveLength(0);
  expect(r.retriggerOnly?.priorities).toEqual([5]);
  expect(msPrioritiesOf(r)).toEqual([5]);
});

test("export: only Summary · Retrigger Now · Held · Step Matrix · Onboarding Partial-In Progress · Readiness · Not Indexed", async () => {
  const r = parse([
    row({ AdID: "fire.myshopify.com", CosmosMetadata: '{"isEligible":"Eligible"}' }),
    row({ AdID: "held.myshopify.com", Experience: "BA", CosmosMetadata: '{"isEligible":"Eligible"}' }),
    row({ AdID: "unread.myshopify.com" }),
  ]);
  const buf = await buildOutputExcel(r, [
    pi({ adID: "fire.myshopify.com", missingRequired: ["WebhookRegistration"] }),
    // Not a valid stepKey — refused BY NAME, never dropped.
    pi({ adID: "held.myshopify.com", missingRequired: ["ProductIndexCreation"] }),
  ]);
  const wb = XLSX.read(buf, { type: "buffer" });
  expect(wb.SheetNames).toEqual(["Summary", "Retrigger Now", "Held by Guardrail", "Step Matrix",
    "Onboarding Partial-In Progress", "Merchant-Side Ingestion", "ProductIngestion Errors", "Readiness", "Real Unsafe", "Not Eligible - Safe Onboarded", "Block Reverted", "Not Indexed", "Resolved Since Last Run"]);   // +Resolved Since Last Run 2026-11-11, +3 on 2026-10-22, +Real Unsafe 2026-10-23, +Block Reverted 2026-10-27, +Not Eligible - Safe Onboarded 2026-11-04, +Merchant-Side Ingestion / ProductIngestion Errors 2026-11-05, ops; Safety Check folded into Readiness 2026-12-02

  const fire = sheet(wb, "Retrigger Now");
  expect(fire.map(x => [x.adID, x["Step Key (retrigger API)"]])).toEqual([["fire.myshopify.com", "WebhookRegistration"]]);
  expect(fire[0].Experience).toBe("MCP");

  const held = sheet(wb, "Held by Guardrail");
  expect(held.map(x => x.adID)).toEqual(["held.myshopify.com"]);
  expect(held[0]["Auto-Retrigger (guardrail)"]).toMatch(/not.?retriggerable/i);

  expect(sheet(wb, "Not Indexed").map(x => x.adID)).toEqual(["unread.myshopify.com"]);

  // Step Matrix — every INDEXED merchant, one column per expected step; the unindexed one is
  // on Not Indexed, never a row of MISSING cells.
  const mx = sheet(wb, "Step Matrix");
  expect(mx.map(x => x.adID).sort()).toEqual(["fire.myshopify.com", "held.myshopify.com"]);
  expect(mx[0].State).toBe("Waitlisted");
  expect(mx[0].Platform).toBe("Shopify");
  expect(Object.keys(mx[0])).toContain("Missing excl. Enrichment");
});

test("Step Matrix: the retrigger-only grid has the full export's header, cell for cell", async () => {
  const merchants = [pi({ adID: "a.myshopify.com", allSteps: [] } as Partial<PiRow> & { adID: string })];
  const lean = XLSX.read(await buildOutputExcel(parse([row({ AdID: "a.myshopify.com", CosmosMetadata: '{"isEligible":"Eligible"}' })]), merchants), { type: "buffer" });
  const full = XLSX.read(await buildOutputExcel(categorize(
    [row({ AdID: "a.myshopify.com", Status: "Processing", CosmosMetadata: '{"isEligible":"Eligible"}', SafetyCheckStatus: "Safe" })],
    { sheetName: "Index", sheetNames: ["Index"], reupload: false }), merchants), { type: "buffer" });
  const hdr = (wb: XLSX.WorkBook) => (XLSX.utils.sheet_to_json(wb.Sheets["Step Matrix"], { header: 1 }) as unknown[][]);
  expect(hdr(lean)[0]).toEqual(hdr(full)[0]);
  // Same merchant, same table ⇒ same step cells (State differs by design).
  expect(hdr(lean)[1].slice(3)).toEqual(hdr(full)[1].slice(3));
});

test("Step Matrix: only Eligible is on the grid (the full export's rule); the rest counted, still retriggerable", async () => {
  const cos = (v: string) => JSON.stringify(v ? { isEligible: v } : {});
  const ids = ["ne", "ip", "unk", "el"].map(x => `${x}.myshopify.com`);
  const r = parse([
    row({ AdID: ids[0], CosmosMetadata: cos("NotEligible") }),
    row({ AdID: ids[1], CosmosMetadata: cos("InProgress") }),
    row({ AdID: ids[2], CosmosMetadata: cos("") }),               // Unknown — off, as in the full export
    row({ AdID: ids[3], CosmosMetadata: cos("Eligible") }),
  ]);
  const wb = XLSX.read(await buildOutputExcel(r, ids.map(adID => pi({ adID, missingRequired: ["WebhookRegistration"] }))), { type: "buffer" });
  expect(sheet(wb, "Step Matrix").map(x => x.adID)).toEqual([ids[3]]);
  // Eligibility is still not a gate on the write path.
  expect(sheet(wb, "Retrigger Now").map(x => x.adID)).toContain(ids[0]);
  const sum = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets.Summary, { header: 1 });
  const line = sum.find(l => String(l[0]).includes("not Eligible — off the Step Matrix"))!;
  expect(line[1]).toBe(3);
  expect(String(line[2])).toBe("Not Eligible 1 · In Progress 1 · Unknown 1");
});

test("before the index run every count is UNKNOWN, not zero", async () => {
  const wb = XLSX.read(await buildOutputExcel(parse([row({ AdID: "a.myshopify.com" })]), null), { type: "buffer" });
  const text = JSON.stringify(XLSX.utils.sheet_to_json(wb.Sheets.Summary, { header: 1 }));
  expect(text).toContain("NOT RUN");
  expect(text).toContain("UNKNOWN");
  expect(sheet(wb, "Retrigger Now")).toHaveLength(0);
});

test("the normal export is untouched: no flag, P1-P3, Waitlisted carved out", () => {
  const r = categorize([row({ AdID: "a.myshopify.com", CosmosMetadata: '{"isEligible":"Eligible"}', SafetyCheckStatus: "Safe" })],
    { sheetName: "Index", sheetNames: ["Index"], reupload: false });
  expect(r.retriggerOnly).toBeUndefined();
  expect(msPrioritiesOf(r)).toEqual(DEFAULT_PRIORITIES);
  expect(r.inScope).toHaveLength(0);
});
