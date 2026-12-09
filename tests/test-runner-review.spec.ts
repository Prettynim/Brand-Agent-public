/**
 * tests/test-runner-review.spec.ts
 *
 * The Test Runner revisit (2026-11-12, ops: "it was built long ago — find every issue").
 * Pinned here, one test per defect fixed or rule added:
 *
 *   1. gui-reporter parsed every Sanity result as site "Sanity", tc "TC?" — one hub row total;
 *   2. the spec follows the TCs (S* → sanity, TC* → shopping) — ticking S1 with the Shopping
 *      toggle used to grep the wrong file and run nothing;
 *   3. portal vs ours / change vs last run never read UNKNOWN or NOT RUN as a verdict;
 *   4. the classifier's new rungs: TC6 is the API's verdict, agent network failures and CSP
 *      blocks outrank DOM text, a Screenshot API "live" disputes a local "absent",
 *      relevance / card quality are not "empty catalogue", JS disabled is not testable.
 */

import { test, expect } from "@playwright/test";
import { classifyTestFailure, jsDisabledDiagnosis, GATE_TEXT_CLAIM_RE, WidgetProbe, AgentNetSummary } from "../tools/modules/tr-diagnose";
import { specsFor, portalAgreement, runChange } from "../tools/modules/test-runner";
import { reportFailure } from "./helpers";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const GuiReporter = require("../tools/gui-reporter.js");

const probe = (over: Partial<WidgetProbe> = {}): WidgetProbe => ({
  hostEls: 1, hostButtons: 1, visibleLaunchers: 1, agentScripts: ["https://cdn/ads-agent.js"],
  scriptTotal: 12, chatLogs: 1, chatIframes: 0, suggestions: 3, productCards: 3,
  shopifyGlobal: true, readyState: "complete", ...over,
});
const net = (over: Partial<AgentNetSummary> = {}): AgentNetSummary => ({ requests: 4, errors: [], failed: [], slowestMs: 300, ...over });

test("reporter: sanity titles parse to the merchant and the S-case, shopping titles unchanged", () => {
  const r = new GuiReporter();
  expect(r._parse({ parent: { title: "[Sanity] shop-a.myshopify.com" }, title: "S3: Suggestions respond" }))
    .toEqual({ site: "shop-a.myshopify.com", tc: "S3" });
  expect(r._parse({ parent: { title: "[shop-b.myshopify.com] AI Agent Shopping" }, title: "TC2: Left Suggestion" }))
    .toEqual({ site: "shop-b.myshopify.com", tc: "TC2" });
  expect(r._metrics({ annotations: [{ type: "metric", description: "chatOpenMs=1840" }, { type: "skip" }] }, {}))
    .toEqual({ chatOpenMs: "1840" });
});

test("reporter: a serial group's re-run never pushes progress past the test count", () => {
  const r = new GuiReporter();
  const out: Array<Record<string, unknown>> = [];
  r._emit = (d: Record<string, unknown>) => out.push(d);
  r.onBegin({}, { allTests: () => [1, 2] });
  const t = (id: string, title: string, annotations: Array<{ type: string }> = []) =>
    ({ id, title, retries: 1, annotations, parent: { title: "[Sanity] a.myshopify.com" } });
  const end = (test: unknown, status: string, retry: number) =>
    r.onTestEnd(test, { status, retry, duration: 1, attachments: [], errors: [{ message: "x" }] });
  const s1 = t("1", "S1: open"), s2 = t("2", "S2: count");
  end(s2, "failed", 0);            // fails → the whole group re-runs
  end(s1, "skipped", 0);           // skipped behind it, no annotation → not final
  expect(out.at(-1)).toMatchObject({ kind: "skip", willRetry: true, done: 0 });
  end(s1, "passed", 1);
  r.onTestEnd(s2, { status: "failed", retry: 1, duration: 1, attachments: [], errors: [{ message: "\u001b[31mTest timeout of 120000ms exceeded.\u001b[39m" }] });
  expect(out.at(-1)).toMatchObject({ done: 2, total: 2, error: "Test timeout of 120000ms exceeded." });
  // An intentional test.skip() (gate) carries the annotation and is final on attempt 1.
  const r2 = new GuiReporter(); const o2: Array<Record<string, unknown>> = [];
  r2._emit = (d: Record<string, unknown>) => o2.push(d);
  r2.onBegin({}, { allTests: () => [1] });
  r2.onTestEnd(t("9", "S1: open", [{ type: "skip" }]), { status: "skipped", retry: 0, duration: 1, attachments: [] });
  expect(o2.at(-1)).toMatchObject({ willRetry: false, done: 1 });
});

test("reportFailure reads a plain TestInfoError's message, never '[object Object]'", async () => {
  const attached: string[] = [];
  const info = { attach: async (_n: string, o: { body?: Buffer }) => { if (o.body) attached.push(o.body.toString()); } };
  const d = await reportFailure(null, { name: "a", url: "https://a" } as never, "S2", info as never,
    { message: "Error: Expected at least 3 initial suggestions", stack: "…" });
  expect(d?.error).toBe("Error: Expected at least 3 initial suggestions");
  expect(attached.join()).not.toContain("[object Object]");
});

test("the spec follows the TCs; the Suite toggle only decides when none is ticked", () => {
  expect(specsFor(["S1", "S2"], "shopping")).toEqual(["tests/sanity.spec.ts"]);
  expect(specsFor(["TC1"], "sanity")).toEqual(["tests/shopping-agent.spec.ts"]);
  expect(specsFor(["TC1", "S1"], "shopping")).toEqual(["tests/shopping-agent.spec.ts", "tests/sanity.spec.ts"]);
  expect(specsFor([], "sanity")).toEqual(["tests/sanity.spec.ts"]);
});

test("portal vs ours: blank TestsPassed is UNKNOWN, NOT RUN agrees with nothing", () => {
  expect(portalAgreement("true", "PASSED")).toMatch(/^AGREE/);
  expect(portalAgreement("false", "PASSED")).toMatch(/^DISAGREE — portal FAIL, we PASS/);
  expect(portalAgreement("", "FAILED")).toMatch(/^UNKNOWN/);
  expect(portalAgreement("false", "NOT RUN")).toMatch(/not run/);
  expect(runChange(undefined, "PASSED")).toMatch(/^NEW/);
  expect(runChange("FAILED", "PASSED")).toMatch(/^FIXED/);
  expect(runChange("PASSED", "FAILED")).toMatch(/^REGRESSED/);
});

test("TC6 is judged on the Screenshot API's answer, never on the desktop page", () => {
  expect(classifyTestFailure({ tc: "TC6", error: "Mobile widget not detected: chatFound false", widget: probe() }).category).toBe("mobile_widget");
  expect(classifyTestFailure({ tc: "TC6", error: "Mobile widget not detected: timeout after 120000ms", widget: probe() }).category).toBe("unknown");
});

test("agent network evidence outranks DOM text; a CSP refusal is the merchant's", () => {
  const v = classifyTestFailure({ error: "Missing Suggestion: none", widget: probe({ suggestions: 0 }), net: net({ errors: ["503 https://x/ads-agent/api/chat"] }) });
  expect(v.category).toBe("agent_api_error");
  const c = classifyTestFailure({ error: "Timeout", widget: probe({ hostEls: 0, agentScripts: [] }), net: net({ failed: ["net::ERR_BLOCKED_BY_CSP https://x/ads-agent.js"] }) });
  expect(c).toMatchObject({ category: "agent_blocked_csp", actionable: "merchant" });
  // A clean network changes nothing.
  expect(classifyTestFailure({ error: "Timeout 10000ms exceeded.", widget: probe(), live: true, net: net() }).category).toBe("test_locator");
});

test("a Screenshot API 'live' disputes a local 'widget absent' — neither source wins", () => {
  const absent = probe({ hostEls: 0, agentScripts: [] });
  expect(classifyTestFailure({ error: "x", widget: absent, apiSecondOpinion: "live" }).category).toBe("disputed");
  expect(classifyTestFailure({ error: "x", widget: absent, apiSecondOpinion: "absent" }).category).toBe("widget_absent");
  expect(classifyTestFailure({ error: "x", widget: absent, apiSecondOpinion: "unknown" }).category).toBe("widget_absent");
  // JS disabled stays the merchant's even when the API saw something.
  expect(classifyTestFailure({ error: "x", widget: absent, apiSecondOpinion: "live", jsEnabled: "false" }).actionable).toBe("merchant");
});

test("relevance and card quality are answer quality, not an empty catalogue", () => {
  expect(classifyTestFailure({ error: 'No product matched keywords from: "Summer dresses"', widget: probe() }).category).toBe("relevance_mismatch");
  expect(classifyTestFailure({ error: "Broken cards: card 2 missing price", widget: probe() }).category).toBe("card_quality");
  expect(classifyTestFailure({ error: "Mismatches: card 1 alt=shoe name=hat", widget: probe() }).category).toBe("card_quality");
  // "Suggestion Error: No products returned" is an empty answer, not an agent error surface.
  expect(classifyTestFailure({ error: "Suggestion Error: No products returned after suggestion click", widget: probe() }).category).toBe("no_products");
  expect(classifyTestFailure({ error: 'Suggestion Error: "Something went wrong"', widget: probe() }).category).toBe("agent_error");
});

test("JS disabled is NOT TESTABLE, merchant-side, and the gate's text claims are re-checked structurally", () => {
  const d = jsDisabledDiagnosis("a.myshopify.com", "a.myshopify.com");
  expect(d).toMatchObject({ category: "js_disabled", actionable: "merchant" });
  expect(d.explanation).toMatch(/not a test failure/);
  for (const r of ["Store shows a coming soon / launching soon page", "Bot protection / Cloudflare challenge — browser automation blocked", "Store is closed or unavailable"])
    expect(GATE_TEXT_CLAIM_RE.test(r)).toBe(true);
  // Structural / transport claims are NOT re-checked — they are not text guesses.
  expect(GATE_TEXT_CLAIM_RE.test("HTTP 404 - Store not found")).toBe(false);
  expect(GATE_TEXT_CLAIM_RE.test("Chat entry point not found — widget may be disabled or not deployed on this store")).toBe(false);
});
