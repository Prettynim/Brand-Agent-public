/**
 * G3 — webhook errors that mean the STORE is gone (2026-12-03, ops):
 *
 *   Unexpected error: Shopify Admin API error (402 PaymentRequired): {"errors":"Unavailable Shop"}
 *   Unexpected error: No such host is known.
 *
 * Both used to read as a bare webhook UNKNOWN. webhookStoreSignal() reads them with the same
 * merchant-side rules as ingestion and returns a HINT — the verdict is unchanged, so an UNKNOWN is
 * still never registered. 12+ topics missing is a hint too ("chances are the site is not
 * accessible; ~3 missing is normally retriggerable").
 */
import { test, expect } from "@playwright/test";
import { classifyWebhookResult, webhookStoreSignal, classifyIngestError, WEBHOOK_ALL_MISSING, WEBHOOK_REAUTH_SIGNAL } from "../tools/modules/product-index";
import { webhookRows, registerPlan } from "../tools/modules/webhook-list";

const E402 = 'Unexpected error: Shopify Admin API error (402 PaymentRequired): {"errors":"Unavailable Shop"}';
const EDNS = "Unexpected error: No such host is known.";
const topics = (n: number) => Array.from({ length: n }, (_, i) => `topic_${i + 1}`);

test("402 Unavailable Shop on a webhook check → shop-unavailable signal; the verdict stays UNKNOWN", () => {
  const c = classifyWebhookResult({ status: "error", message: E402 });
  expect(c.verdict).toBe("unknown");
  expect(webhookStoreSignal(c.verdict, c.detail)).toMatch(/^Shopify shop unavailable \(402\)/);
});

test("No such host is known → domain does not resolve", () => {
  const c = classifyWebhookResult({ status: "error", message: EDNS });
  expect(webhookStoreSignal(c.verdict, c.detail)).toMatch(/^Domain does not resolve/);
});

const EREAUTH = "Unexpected error: Refresh token expired or revoked for shop shop-a894be.myshopify.com. Merchant must re-authenticate.";

test("Refresh token expired / revoked → re-authenticate signal (Blocked on Merchant, not Store Unavailable); verdict stays UNKNOWN", () => {
  const c = classifyWebhookResult({ status: "error", message: EREAUTH });
  expect(c.verdict).toBe("unknown");
  expect(webhookStoreSignal(c.verdict, c.detail)).toBe(WEBHOOK_REAUTH_SIGNAL);
  expect(WEBHOOK_REAUTH_SIGNAL).toMatch(/Blocked on Merchant, not Store Unavailable/);
});

test("re-auth is a webhook-only rule — the same wording on ingestion is NOT filed merchant-side (§1)", () => {
  expect(classifyIngestError("productIngestion", EREAUTH).verdict).not.toBe("Merchant");
});

test("Merchant Fixer list: a re-auth row is never registered", () => {
  const rows = webhookRows(["reauth.myshopify.com"], [{ advertiserId: "reauth.myshopify.com", status: "error", message: EREAUTH }], new Map());
  expect(rows[0].storeSignal).toBe(WEBHOOK_REAUTH_SIGNAL);
  expect(registerPlan(rows).fire).toEqual([]);
});

test("an indeterminate error (502 / 401) carries no store signal — UNKNOWN is not invented into a cause", () => {
  for (const m of ["Shopify returned 502 Bad Gateway", "Unauthorized (401)", "webhook status error"]) {
    expect(webhookStoreSignal("unknown", m), m).toBe("");
  }
});

test(`${WEBHOOK_ALL_MISSING}+ topics missing is a hint; a few missing is not`, () => {
  const all = classifyWebhookResult({ status: "missing_webhooks", missingWebhooks: topics(12) });
  const few = classifyWebhookResult({ status: "missing_webhooks", missingWebhooks: topics(3) });
  expect(all.verdict).toBe("missing");
  expect(webhookStoreSignal(all.verdict, all.detail)).toMatch(/12 webhook topics missing — check the storefront/);
  expect(webhookStoreSignal(few.verdict, few.detail)).toBe("");
  expect(webhookStoreSignal("registered", "")).toBe("");
});

test("Merchant Fixer list: the signal rides on the row and an UNKNOWN is still never registered", () => {
  const rows = webhookRows(["frozen.myshopify.com", "gone.myshopify.com", "few.myshopify.com"], [
    { advertiserId: "frozen.myshopify.com", status: "error", message: E402 },
    { advertiserId: "gone.myshopify.com", status: "error", message: EDNS },
    { advertiserId: "few.myshopify.com", status: "missing_webhooks", missingWebhooks: topics(3) },
  ], new Map());
  const by = new Map(rows.map(r => [r.adID, r]));
  expect(by.get("frozen.myshopify.com")!.storeSignal).toMatch(/Shopify shop unavailable/);
  expect(by.get("frozen.myshopify.com")!.detail).toContain("⚠");
  expect(by.get("gone.myshopify.com")!.storeSignal).toMatch(/Domain does not resolve/);
  expect(by.get("few.myshopify.com")!.storeSignal).toBe("");
  const plan = registerPlan(rows);
  expect(plan.fire).toEqual(["few.myshopify.com"]);
  expect(plan.skip.map(s => s.adID).sort()).toEqual(["frozen.myshopify.com", "gone.myshopify.com"]);
});

test("the same 402 wording on a Product Ingestion error is merchant-side: Shopify shop unavailable", () => {
  const c = classifyIngestError("productIngestion", E402);
  expect(c.verdict).toBe("Merchant");
  expect(c.label).toBe("Shopify shop unavailable (402)");
});
