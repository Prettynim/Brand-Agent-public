/**
 * tests/pending-all.spec.ts
 *
 * "Run for Pending — what onboarding error we have, what step needs retriggering, and check
 * the Cosmos status … all pending, not just MCP" (2026-11-18, ops). Pinned here:
 *
 *   1. the dataset pulls "Pending Analysis" — `status=Pending` is not a portal status (it
 *      answers with the whole fleet) — BOTH experiences, retrigger-only, own baseline, daily;
 *   2. the Pending Worklist: one row per merchant, worst action first, Cosmos status beside
 *      the portal state, UNKNOWN (no PiRow / blank Cosmos) never read as clean or a match;
 *   3. the other retrigger-only workbooks do not grow the sheet.
 */

import { test, expect } from "@playwright/test";
import * as XLSX from "xlsx";
import { buildOutputExcel, categorize, LIVE_DATASETS, msPrioritiesOf, stateVsCosmos } from "../tools/modules/mcp-validation";
import type { PiRow } from "../tools/modules/product-index";

const ds = LIVE_DATASETS.pending_all;
const row = (adID: string, cosmos: object) => ({
  AdID: adID, Status: "Pending Analysis", Experience: "MCP", Platform: "Shopify",
  CosmosMetadata: JSON.stringify(cosmos), EnrichmentStage2Status: "Completed",
});
const parse = (rows: Record<string, string>[]) => categorize(rows, {
  sheetName: "Index", sheetNames: ["Index"], reupload: false, population: ds.population, datasetLabel: ds.label,
  retriggerStates: ds.statuses, workbook: ds.workbook,
});
const p = (o: Partial<PiRow> & { adID: string }): PiRow => ({ verdict: "pass", statusLabel: "", errorDetails: "", failedSteps: [],
  missingRequired: [], manualTriggers: [], discussionRead: true, readinessEnrichmentStatus: "Completed", ...o } as PiRow);

test("dataset: ALL Pending Analysis (MCP + non-MCP), retrigger-only, own baseline, pending workbook, P5", () => {
  expect(ds.statuses).toEqual(["Pending Analysis"]);
  expect(ds.experience).toBeUndefined();
  expect(ds.excludeMcp).toBeFalsy();
  expect(ds.baseFilter).toBeUndefined();
  expect(ds).toMatchObject({ retriggerOnly: true, workbook: "pending", baseline: "own", daily: true, persist: false });
  const r = parse([row("a.myshopify.com", {}), { ...row("ba.myshopify.com", {}), Experience: "BA" },
                   { ...row("b.myshopify.com", {}), Status: "Waitlisted" }]);
  expect([...r.inScopeAdIds].sort()).toEqual(["a.myshopify.com", "ba.myshopify.com"]);
  expect(msPrioritiesOf(r)).toEqual([5]);
});

test("stateVsCosmos: same · different · Onboarded flagged stale · blank is UNKNOWN", () => {
  expect(stateVsCosmos("Pending Analysis", "PendingAnalysis")).toBe("SAME");
  expect(stateVsCosmos("Pending Analysis", "Waitlisted")).toBe("DIFFERENT — Cosmos says Waitlisted");
  expect(stateVsCosmos("Pending Analysis", "Onboarded")).toMatch(/^DIFFERENT — Cosmos says Onboarded.*stale/);
  expect(stateVsCosmos("Pending Analysis", "")).toBe("UNKNOWN — no Cosmos status");
});

test("worklist: failed step → FIX STEP, Cosmos mismatch → CHECK STATE, unread → UNKNOWN, worst first", async () => {
  const r = parse([
    row("clean.myshopify.com", { status: "Pending Analysis" }),
    row("fail.myshopify.com", { status: "Pending Analysis" }),
    row("cosmos.myshopify.com", { status: "Onboarded" }),
    row("unread.myshopify.com", {}),
  ]);
  const buf = await buildOutputExcel(r, [
    p({ adID: "clean.myshopify.com" }),
    p({ adID: "fail.myshopify.com", onboardingFully: false,
        failedSteps: [{ stepName: "ProductIngestion", status: "Failed", errorMessage: "Storefront request failed: 503", verified: "confirmed" } as never] }),
    p({ adID: "cosmos.myshopify.com" }),
  ]);
  const wb = XLSX.read(buf, { type: "buffer" });
  expect(wb.SheetNames).toContain("Pending Worklist");
  const wl = XLSX.utils.sheet_to_json<Record<string, string>>(wb.Sheets["Pending Worklist"], { defval: "" });
  const act = (x: Record<string, string>) => x["Next Action"].split(":")[0];
  expect(wl.map(x => [x.adID, act(x)])).toEqual([
    ["unread.myshopify.com", "UNKNOWN"],
    ["fail.myshopify.com", "FIX STEP"],
    ["cosmos.myshopify.com", "CHECK STATE"],
    ["clean.myshopify.com", "NO ISSUE"],
  ]);
  const by = Object.fromEntries(wl.map(x => [x.adID, x]));
  expect(by["fail.myshopify.com"]["Step to Fix (earliest verified failure)"]).toContain("Storefront request failed: 503");
  expect(by["unread.myshopify.com"]["Cosmos Status"]).toBe("(blank)");
  expect(by["unread.myshopify.com"]["State vs Cosmos"]).toBe("UNKNOWN — no Cosmos status");
  expect(by["unread.myshopify.com"]["Missing Steps"]).toMatch(/^UNKNOWN/);
  expect(by["clean.myshopify.com"]["State vs Cosmos"]).toBe("SAME");
});

test("only the pending workbook carries the sheet", async () => {
  const w = LIVE_DATASETS.waitlisted_retrigger;
  const rw = categorize([{ AdID: "w.myshopify.com", Status: "Waitlisted", Experience: "MCP", CosmosMetadata: "{}" }],
    { sheetName: "Index", sheetNames: ["Index"], reupload: false, population: w.population, datasetLabel: w.label, retriggerStates: w.statuses });
  const wbw = XLSX.read(await buildOutputExcel(rw, []), { type: "buffer" });
  expect(wbw.SheetNames).not.toContain("Pending Worklist");
});
