/**
 * tests/webhook-list.spec.ts
 *
 * "for webhook, i would like to copy and paste the lists and check the webhook and trigger."
 * (2026-10-14, ops.) A pasted list → one verdict per adID → register only the MISSING ones.
 * UNKNOWN is never written and never reads as registered (§0).
 *
 * Pure logic — no browser, no network. Run with: npm run test:unit
 */

import { test, expect } from "@playwright/test";
import { parseAdIdList, registerPlan, webhookCounts, webhookRows } from "../tools/modules/webhook-list";

test("a pasted list is canonicalised — URLs, BOM, bullets, case, duplicates", () => {
  const { ids, duplicates } = parseAdIdList(
    "﻿• https://A.myshopify.com/admin\nb.myshopify.com, b.myshopify.com\t​https-shop.com.au ; \"c.myshopify.com\"");
  expect(ids).toEqual(["a.myshopify.com", "b.myshopify.com", "https-shop.com.au", "c.myshopify.com"]);
  expect(duplicates).toBe(1);
});

test("one row per asked id: registered · missing · UNKNOWN (no result / failed batch / portal error) · N/A", () => {
  const ids = ["ok.myshopify.com", "miss.myshopify.com", "err.myshopify.com", "silent.myshopify.com", "down.myshopify.com", "woo.com.au"];
  const rows = webhookRows(ids, [
    { advertiserId: "OK.myshopify.com", status: "ok", missingWebhooks: [] },
    { advertiserId: "miss.myshopify.com", status: "ok", missingWebhooks: ["orders/create", "app/uninstalled"] },
    { advertiserId: "err.myshopify.com", status: "error", message: "Shopify 401" },
  ], new Map([["down.myshopify.com", "HTTP 502"]]), a => a === "miss.myshopify.com" ? "2026-10-01T10:00:00Z" : "");
  const v = Object.fromEntries(rows.map(r => [r.adID, r.verdict]));
  expect(v).toEqual({
    "ok.myshopify.com": "registered", "miss.myshopify.com": "missing", "err.myshopify.com": "unknown",
    "silent.myshopify.com": "unknown", "down.myshopify.com": "unknown", "woo.com.au": "na",
  });
  expect(rows.every(r => r.detail)).toBe(true);                      // no cell blank without saying why
  expect(rows.find(r => r.adID === "down.myshopify.com")!.detail).toMatch(/HTTP 502/);
  expect(rows.find(r => r.adID === "miss.myshopify.com")!.lastRegistered).toBe("2026-10-01T10:00:00Z");
  expect(webhookCounts(rows)).toEqual({ registered: 1, missing: 1, unknown: 3, na: 1 });

  const plan = registerPlan(rows);
  expect(plan.fire).toEqual(["miss.myshopify.com"]);                // MISSING only
  expect(plan.skip).toHaveLength(5);                                 // every other id is named
  expect(plan.skip.filter(s => /UNKNOWN is never written/.test(s.reason))).toHaveLength(3);
});

