/**
 * tests/exclude-wordpress.spec.ts
 *
 * "I do not need WordPress merchants" (2026-10-26, ops) — MCP, All Processing / Merchant
 * Testing and All Waitlisted drop them so the run processes fewer merchants. Pinned here:
 *
 *   1. `isWordPressMerchant` — Platform names WordPress or AgentKind = content; a Woo value
 *      wins; both blank is UNKNOWN ⇒ KEPT;
 *   2. the three daily datasets opt in, nothing else does;
 *   3. `categorize` carves a PlatformExcluded row out of `allRows` / `inScope` and counts it;
 *      an upload (no such column) is untouched.
 *
 * Pure logic. Run with: npm run test:unit
 */

import { test, expect } from "@playwright/test";
import { isWordPressMerchant, isWixMerchant, excludedPlatformOf } from "../tools/modules/product-index";
import { categorize, excludedBreakdown, LIVE_DATASETS } from "../tools/modules/mcp-validation";

type Row = Record<string, string>;
const row = (over: Partial<Row> & { AdID: string }): Row => ({
  Status: "Processing", Experience: "MCP", Platform: "Shopify", AgentKind: "commerce",
  CosmosMetadata: JSON.stringify({ isEligible: "Eligible" }), SafetyCheckStatus: "Safe",
  EnrichmentStage2Status: "NotStarted", IsBrandVoiceEnabled: "", IsClientConfigEnabled: "",
  ...over,
});
const meta = { sheetName: "Index", sheetNames: ["Index"], reupload: false };

test("isWordPressMerchant — portal fields only, UNKNOWN kept", () => {
  expect(isWordPressMerchant("WordPress", "")).toBe(true);
  expect(isWordPressMerchant("", "content")).toBe(true);
  expect(isWordPressMerchant("WordPress + WooCommerce", "content")).toBe(false);
  expect(isWordPressMerchant("WooCommerce", "commerce")).toBe(false);
  expect(isWordPressMerchant("Shopify", "commerce")).toBe(false);
  expect(isWordPressMerchant("", "")).toBe(false);
});

test("Wix — same rule as WordPress, portal Platform only, UNKNOWN kept", () => {
  expect(isWixMerchant("Wix")).toBe(true);
  expect(isWixMerchant("")).toBe(false);
  expect(isWixMerchant("Shopify")).toBe(false);
  expect(excludedPlatformOf("Wix", "content")).toBe("Wix");      // not mislabelled WordPress
  expect(excludedPlatformOf("WordPress", "content")).toBe("WordPress");
  expect(excludedPlatformOf("", "content")).toBe("WordPress");
  expect(excludedPlatformOf("WooCommerce", "commerce")).toBe("");
  expect(excludedPlatformOf("", "")).toBe("");
});

test("categorize carves Wix out alongside WordPress, counted per platform", () => {
  const r = categorize([
    row({ AdID: "wp.example.com", Platform: "WordPress", AgentKind: "content", PlatformExcluded: "WordPress" }),
    row({ AdID: "shop.wixsite.com", Platform: "Wix", PlatformExcluded: "Wix" }),
    row({ AdID: "a.myshopify.com" }),
  ], meta);
  expect(r.allRows.map(x => x.AdID)).toEqual(["a.myshopify.com"]);
  expect(excludedBreakdown(r.platformExcluded)).toBe("WordPress 1 · Wix 1");
});

test("only the three daily datasets exclude WordPress / Wix", () => {
  const on = Object.entries(LIVE_DATASETS).filter(([, d]) => d.excludePlatforms).map(([k]) => k).sort();
  expect(on).toEqual(["bugfixing_mcp", "mcp", "pending_all", "processing_all", "waitlisted_retrigger"]);   // + MCP Bug Fixing 2026-11-12, + MCP Pending Analysis 2026-11-18
});

test("categorize carves PlatformExcluded rows out of every sheet input, counted", () => {
  const r = categorize([
    row({ AdID: "wp.example.com", Platform: "WordPress", AgentKind: "content", PlatformExcluded: "WordPress" }),
    row({ AdID: "a.myshopify.com" }),
  ], meta);
  expect(r.platformExcluded.map(x => x.AdID)).toEqual(["wp.example.com"]);
  expect(r.allRows.map(x => x.AdID)).toEqual(["a.myshopify.com"]);
  expect(r.inScopeAdIds).toEqual(["a.myshopify.com"]);
  expect(r.headers).not.toContain("PlatformExcluded");
});

test("an upload without the flag is untouched — WordPress rows stay", () => {
  const r = categorize([row({ AdID: "wp.example.com", Platform: "WordPress", AgentKind: "content" })], meta);
  expect(r.platformExcluded).toEqual([]);
  expect(r.allRows).toHaveLength(1);
});
