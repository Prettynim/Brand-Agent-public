/**
 * tests/not-eligible-safe.spec.ts
 *
 * "Which merchants appear Not Eligible, but are Safe and Cosmos shows Onboarded or
 * Onboarding? I need these for MCP / Merchant+Processing / Waitlisted." (2026-11-04, ops.)
 *
 * Pinned here:
 *   1. isEligible ≠ Eligible AND Safe AND Cosmos status Onboarded/Onboarding ⇒ listed,
 *      in EVERY state (Waitlisted has no eligibility gate, so `notEligible` alone misses it);
 *   2. Safe includes an ATS-override clearance; an unreadable override is never Safe;
 *   3. eligibility UNKNOWN is counted, never listed;
 *   4. the sheet is written in both workbooks, even when empty.
 *
 * Pure logic. Run with: npm run test:unit
 */

import { test, expect } from "@playwright/test";
import * as XLSX from "xlsx";
import { buildOutputExcel, categorize, notEligibleSafeOnboardedRows, LIVE_DATASETS } from "../tools/modules/mcp-validation";

type Row = Record<string, string>;

const OV = { by: "x@example.com", at: "2026-09-02T22:46:04+00:00", reason: "Re-run was safe",
             reasonCode: "FALSE_POSITIVE_CONFIRMED", overrideId: "csb-1" };
const cosmos = (o: Record<string, unknown>) => JSON.stringify(o);
const row = (over: Partial<Row> & { AdID: string }): Row => ({
  Status: "Processing", Experience: "MCP", Platform: "Shopify",
  CosmosMetadata: cosmos({ isEligible: "NotEligible", status: "Onboarded" }), SafetyCheckStatus: "Safe",
  EnrichmentStage2Status: "NotStarted", IsBrandVoiceEnabled: "", IsClientConfigEnabled: "",
  ...over,
});
const parse = (rows: Row[]) => categorize(rows, { sheetName: "Index", sheetNames: ["Index"], reupload: false });

const ROWS: Row[] = [
  row({ AdID: "hit.myshopify.com" }),
  row({ AdID: "wait.myshopify.com", Status: "Waitlisted", CosmosMetadata: cosmos({ isEligible: "NotEligible", status: "Onboarding" }) }),
  row({ AdID: "inprog.myshopify.com", CosmosMetadata: cosmos({ isEligible: "InProgress", status: "Onboarded" }) }),
  row({ AdID: "ats.myshopify.com", SafetyCheckStatus: "Unsafe", CosmosMetadata: cosmos({ isEligible: "NotEligible", status: "Onboarded", safetyOverride: OV }) }),
  row({ AdID: "unsafe.myshopify.com", SafetyCheckStatus: "Unsafe" }),
  row({ AdID: "scrape.myshopify.com", SafetyCheckStatus: "SitescrapeFailed" }),
  row({ AdID: "offboarded.myshopify.com", CosmosMetadata: cosmos({ isEligible: "NotEligible", status: "Offboarded" }) }),
  row({ AdID: "eligible.myshopify.com", CosmosMetadata: cosmos({ isEligible: "Eligible", status: "Onboarded" }) }),
  row({ AdID: "unk.myshopify.com", CosmosMetadata: cosmos({ status: "Onboarded" }) }),
];

test.describe("Not Eligible · Safe · Cosmos Onboarded", () => {
  test("lists exactly the stale-eligibility merchants, every state, Not Eligible first", () => {
    const rep = notEligibleSafeOnboardedRows(parse(ROWS));
    expect(rep.rows.map(r => r.adID)).toEqual(["ats.myshopify.com", "hit.myshopify.com", "wait.myshopify.com", "inprog.myshopify.com"]);
    expect(rep.rows.find(r => r.adID === "ats.myshopify.com")!.portalShows).toBe("Cleared (ATS override)");
    expect(rep.rows.find(r => r.adID === "wait.myshopify.com")!.cosmosStatus).toBe("Onboarding");
    expect(rep.eligibilityUnknown, "absent isEligible is counted, never listed").toBe(1);
  });

  test("no CosmosMetadata column ⇒ UNKNOWN, nobody listed", () => {
    const rep = notEligibleSafeOnboardedRows(parse(ROWS.map(({ CosmosMetadata, ...r }) => r as Row)));
    expect(rep.noCosmosColumn).toBe(true);
    expect(rep.rows).toEqual([]);
  });

  test("written in the full workbook and the retrigger-only workbook, even when empty", async () => {
    const full = XLSX.read(await buildOutputExcel(parse(ROWS), null), { type: "buffer" });
    const aoa = XLSX.utils.sheet_to_json<unknown[]>(full.Sheets["Not Eligible - Safe Onboarded"], { header: 1 });
    expect(aoa.slice(3).map(r => String(r[0]))).toContain("wait.myshopify.com");

    const empty = XLSX.read(await buildOutputExcel(parse([row({ AdID: "fine.myshopify.com", SafetyCheckStatus: "Unsafe" })]), null), { type: "buffer" });
    expect(String(XLSX.utils.sheet_to_json<unknown[]>(empty.Sheets["Not Eligible - Safe Onboarded"], { header: 1 })[0][0])).toMatch(/— 0 Not Eligible/);

    const ds = LIVE_DATASETS.waitlisted_retrigger;
    const wl = categorize(ROWS.map(r => ({ ...r, Status: "Waitlisted" })), {
      sheetName: "Index", sheetNames: ["Index"], reupload: false,
      population: ds.population, datasetLabel: ds.label, retriggerStates: ds.statuses,
    });
    const ro = XLSX.read(await buildOutputExcel(wl, null), { type: "buffer" });
    expect(ro.SheetNames).not.toContain("Index");   // really the retrigger-only workbook
    const roAoa = XLSX.utils.sheet_to_json<unknown[]>(ro.Sheets["Not Eligible - Safe Onboarded"], { header: 1 });
    expect(roAoa.slice(3).map(r => String(r[0]))).toContain("hit.myshopify.com");
  });
});
