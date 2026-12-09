/**
 * tests/daily-triage.spec.ts
 *
 * The daily triage view (2026-09-24) — "what is new today, what is carried over, what do I
 * fire right now", answered once by `dailyTriage()` and rendered by two surfaces (the
 * export's Visual Summary and the hub's `GET /mcp/today`).
 *
 * What this pins:
 *   - NO BASELINE IS UNKNOWN. With no prior-day blocker snapshot, NEW and RESOLVED are not
 *     0 and the fleet is not "all new" — the single worst way this feature could lie.
 *   - a CHANGED blocker is new work, not a carried one.
 *   - one row per merchant, worst blocker first, through the existing classifiers.
 *   - DO NOW is the guardrail's own verdict, never a second opinion.
 *
 *   - a WEEKEND / HOLIDAY with no run is stepped over to the last run-day (≤ the gap cap).
 *
 * Pure logic — no browser, no network; the snapshot reads are injected, except the one
 * carried-age test, which writes a scratch snapshot namespace and removes it.
 * Run with: npm run test:unit
 */

import { test, expect } from "@playwright/test";
import { dailyTriage, worstBlocker, type TriageInput } from "../tools/modules/daily-triage";
import { type PiRow, type StepIssue } from "../tools/modules/product-index";
import { withSnapshotNs, issueHistoryDays, findIssueBaseline } from "../tools/modules/index-snapshot";
import * as fs from "fs";
import * as path from "path";

const TODAY = "2026-09-24";
const YDAY  = "2026-09-23";

/**
 * NOTE the absent `allSteps`. `allSteps: []` is NOT a clean merchant — it means the step
 * table was READ and every expected step is missing, which `stepGaps` reports as twelve
 * gaps. Absent means the table was never read, so nothing is derived from it. The
 * distinction is the whole UNKNOWN rule and the fixture has to respect it.
 */
const pi = (over: Partial<PiRow> & { adID: string }): PiRow => ({
  verdict: "pass", statusLabel: "Success", errorDetails: "",
  failedSteps: [], skippedSteps: [], missingRequired: [],
  ...over,
} as PiRow);

const step = (stepName: string, over: Partial<StepIssue> = {}): StepIssue =>
  ({ stepName, status: "Completed", errorMessage: "", ...over } as StepIssue);

/** Injected snapshot reads — no filesystem in the unit suite. */
const deps = (baseline?: Record<string, string>, history: Record<string, number> = {}) => ({
  readIssueSnapshot: (_day: string) => baseline,
  issueHistoryDays:  (adID: string, _sig: string, _today: string) =>
    ({ days: history[adID] ?? 0, capped: false }),
});

const input = (over: Partial<TriageInput> = {}): TriageInput => ({
  merchants: [], piByAd: new Map(), fleetWide: new Set(), msRows: [], today: TODAY, ...over,
});

const merchant = (adID: string, state = "Shipped") =>
  ({ adID, state, platform: "Shopify", agentKind: "commerce" });

// ── The baseline rule ─────────────────────────────────────────────────────────

test.describe("no baseline is UNKNOWN — never zero, never 'all new'", () => {
  const one = input({
    merchants: [merchant("a.myshopify.com")],
    piByAd: new Map([["a.myshopify.com", pi({ adID: "a.myshopify.com", failedSteps: [step("ProductIngestion", { status: "Failed" })] })]]),
  });

  test("with no prior-day snapshot, NEW is not 0 and the fleet is not new", () => {
    const t = dailyTriage(one, deps(undefined));
    expect(t.baselineKnown).toBe(false);
    expect(t.newToday).toEqual([]);      // NOT the whole fleet
    expect(t.resolved).toEqual([]);
    // …the merchant is still SHOWN, with its age stated as UNKNOWN rather than invented.
    expect(t.carried).toHaveLength(1);
    expect(t.carried[0].since).toBe("UNKNOWN");
  });

  test("the reason is carried in words, so a surface can print it instead of a number", () => {
    const t = dailyTriage(one, deps(undefined));
    expect(t.baselineNote).toContain("No blocker snapshot");
    expect(t.baselineNote).toContain("not a claim that nothing arrived today");
    expect(t.baselineDay).toBe("");
  });

  test("an EMPTY baseline is not the same as an absent one", () => {
    // `{}` means we read yesterday and nobody was blocked — so today's blocker IS new.
    const t = dailyTriage(one, deps({}));
    expect(t.baselineKnown).toBe(true);
    expect(t.newToday).toHaveLength(1);
    expect(t.carried).toEqual([]);
  });

  test("the baseline is yesterday, not the previous run", () => {
    const t = dailyTriage(one, deps({}));
    expect(t.baselineDay).toBe(YDAY);
    expect(t.baselineGapDays).toBe(0);
    expect(t.baselineNote).toBe("");
  });
});

// ── Weekend / holiday: no run ⇒ step back to the last run-day (2026-12-07, ops) ─────────

test.describe("a weekend or holiday with no run is stepped over, not read as UNKNOWN", () => {
  const MON = "2026-12-07", FRI = "2026-12-04";
  const a = "a.myshopify.com";
  const fail = pi({ adID: a, failedSteps: [step("ProductIngestion", { status: "Failed" })] });
  const sigNow = worstBlocker(fail, "Shopify", "commerce", new Set())!.signature;
  /** Snapshots only on the listed days — every other day had no run. */
  const byDay = (days: Record<string, Record<string, string>>) => ({
    readIssueSnapshot: (d: string) => days[d],
    issueHistoryDays:  () => ({ days: 1, capped: false }),
  });
  const mon = (over: Partial<TriageInput> = {}) =>
    input({ today: MON, merchants: [merchant(a)], piByAd: new Map([[a, fail]]), ...over });

  test("Monday diffs against Friday's last run, and says it skipped 2 days", () => {
    const t = dailyTriage(mon(), byDay({ [FRI]: {} }));
    expect(t.baselineKnown).toBe(true);
    expect(t.baselineDay).toBe(FRI);
    expect(t.baselineGapDays).toBe(2);
    expect(t.baselineNote).toContain(FRI);
    expect(t.newToday).toHaveLength(1);        // not blocked on Friday ⇒ NEW
  });

  test("the same blocker as Friday is CARRIED, and Friday's blockers can RESOLVE", () => {
    const t = dailyTriage(mon(), byDay({ [FRI]: { [a]: sigNow, "b.myshopify.com": "failed:Foo" } }));
    expect(t.carried.map(r => r.adID)).toEqual([a]);
    expect(t.resolved.map(r => r.adID)).toEqual(["b.myshopify.com"]);
  });

  test("the nearest run-day wins — Sunday's run beats Friday's", () => {
    const t = dailyTriage(mon(), byDay({ [FRI]: {}, "2026-12-06": { [a]: sigNow } }));
    expect(t.baselineDay).toBe("2026-12-06");
    expect(t.carried).toHaveLength(1);
  });

  test("a gap longer than the cap is still UNKNOWN — never a stale baseline passed off as fresh", () => {
    const t = dailyTriage(mon(), byDay({ "2026-11-20": {} }));
    expect(t.baselineKnown).toBe(false);
    expect(t.newToday).toEqual([]);
    expect(t.carried[0].since).toBe("UNKNOWN");
  });

  test("a population with no baseline does not borrow one across the gap", () => {
    const t = dailyTriage(mon({ baselineAvailable: false }), byDay({ [FRI]: {} }));
    expect(t.baselineKnown).toBe(false);
  });

  // The carried AGE reads real files — a scratch namespace, removed after.
  test("carried age counts RUN-days: a weekend with no run is skipped, a day that ran without it breaks", () => {
    const NS = "test_triage_weekend";
    const dir = path.join(__dirname, "..", "tools", "data", "index-snapshots", NS);
    const eod = (day: string, issues?: Record<string, string>) =>
      fs.writeFileSync(path.join(dir, `${day}-EOD.json`), JSON.stringify({ day, rows: {}, ...(issues ? { issues } : {}) }));
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    try {
      eod("2026-12-04", { [a]: "S" }); eod("2026-12-03", { [a]: "S" });
      eod("2026-12-02", { [a]: "OTHER" });
      withSnapshotNs(NS, () => {
        expect(issueHistoryDays(a, "S", MON)).toEqual({ days: 2, capped: false });   // Fri + Thu; Sat/Sun skipped
        expect(findIssueBaseline(MON)?.day).toBe(FRI);
        // An EOD that exists but did not record blockers is a day that RAN — it breaks.
        eod("2026-12-06");
        expect(issueHistoryDays(a, "S", MON)).toEqual({ days: 0, capped: false });
      });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

// ── new vs carried vs resolved ────────────────────────────────────────────────

test.describe("new / carried / resolved", () => {
  const failing = (adID: string, stepName: string) =>
    pi({ adID, failedSteps: [step(stepName, { status: "Failed" })] });

  test("the same blocker as yesterday is CARRIED, with its age", () => {
    const t = dailyTriage(input({
      merchants: [merchant("a.myshopify.com")],
      piByAd: new Map([["a.myshopify.com", failing("a.myshopify.com", "ProductIngestion")]]),
    }), deps({ "a.myshopify.com": "failed:ProductIngestion" }, { "a.myshopify.com": 3 }));
    expect(t.newToday).toEqual([]);
    expect(t.carried[0].since).toBe("3d");
  });

  test("a DIFFERENT blocker today is NEW work, not a carried row", () => {
    // "still broken" and "broken by something else now" are not the same row — the second
    // is a fresh failure that nobody has looked at.
    const t = dailyTriage(input({
      merchants: [merchant("a.myshopify.com")],
      piByAd: new Map([["a.myshopify.com", failing("a.myshopify.com", "Enrichment")]]),
    }), deps({ "a.myshopify.com": "failed:ProductIngestion" }));
    expect(t.newToday).toHaveLength(1);
    expect(t.newToday[0].since).toBe("new");
    expect(t.carried).toEqual([]);
  });

  test("blocked yesterday, clean today ⇒ RESOLVED — removed, never dropped", () => {
    const t = dailyTriage(input({
      merchants: [merchant("a.myshopify.com")],
      piByAd: new Map([["a.myshopify.com", pi({ adID: "a.myshopify.com" })]]),
    }), deps({ "a.myshopify.com": "failed:ProductIngestion" }));
    expect(t.resolved).toHaveLength(1);
    expect(t.resolved[0].adID).toBe("a.myshopify.com");
  });

  test("blocked yesterday and gone from the pull is resolved WITH a caveat, not silently", () => {
    const t = dailyTriage(input({}), deps({ "gone.myshopify.com": "failed:ProductIngestion" }));
    expect(t.resolved).toHaveLength(1);
    expect(t.resolved[0].action).toContain("confirm it upgraded rather than dropped out");
  });

  test("carried rows sort worst band first, then oldest", () => {
    const t = dailyTriage(input({
      merchants: [merchant("p3.myshopify.com", "Processing"), merchant("p1.myshopify.com", "Shipped")],
      piByAd: new Map([
        ["p3.myshopify.com", failing("p3.myshopify.com", "ProductIngestion")],
        ["p1.myshopify.com", failing("p1.myshopify.com", "ProductIngestion")],
      ]),
    }), deps({
      "p3.myshopify.com": "failed:ProductIngestion",
      "p1.myshopify.com": "failed:ProductIngestion",
    }, { "p3.myshopify.com": 9, "p1.myshopify.com": 1 }));
    // P1 (Live, an SLA is running) outranks a P3 carried three times longer.
    expect(t.carried.map(r => r.adID)).toEqual(["p1.myshopify.com", "p3.myshopify.com"]);
  });
});

// ── The scope gate still holds on this surface ────────────────────────────────

test.describe("a merchant-side-blocked adID is counted here and named nowhere here", () => {
  // Their adID belongs on exactly three sheets and the triage is not one of them — the
  // workbook leak test enforces the same thing end to end.
  const blocked = pi({
    adID: "woo.example.com", verdict: "not_reached",
    failedSteps: [{ stepName: "ProductIngestion", status: "Failed",
                    errorMessage: "WooCommerce credentials not found for advertiser woo.example.com" } as StepIssue],
  });
  const withBlocked = input({
    merchants: [{ adID: "woo.example.com", state: "Processing", platform: "WooCommerce", agentKind: "commerce" }],
    piByAd: new Map([["woo.example.com", blocked]]),
  });

  test("it is in none of the three named lists", () => {
    const t = dailyTriage(withBlocked, deps({}));
    const named = [...t.newToday, ...t.carried, ...t.resolved].map(r => r.adID);
    expect(named).not.toContain("woo.example.com");
  });

  test("…but it is COUNTED — removed, never dropped", () => {
    expect(dailyTriage(withBlocked, deps({})).merchantBlocked.newToday).toBe(1);
    // Derive the baseline signature rather than hardcoding a label's wording: the point is
    // that the writer and the reader agree, not what the blocker happens to be called.
    const sig = worstBlocker(blocked, "WooCommerce", "commerce", new Set())!.signature;
    expect(sig.startsWith("merchant:")).toBe(true);
    expect(dailyTriage(withBlocked, deps({ "woo.example.com": sig })).merchantBlocked.carried).toBe(1);
  });

  test("with no baseline it is still counted, not silently absent", () => {
    const t = dailyTriage(withBlocked, deps(undefined));
    expect(t.merchantBlocked.carried).toBe(1);
    expect(t.carried).toEqual([]);
  });

  test("clearing a merchant-side block is counted as cleared, not listed", () => {
    const t = dailyTriage(input({}), deps({ "woo.example.com": "merchant:WooCommerce credentials not found" }));
    expect(t.merchantBlocked.resolved).toBe(1);
    expect(t.resolved).toEqual([]);
  });
});

// ── worst blocker: one row per merchant ───────────────────────────────────────

test.describe("worstBlocker — the earliest failure, through the existing classifiers", () => {
  const fleet = new Set<string>();

  test("no PiRow is UNKNOWN — never clean, and it says what to do", () => {
    const w = worstBlocker(undefined, "Shopify", "commerce", fleet)!;
    expect(w.kind).toBe("unknown");
    expect(w.blocker).toContain("Not indexed");
    expect(w.signature).toBe("unknown:not-indexed");
  });

  test("a merchant-side block outranks every step below it", () => {
    const r = pi({
      adID: "x", verdict: "not_reached",
      failedSteps: [step("ProductIngestion", { status: "Failed", errorMessage: "WooCommerce credentials not found for advertiser x" })],
    });
    const w = worstBlocker(r, "Non-Shopify (unknown)", "", fleet)!;
    expect(w.kind).toBe("merchant_blocked");
    expect(w.action).toContain("not our worklist");
  });

  test("an unread step table derives NO blocker — undefined in, undefined out", () => {
    // `stepGaps` answers `undefined` (not `[]`) with no step table, and that must not be
    // laundered into "MISSING: everything".
    expect(worstBlocker(pi({ adID: "x" }), "Shopify", "commerce", fleet)).toBeUndefined();
  });

  test("an EMPTY step table is read-and-everything-missing, which is a real blocker", () => {
    const w = worstBlocker(pi({ adID: "x", allSteps: [] }), "Shopify", "commerce", fleet)!;
    expect(w.kind).toBe("step_missing");
    expect(w.blocker).toContain("Product Ingestion");
  });

  test("a step MISSING fleet-wide is a stale expectation, not this merchant's blocker", () => {
    const everything = new Set([
      "Webhook Registration", "Product Ingestion", "Collection Ingestion",
      "Milvus Product Index Creation", "Milvus Collection Index Creation", "Search Configuration",
      "Brand Voice Configuration", "Shop Policies Configuration", "Client Configuration",
      "Set Configs on CosmosDB", "Enrichment Pipeline", "Entry Point Creation",
      "Metadata Update", "Enrichment Completion", "Enrichment Trigger Index",
    ]);
    expect(worstBlocker(pi({ adID: "x", allSteps: [] }), "Shopify", "commerce", everything)).toBeUndefined();
  });

  test("a FAILED step is named as triage, never as a retrigger candidate", () => {
    const r = pi({ adID: "x", failedSteps: [step("ProductIngestion", { status: "Failed" })] });
    const w = worstBlocker(r, "Shopify", "commerce", fleet)!;
    expect(w.kind).toBe("step_failed");
    expect(w.action).toContain("never retriggered");
  });

  test("the signature is stable across runs for the same blocker", () => {
    const mk = () => pi({ adID: "x", failedSteps: [step("ProductIngestion", { status: "Failed" })] });
    expect(worstBlocker(mk(), "Shopify", "commerce", fleet)!.signature)
      .toBe(worstBlocker(mk(), "Shopify", "commerce", fleet)!.signature);
  });
});

// ── DO NOW ────────────────────────────────────────────────────────────────────

test.describe("DO NOW is the guardrail's own verdict", () => {
  const ms = (over: Partial<TriageInput["msRows"][number]>) => ({
    adID: "a.myshopify.com", step: "MetadataUpdate", stepKey: "MetadataUpdate",
    state: "Shipped", pri: "P1", autoEligible: false, guard: "No — already triggered",
    guardWhy: "Already triggered 1×", ...over,
  });

  test("fireNow is exactly the rows the guardrail cleared", () => {
    const t = dailyTriage(input({
      msRows: [ms({ autoEligible: true, guard: "Yes — never triggered" }), ms({ adID: "b.myshopify.com" })],
    }), deps({}));
    expect(t.fireNow.map(f => f.adID)).toEqual(["a.myshopify.com"]);
  });

  test("every refusal is counted under the reason it was given", () => {
    const t = dailyTriage(input({
      msRows: [
        ms({ adID: "b.myshopify.com" }),
        ms({ adID: "c.myshopify.com" }),
        ms({ adID: "d.myshopify.com", guard: "No — not retriggerable", guardWhy: "no such key" }),
      ],
    }), deps({}));
    expect(t.held).toEqual([
      { code: "already triggered", count: 2, why: "Already triggered 1×" },
      { code: "not retriggerable", count: 1, why: "no such key" },
    ]);
  });

  test("held reasons reconcile against the rows the guardrail refused", () => {
    const rows = [ms({}), ms({ adID: "b" }), ms({ adID: "c", autoEligible: true, guard: "Yes — never triggered" })];
    const t = dailyTriage(input({ msRows: rows }), deps({}));
    expect(t.fireNow.length + t.held.reduce((n, h) => n + h.count, 0)).toBe(rows.length);
  });
});
