/**
 * tests/real-unsafe-repair.spec.ts
 *
 * "If repair-user made the comment, this is not a real unsafe." (2026-10-26, ops.) Anchor:
 *   repair-user · 8/25/2026 — Status changed from "Blocked on Safety" to "Processing" —
 *   Projection repair: … no active safety block; the SemantIQ status was stale.
 *
 * Pinned: `safetyRepairOf` finds only a repair author's move OUT of Blocked on Safety; a
 * found repair makes the row `repair_cleared` (off the real list); an UNREAD Discussion
 * leaves it REAL and says so — never a clearance on a guess.
 *
 * Pure logic. Run with: npm run test:unit
 */

import { test, expect } from "@playwright/test";
import { safetyRepairOf, realUnsafeKind } from "../tools/modules/product-index";
import { categorize, realUnsafeRows } from "../tools/modules/mcp-validation";

const ANCHOR = 'Status changed from "Blocked on Safety" to "Processing" — Projection repair: merchant is onboarded and healthy in Cosmos with no active safety block; the SemantIQ status was stale.';

test("safetyRepairOf — the author AND the move out of Blocked on Safety", () => {
  expect(safetyRepairOf([{ user: "repair-user", timestamp: "2026-08-25T15:09:41Z", text: ANCHOR }])?.user).toBe("repair-user");
  expect(safetyRepairOf([{ user: "someoneelse", timestamp: "2026-08-25T15:09:41Z", text: ANCHOR }])).toBeNull();
  expect(safetyRepairOf([{ user: "repair-user", timestamp: "2026-08-25T15:09:41Z",
    text: 'Status changed from "Processing" to "Merchant Testing"' }])).toBeNull();
  expect(safetyRepairOf(null)).toBeNull();
});

test("realUnsafeKind — a repair clears, the ATS override still wins", () => {
  const none = JSON.stringify({ isEligible: "Eligible" });
  expect(realUnsafeKind("Processing", "Unsafe", none)).toBe("real_unsafe");
  expect(realUnsafeKind("Processing", "Unsafe", none, true)).toBe("repair_cleared");
  const ov = JSON.stringify({ safetyOverride: { by: "x", at: "", reasonCode: "FALSE_POSITIVE_CONFIRMED", reason: "", overrideId: "1" } });
  expect(realUnsafeKind("Processing", "Unsafe", ov, true)).toBe("ats_cleared");
});

test("Cosmos status Onboarded ⇒ SAFE, inside Blocked on Safety too; blank changes nothing", () => {
  const onb = JSON.stringify({ isEligible: "Eligible", status: "Onboarded" });
  expect(realUnsafeKind("Processing", "Unsafe", onb)).toBe("cosmos_onboarded");
  expect(realUnsafeKind("Blocked on Safety", "Unsafe", onb)).toBe("cosmos_onboarded");
  expect(realUnsafeKind("Blocked on Safety", "Unsafe", JSON.stringify({ status: "" }))).toBeNull();
  expect(realUnsafeKind("Processing", "Unsafe", "")).toBe("override_unknown");

  const base = { Experience: "MCP", Platform: "Shopify", SafetyCheckStatus: "Unsafe",
    EnrichmentStage2Status: "", IsBrandVoiceEnabled: "", IsClientConfigEnabled: "" };
  const rep = realUnsafeRows(categorize([
    { ...base, AdID: "stale.myshopify.com", Status: "Blocked on Safety", CosmosMetadata: onb },
    { ...base, AdID: "bos.myshopify.com",   Status: "Blocked on Safety", CosmosMetadata: JSON.stringify({ isEligible: "Eligible" }) },
  ], { sheetName: "Index", sheetNames: ["Index"], reupload: false }));
  expect(rep.cosmosOnboarded.map(x => x.adID)).toEqual(["stale.myshopify.com"]);
  expect(rep.real).toEqual([]);
  expect(rep.inBlockedOnSafety).toBe(1);
});

test("Real Unsafe sheet input — repaired off the list, UNREAD stays real and labelled", () => {
  const base = { Status: "Processing", Experience: "MCP", Platform: "Shopify",
    CosmosMetadata: JSON.stringify({ isEligible: "Eligible" }), SafetyCheckStatus: "Unsafe",
    EnrichmentStage2Status: "", IsBrandVoiceEnabled: "", IsClientConfigEnabled: "" };
  const r = categorize([
    { ...base, AdID: "fixed.myshopify.com", SafetyRepairRead: "Yes", SafetyRepair: `repair-user · 2026-08-25 · ${ANCHOR}` },
    { ...base, AdID: "unread.myshopify.com", SafetyRepairRead: "No", SafetyRepair: "" },
    { ...base, AdID: "clean.myshopify.com", SafetyRepairRead: "Yes", SafetyRepair: "" },
  ], { sheetName: "Index", sheetNames: ["Index"], reupload: false });
  const rep = realUnsafeRows(r);
  expect(rep.repaired.map(x => x.adID)).toEqual(["fixed.myshopify.com"]);
  expect(rep.real.map(x => x.adID).sort()).toEqual(["clean.myshopify.com", "unread.myshopify.com"]);
  expect(rep.real.find(x => x.adID === "unread.myshopify.com")!.discussion).toMatch(/^UNREAD/);
});
