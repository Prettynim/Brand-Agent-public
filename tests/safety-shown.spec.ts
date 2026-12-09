/**
 * tests/safety-shown.spec.ts
 *
 * "Export shows Inconclusive but it seems Safety Check: Cleared (ATS override)."
 * (2026-11-05, ops.) The override (`CosmosMetadata.safetyOverride`) clears ANY non-Safe
 * verdict, not just Unsafe — on the 11/05 MCP pull 70 cleared merchants read Inconclusive ·
 * SitescrapeFailed · ClosedPassword · SkipNoProducts · ClosedOther on every export sheet.
 * Pinned here:
 *
 *   1. `safetyShown` reads Cleared for every verdict once an override is found, keeps the
 *      automated verdict beside it, and is the verbatim verdict otherwise (UNKNOWN included);
 *   2. Index carries `Safety (Portal)` beside the verbatim SafetyCheckStatus, and Readiness
 *      prints the same cell.
 *
 * Pure logic. Run with: npm run test:unit
 */

import { test, expect } from "@playwright/test";
import * as XLSX from "xlsx";
import { safetyShown } from "../tools/modules/product-index";
import { buildOutputExcel, categorize } from "../tools/modules/mcp-validation";

type Row = Record<string, string>;

const OV = { by: "x@example.com", at: "2026-09-02T22:46:04+00:00", reason: "Re-run was safe",
             reasonCode: "FALSE_POSITIVE_CONFIRMED", overrideId: "csb-1" };
const cosmos = (extra: Record<string, unknown> = {}) => JSON.stringify({ isEligible: "Eligible", ...extra });
const row = (over: Partial<Row> & { AdID: string }): Row => ({
  Status: "Processing", Experience: "MCP", Platform: "Shopify",
  CosmosMetadata: cosmos(), SafetyCheckStatus: "Safe", EnrichmentStage2Status: "NotStarted",
  IsBrandVoiceEnabled: "", IsClientConfigEnabled: "",
  ...over,
});
const parse = (rows: Row[]) => categorize(rows, { sheetName: "Index", sheetNames: ["Index"], reupload: false });

test.describe("safetyShown — THE safety cell", () => {
  test("an override clears every non-Safe verdict, not just Unsafe", () => {
    for (const v of ["Inconclusive", "SitescrapeFailed", "ClosedPassword", "SkipNoProducts", "ClosedOther", "Unsafe"]) {
      expect(safetyShown(v, cosmos({ safetyOverride: OV })), v).toBe(`Cleared (ATS override) — automated: ${v}`);
    }
    expect(safetyShown("", cosmos({ safetyOverride: OV }))).toBe("Cleared (ATS override) — automated: Not Run");
  });
  test("no override / UNKNOWN blob ⇒ the verdict verbatim, never Cleared", () => {
    expect(safetyShown("Inconclusive", cosmos())).toBe("Inconclusive");
    expect(safetyShown("Inconclusive", "{oops")).toBe("Inconclusive");
    expect(safetyShown("", cosmos())).toBe("");
  });
});

test("Index + Readiness print the portal's verdict for an ATS-cleared Inconclusive merchant", async () => {
  const wb = XLSX.read(await buildOutputExcel(parse([
    row({ AdID: "cleared.myshopify.com", SafetyCheckStatus: "Inconclusive", CosmosMetadata: cosmos({ safetyOverride: OV }) }),
    row({ AdID: "plain.myshopify.com" }),
  ]), null), { type: "buffer" });

  const idx = XLSX.utils.sheet_to_json<Row>(wb.Sheets["Index"], { defval: "" });
  const c = idx.find(r => r.AdID === "cleared.myshopify.com")!;
  expect(c.SafetyCheckStatus).toBe("Inconclusive");                          // verbatim kept
  expect(c["Safety (Portal)"]).toBe("Cleared (ATS override) — automated: Inconclusive");
  expect(idx.find(r => r.AdID === "plain.myshopify.com")!["Safety (Portal)"]).toBe("Safe");

  const ready = XLSX.utils.sheet_to_json<Row>(wb.Sheets["Readiness"], { defval: "" });
  expect(ready.find(r => r.adID === "cleared.myshopify.com")!.SafetyCheck).toBe("Cleared (ATS override) — automated: Inconclusive");
});
