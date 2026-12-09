/**
 * tests/retrigger-policy.spec.ts
 *
 * Unit tests for THE retrigger guardrail (2026-09-03):
 *   - priority per state, and what the default scope is cut from,
 *   - a step is fired only when it is MISSING and has NEVER been triggered,
 *   - enrichment that is already triggered/queued is left alone — backlog is expected;
 *     only a Failed or a stalled enrichment is fired,
 *   - UNKNOWN never becomes an invitation to write.
 *
 * Pure logic — no browser, no network. Run with: npm run test:unit
 */

import { test, expect } from "@playwright/test";
import {
  statePriority, priorityTag, priorityBreakdown, parsePriorities, inPriorityScope,
  stepRetriggerDecision, decisionCell, enrichmentStallHours,
  STATE_BANDS, UNKNOWN_BAND, DEFAULT_PRIORITIES,
  type TriggerRecord, type EnrichmentState, type StepDecisionInput,
} from "../tools/modules/retrigger-policy";

const HOUR = 3600_000;
const NOW  = Date.parse("2026-09-03T12:00:00Z");
const hoursAgo = (h: number) => new Date(NOW - h * HOUR).toISOString();

/** A clean, fully-verified history — the only shape that clears the gate. */
const never = (over: Partial<TriggerRecord> = {}): TriggerRecord =>
  ({ last: "", count: 0, source: "", discussionRead: true, ...over });

const decide = (over: Partial<StepDecisionInput> = {}) => stepRetriggerDecision({
  stepKey: "ProductIngestion", kind: "missing", state: "Processing",
  history: never(), now: NOW, ...over,
});

// ── Priority per state ────────────────────────────────────────────────────────

test.describe("priority per state", () => {
  test("the bands are the ones ops asked for", () => {
    expect(priorityTag("Shipped")).toBe("P1");
    expect(priorityTag("Flighting")).toBe("P1");
    expect(priorityTag("Merchant Testing")).toBe("P2");
    expect(priorityTag("Processing")).toBe("P3");
    expect(priorityTag("Blocked on Merchant")).toBe("P4");
    expect(priorityTag("Blocked on Safety")).toBe("P4");
  });

  test("Bug Fixing / Pending / Uninstalled / Store Unavailable / Waitlisted are P5 — out of scope", () => {
    for (const s of ["Bug Fixing", "Pending", "Pending Analysis", "Merchant Uninstalled",
                     "Uninstalled", "Store Unavailable", "Waitlisted"]) {
      expect(priorityTag(s), s).toBe("P5");
      expect(statePriority(s).inScope, s).toBe(false);
    }
  });

  test("only P1, P2 and P3 are on by default", () => {
    expect(DEFAULT_PRIORITIES).toEqual([1, 2, 3]);
    expect(STATE_BANDS.filter(b => b.byDefault).map(b => b.pri)).toEqual([1, 2, 3]);
    expect(statePriority("Blocked on Safety").byDefault).toBe(false);
    expect(statePriority("Waitlisted").byDefault).toBe(false);
  });

  test("matching is robust to spacing and case — the portal is not consistent", () => {
    expect(priorityTag("merchant testing")).toBe("P2");
    expect(priorityTag("MERCHANT_TESTING")).toBe("P2");
    expect(priorityTag("Blocked-on-Safety")).toBe("P4");
  });

  test("an unrecognised state is UNKNOWN — never P1, never quietly out of scope", () => {
    const b = statePriority("Some New Lifecycle State");
    expect(b).toBe(UNKNOWN_BAND);
    expect(b.pri).toBeNull();
    expect(priorityTag("")).toBe("—");
    expect(b.byDefault).toBe(false);
    expect(b.note).toMatch(/no priority/i);
  });

  test("an empty selection falls back to the default, an explicit one is honoured", () => {
    expect(parsePriorities(undefined)).toEqual([1, 2, 3]);
    expect(parsePriorities([])).toEqual([1, 2, 3]);
    expect(parsePriorities([1, 4])).toEqual([1, 4]);
    expect(parsePriorities("p2,p5")).toEqual([2, 5]);
    expect(parsePriorities([9, 0, "x"])).toEqual([1, 2, 3]);   // nothing valid ⇒ default
  });

  test("the breakdown counts EVERY band, and says which were not selected", () => {
    const out = priorityBreakdown(
      ["Shipped", "Shipped", "Processing", "Waitlisted", "Nonsense"], [1, 2, 3]);
    expect(out).toContain("P1 2");
    expect(out).toContain("P3 1");
    expect(out).toContain("P5 1 (not selected)");
    expect(out).toContain("Unknown 1 (not selected)");
  });

  test("scope membership follows the selection, not the band's default", () => {
    expect(inPriorityScope("Blocked on Safety", [1, 2, 3])).toBe(false);
    expect(inPriorityScope("Blocked on Safety", [4])).toBe(true);
    expect(inPriorityScope("Nonsense", [1, 2, 3, 4, 5])).toBe(false);   // UNKNOWN is in no band
  });
});

// ── MISSING + never triggered ─────────────────────────────────────────────────

test.describe("only MISSING and never triggered is ever fired", () => {
  test("a missing, never-triggered step in scope is cleared", () => {
    const d = decide();
    expect(d.allow).toBe(true);
    expect(d.code).toBe("never_triggered");
    expect(d.unverified).toBe(false);
    expect(decisionCell(d)).toBe("Yes — never triggered");
  });

  test("a FAILED step is never fired — it already ran", () => {
    const d = decide({ kind: "failed" });
    expect(d.allow).toBe(false);
    expect(d.code).toBe("not_missing");
    expect(d.reason).toMatch(/already ran/i);
  });

  test("skipped / no-status / N-A timing are not retrigger candidates either", () => {
    for (const kind of ["skipped", "no_status", "na_timing"] as const) {
      const d = decide({ kind });
      expect(d.allow, kind).toBe(false);
      expect(d.code, kind).toBe("not_missing");
    }
  });

  test("ANY trigger on record holds the step back — at any age", () => {
    for (const h of [1, 7, 72, 24 * 30]) {
      const d = decide({ history: never({ last: hoursAgo(h), count: 1, source: "hub ledger" }) });
      expect(d.allow, `${h}h`).toBe(false);
      expect(d.code, `${h}h`).toBe("already_triggered");
      // …but it stays on a human's list. Held is not the same as hidden.
      expect(d.retryable, `${h}h`).toBe(true);
    }
  });

  test("the reason names the source and the age, so the row is readable without the ledger", () => {
    const d = decide({ history: never({ last: hoursAgo(50), count: 3, source: "discussion (manual)" }) });
    expect(d.reason).toContain("3×");
    expect(d.reason).toContain("2d");
    expect(d.reason).toContain("discussion (manual)");
  });

  test("a step with no valid retrigger key is never posted blind", () => {
    const d = decide({ stepKey: "" });
    expect(d.allow).toBe(false);
    expect(d.code).toBe("not_retriggerable");
  });
});

// ── UNKNOWN never authorises a write ──────────────────────────────────────────

test.describe("unknown history", () => {
  test("an unread Discussion still fires, but the verdict is flagged single-source", () => {
    const d = decide({ history: never({ discussionRead: false }) });
    expect(d.allow).toBe(true);
    expect(d.code).toBe("never_triggered_unverified");
    expect(d.unverified).toBe(true);
    expect(d.reason).toMatch(/2026-08-21/);
    expect(decisionCell(d)).toBe("Yes (unverified) — never triggered unverified");
  });

  test("a history that could NOT be read denies — an unread history is not a clean one", () => {
    const d = decide({ history: never({ discussionRead: false, unreadable: true }) });
    expect(d.allow).toBe(false);
    expect(d.code).toBe("history_unknown");
    expect(d.reason).toMatch(/UNKNOWN is never an invitation to write/);
  });

  test("an unknown STATE is out of every band, so nothing is fired on it", () => {
    const d = decide({ state: "Brand New State" });
    expect(d.allow).toBe(false);
    expect(d.code).toBe("out_of_priority");
    expect(d.reason).toMatch(/no priority band/);
  });

  test("a blank state is UNKNOWN, not P1", () => {
    expect(decide({ state: "" }).code).toBe("out_of_priority");
  });
});

// ── Priority gate ─────────────────────────────────────────────────────────────

test.describe("priority gate", () => {
  test("P4 and P5 are refused under the default scope, however clean their history", () => {
    for (const s of ["Blocked on Safety", "Blocked on Merchant", "Waitlisted", "Bug Fixing"]) {
      const d = decide({ state: s });
      expect(d.allow, s).toBe(false);
      expect(d.code, s).toBe("out_of_priority");
    }
  });

  test("…and are worked when they are deliberately selected", () => {
    const d = decide({ state: "Blocked on Safety", priorities: [4] });
    expect(d.allow).toBe(true);
    expect(d.code).toBe("never_triggered");
  });

  test("narrowing the scope removes a merchant that would otherwise be fired", () => {
    expect(decide({ state: "Processing", priorities: [1] }).code).toBe("out_of_priority");
    expect(decide({ state: "Processing", priorities: [1, 2, 3] }).allow).toBe(true);
  });

  test("scope is checked FIRST — an out-of-scope merchant is not judged on its steps", () => {
    const d = decide({ state: "Waitlisted", kind: "failed", stepKey: "" });
    expect(d.code).toBe("out_of_priority");   // not not_missing, not not_retriggerable
  });
});

// ── Enrichment: backlog vs stall ──────────────────────────────────────────────

test.describe("enrichment — a backlog is not a fault", () => {
  const enrDecide = (enrichment: EnrichmentState | undefined, over: Partial<StepDecisionInput> = {}) =>
    decide({ stepKey: "Enrichment", state: "Shipped", enrichment, ...over });

  test("queued / in progress is LEFT ALONE — retriggering does not make it faster", () => {
    const d = enrDecide({ verdict: "InProgress", status: "Queued", at: hoursAgo(3) });
    expect(d.allow).toBe(false);
    expect(d.code).toBe("enrichment_running");
    expect(d.reason).toMatch(/will NOT make it happen faster/);
    expect(d.reason).toMatch(/backlog/);
  });

  test("…for as long as it keeps moving inside the stall window", () => {
    const stall = enrichmentStallHours();
    expect(enrDecide({ verdict: "InProgress", status: "Started", at: hoursAgo(stall - 1) }).code)
      .toBe("enrichment_running");
  });

  test("a STALLED enrichment is fired — it has stopped moving", () => {
    const stall = enrichmentStallHours();
    const d = enrDecide({ verdict: "InProgress", status: "Started", at: hoursAgo(stall + 1) });
    expect(d.allow).toBe(true);
    expect(d.code).toBe("enrichment_stalled");
    expect(d.reason).toMatch(/no longer backlog/);
  });

  test("a FAILED enrichment is fired in any state — it is not processing at all", () => {
    for (const state of ["Shipped", "Merchant Testing", "Processing"]) {
      const d = enrDecide({ verdict: "Failed", status: "Failed", at: hoursAgo(1) }, { state });
      expect(d.allow, state).toBe(true);
      expect(d.code, state).toBe("enrichment_not_processing");
    }
  });

  test("an in-progress enrichment with NO timestamp is UNKNOWN — backlog cannot be told from stall", () => {
    const d = enrDecide({ verdict: "InProgress", status: "Started", at: "" });
    expect(d.allow).toBe(false);
    expect(d.code).toBe("enrichment_age_unknown");
  });

  test("a completed enrichment has nothing to retrigger", () => {
    expect(enrDecide({ verdict: "Completed", status: "Completed", at: hoursAgo(2) }).code)
      .toBe("enrichment_completed");
  });

  test("missing enrichment below Live is by design — it does not run until the merchant ships", () => {
    for (const state of ["Merchant Testing", "Processing"]) {
      const d = enrDecide({ verdict: "Missing", status: "", at: "" }, { state });
      expect(d.allow, state).toBe(false);
      expect(d.code, state).toBe("enrichment_by_design");
    }
  });

  test("…but missing enrichment on a LIVE merchant is real work", () => {
    const d = enrDecide({ verdict: "Missing", status: "", at: "" }, { state: "Shipped" });
    expect(d.allow).toBe(true);
    expect(d.code).toBe("never_triggered");
  });

  test("the enrichment rule OUTRANKS never-triggered — a queued job is not fired even if untouched", () => {
    const d = enrDecide({ verdict: "InProgress", status: "Queued", at: hoursAgo(1) },
                        { history: never() });    // pristine history
    expect(d.allow).toBe(false);
    expect(d.code).toBe("enrichment_running");
  });

  test("no enrichment state read on a Live merchant is UNKNOWN, not a green light", () => {
    const d = enrDecide(undefined, { state: "Shipped" });
    expect(d.allow).toBe(false);
    expect(d.code).toBe("enrichment_age_unknown");
  });

  test("the rule keys off the step name, so every enrichment spelling is covered", () => {
    for (const key of ["Enrichment", "EnrichmentCompletion", "TriggerIndexerFromEnrichment"]) {
      const d = decide({ stepKey: key, state: "Shipped",
                         enrichment: { verdict: "InProgress", status: "Queued", at: hoursAgo(1) } });
      expect(d.code, key).toBe("enrichment_running");
    }
  });
});

// ── The guardrail's own shape ─────────────────────────────────────────────────

test.describe("every refusal is named", () => {
  test("no decision is ever returned without a reason", () => {
    const cases: Partial<StepDecisionInput>[] = [
      {}, { kind: "failed" }, { stepKey: "" }, { state: "Waitlisted" }, { state: "???" },
      { history: never({ last: hoursAgo(9) }) },
      { history: never({ unreadable: true }) },
      { stepKey: "Enrichment", state: "Shipped", enrichment: { verdict: "InProgress", status: "Queued", at: hoursAgo(1) } },
      { stepKey: "Enrichment", state: "Processing", enrichment: { verdict: "Missing", status: "", at: "" } },
    ];
    for (const c of cases) {
      const d = decide(c);
      expect(d.reason.length, JSON.stringify(c)).toBeGreaterThan(20);
      expect(d.code, JSON.stringify(c)).toBeTruthy();
    }
  });

  test("a denial is never also an allow — the two flags cannot both be set", () => {
    const d = decide({ history: never({ last: hoursAgo(9) }) });
    expect(d.allow).toBe(false);
    expect(d.unverified).toBe(false);
  });
});

// ── G1 / G2 (2026-12-07, readiness review §4.5) ────────────────────────────────

test.describe("G1 — upstream first: Milvus is held while ingestion is MISSING", () => {
  const milvus = (missingKeys?: string[]) => decide({ stepKey: "MilvusProductIndexCreation", missingKeys });

  test("held, named, with the step to fire first", () => {
    const d = milvus(["ProductIngestion", "MilvusProductIndexCreation"]);
    expect(d.allow).toBe(false);
    expect(d.code).toBe("upstream_missing");
    expect(d.reason).toContain("ProductIngestion");
  });

  test("both ingestion steps missing are both named", () => {
    expect(milvus(["ProductIngestion", "CollectionIngestion", "MilvusProductIndexCreation"]).reason)
      .toMatch(/ProductIngestion and CollectionIngestion are still MISSING/);
  });

  test("ingestion already ran ⇒ Milvus clears as before; ingestion itself is never held", () => {
    expect(milvus(["MilvusProductIndexCreation"]).allow).toBe(true);
    expect(decide({ stepKey: "ProductIngestion", missingKeys: ["ProductIngestion", "MilvusProductIndexCreation"] }).allow).toBe(true);
  });

  test("siblings not passed ⇒ the pre-existing behaviour, no invented hold", () => {
    expect(milvus(undefined).allow).toBe(true);
  });
});

test.describe("G2 — Client Config is held while Waitlisted", () => {
  test("Waitlisted (P5 ticked) ⇒ not_in_state, never fired", () => {
    const d = decide({ stepKey: "AdvertiserClientConfig", state: "Waitlisted", priorities: [5] });
    expect(d.allow).toBe(false);
    expect(d.code).toBe("not_in_state");
    expect(d.reason).toMatch(/Waitlisted/);
  });

  test("any other state, and any other step in Waitlisted, are unchanged", () => {
    expect(decide({ stepKey: "AdvertiserClientConfig", state: "Processing" }).allow).toBe(true);
    expect(decide({ stepKey: "ProductIngestion", state: "Waitlisted", priorities: [5] }).allow).toBe(true);
  });
});
