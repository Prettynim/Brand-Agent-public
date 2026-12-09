/**
 * tools/modules/bug-fixing.ts
 *
 * Bug Fixing (MCP) — ONE action per merchant (2026-11-12, ops: "Bug Fixing as MCP. These
 * usually test failed and other issue might have. I may need to retrigger or validate the
 * test run.").
 *
 * A pure ladder: the caller reads every input through the EXISTING classifiers (merchant-side
 * blocker, JS-disabled, verified failed step, `missingStepRows` + the guardrail, the
 * enrichment verdict, the Discussion test, `computeGreenReady`) — nothing is re-derived here,
 * this only CHOOSES between their answers, first match wins:
 *
 *   0 UNKNOWN          payload or Discussion unread — re-pull (§0: never a verdict)
 *   1 MERCHANT-SIDE    determined ⇒ MOVE to Blocked on Merchant · undetermined ⇒ confirm first
 *   2 SCRIPT EMAIL     JS disabled — the test never RAN (§2), never "fix test"
 *   3 FIX STEP         a verified failed onboarding step — read the error, bill its owner
 *   4 RETRIGGER STEP   a real MISSING step the guardrail clears · else INVESTIGATE (held)
 *   5 ENRICHMENT       Failed ⇒ retrigger · Queued / In Progress ⇒ wait
 *   6 RE-RUN TEST      never ran · or a fix landed AFTER the failing test (stale verdict)
 *   7 FIX CONFIG       test failed after the last fix, but readiness is not green
 *   8 FIX TEST         test failed after the last fix, readiness green — a real failure
 *   9 MOVE → MT        test passed after entering Bug Fixing, readiness green (confirm)
 *  10 WAIT             test passed, readiness not green — the signal is named
 *
 * Automation (the tests-finished processor) is the usual mover INTO Bug Fixing, so the entry
 * time is the failing test's own time; freshness is judged against FIXES (hub ledger +
 * Discussion manual triggers), never against the entry itself.
 */

export type BugFixAction =
  | "UNKNOWN — re-pull"
  | "MOVE to Blocked on Merchant"
  | "MERCHANT-SIDE — confirm first"
  | "SCRIPT EMAIL — JS disabled"
  | "FIX STEP"
  | "RETRIGGER STEP"
  | "INVESTIGATE STEP — held"
  | "RETRIGGER ENRICHMENT"
  | "WAIT — enrichment running"
  | "RE-RUN TEST"
  | "FIX CONFIG — not green"
  | "FIX TEST — real failure"
  | "MOVE to Merchant Testing"
  | "WAIT — not green";

/** Worklist order — worst / most actionable first. */
export const BUG_FIX_ORDER: BugFixAction[] = [
  "FIX TEST — real failure", "RE-RUN TEST", "RETRIGGER STEP", "RETRIGGER ENRICHMENT", "FIX STEP",
  "FIX CONFIG — not green", "INVESTIGATE STEP — held", "MOVE to Merchant Testing", "MOVE to Blocked on Merchant",
  "MERCHANT-SIDE — confirm first", "SCRIPT EMAIL — JS disabled", "WAIT — enrichment running", "WAIT — not green",
  "UNKNOWN — re-pull",
];

/** The actions whose merchants go to the Test Runner (our own suite — a second, independent check). */
export const TEST_RUNNER_ACTIONS: ReadonlySet<BugFixAction> = new Set(["RE-RUN TEST", "FIX TEST — real failure"]);

export interface BugFixMissing { step: string; stepKey: string; fire: boolean; guard: string; why: string }

export interface BugFixInput {
  /** Onboarding payload read (PiRow present, not unknown / fetch_error). */
  read: boolean;
  discussionRead: boolean;
  merchantSide?: { label: string; determined: boolean; action: string };
  /** `jsDisabledReason` — "" when the store is not known to be JS-disabled. */
  jsDisabled: string;
  /** A verified (not stale) failed step, Fully Onboarded already excused. */
  failedStep?: { name: string; error: string };
  /** Real missing steps (not by-design, not fleet-wide), with the guardrail's verdict. */
  missing: BugFixMissing[];
  enrichment: "Completed" | "Failed" | "InProgress" | "Missing";
  test: { status: "pass" | "fail" | "not_run" | undefined; finishedAt: string; unavailable: string };
  /** Newest fix on the merchant (ledger or Discussion manual trigger). "" = none on record. */
  lastFixAt: string; lastFixWhat: string;
  /** When it entered Bug Fixing. undefined = UNKNOWN (Discussion unread / no transition found). */
  enteredAt: string | undefined;
  green: boolean;
  /** Which readiness signals are not green, in words ("" when green). */
  notGreen: string;
}

export type TestFreshness = "FRESH" | "STALE" | "UNKNOWN" | "—";

export interface BugFixVerdict {
  action: BugFixAction;
  why: string;
  /** The step key / TC / signal the action is about ("" = none). */
  target: string;
  freshness: TestFreshness;
}

const t = (s: string) => Date.parse(s || "");
const day = (s: string) => (s || "").slice(0, 16).replace("T", " ");

/** Is the last test older than the last fix? UNKNOWN when the test has no time. */
export function testFreshness(i: Pick<BugFixInput, "test" | "lastFixAt">): TestFreshness {
  if (i.test.status !== "fail" && i.test.status !== "pass") return "—";
  if (!Number.isFinite(t(i.test.finishedAt))) return "UNKNOWN";
  if (!i.lastFixAt) return "FRESH";
  return t(i.lastFixAt) > t(i.test.finishedAt) ? "STALE" : "FRESH";
}

export function bugFixAction(i: BugFixInput): BugFixVerdict {
  const freshness = testFreshness(i);
  const v = (action: BugFixAction, why: string, target = ""): BugFixVerdict => ({ action, why, target, freshness });

  if (!i.read) return v("UNKNOWN — re-pull", "The onboarding payload was not read this run — nothing about this merchant can be judged");
  if (i.merchantSide) {
    return i.merchantSide.determined
      ? v("MOVE to Blocked on Merchant", `${i.merchantSide.label} — ${i.merchantSide.action}. The merchant must act; a test or retrigger cannot clear it`, i.merchantSide.label)
      : v("MERCHANT-SIDE — confirm first", `${i.merchantSide.label} — cause UNDETERMINED; confirm before moving`, i.merchantSide.label);
  }
  if (!i.discussionRead) return v("UNKNOWN — re-pull", "The Discussion was not read — the test verdict and retrigger history are UNKNOWN");
  if (i.jsDisabled) return v("SCRIPT EMAIL — JS disabled", `The test never ran — ${i.jsDisabled}. Ask the merchant to enable JS (Email Tools → Script)`);
  if (i.failedStep) return v("FIX STEP", `${i.failedStep.name} failed — ${i.failedStep.error || "no error text"}. A failed step is never retriggered: read it and bill its owner`, i.failedStep.name);
  const fire = i.missing.filter(m => m.fire);
  if (fire.length) return v("RETRIGGER STEP", `MISSING and never triggered: ${fire.map(m => m.step).join(", ")} — Merchant Fixer → Bug Fixing segment`, fire.map(m => m.stepKey).join(", "));
  if (i.missing.length) {
    const m = i.missing[0];
    return v("INVESTIGATE STEP — held", `${i.missing.map(x => x.step).join(", ")} still MISSING — guardrail: ${m.guard}${m.why ? ` (${m.why})` : ""}. A human's call, not another auto-fire`, i.missing.map(x => x.stepKey || x.step).join(", "));
  }
  if (i.enrichment === "Failed")     return v("RETRIGGER ENRICHMENT", "Enrichment Failed (Readiness) — the test cannot be judged until it completes", "Enrichment");
  if (i.enrichment === "InProgress") return v("WAIT — enrichment running", "Enrichment is Queued / In Progress — re-run the test once it completes", "Enrichment");

  const s = i.test.status;
  if (s === undefined || i.test.unavailable) {
    return v("UNKNOWN — re-pull", `The test verdict could not be read${i.test.unavailable ? ` — ${i.test.unavailable}` : ""}`);
  }
  if (s === "not_run") return v("RE-RUN TEST", "No test verdict on record — the test never ran (Not Run is never Test Failed)");
  if (s === "fail") {
    if (freshness === "STALE") {
      return v("RE-RUN TEST", `The failing test (${day(i.test.finishedAt)}) is OLDER than the last fix (${day(i.lastFixAt)} — ${i.lastFixWhat}). Its verdict predates the fix`);
    }
    if (!i.green) {
      return v("FIX CONFIG — not green", `Test failed${freshness === "UNKNOWN" ? " (time UNKNOWN)" : ` ${day(i.test.finishedAt)}`}, and readiness is not green: ${i.notGreen}. Fix that, then re-run the test`, i.notGreen);
    }
    return v("FIX TEST — real failure", freshness === "UNKNOWN"
      ? "Test failed, readiness green — but the test time is UNKNOWN, so it may predate a fix: validate in Test Runner first"
      : `Test failed ${day(i.test.finishedAt)} with no fix since, and readiness is green — a real storefront failure. Read the timeline; validate in Test Runner`);
  }
  // pass
  if (!i.green) return v("WAIT — not green", `Test passed, but readiness is not green: ${i.notGreen}`, i.notGreen);
  if (i.enteredAt === undefined) {
    return v("MOVE to Merchant Testing", `Test passed (${day(i.test.finishedAt)}) and readiness is green — Bug Fixing entry time UNKNOWN, so confirm the pass is the newer event`);
  }
  if (Number.isFinite(t(i.test.finishedAt)) && t(i.test.finishedAt) > t(i.enteredAt)) {
    return v("MOVE to Merchant Testing", `Test PASSED ${day(i.test.finishedAt)}, after entering Bug Fixing (${day(i.enteredAt)}), and readiness is green — confirm and move back`);
  }
  return v("RE-RUN TEST", `The passing test (${day(i.test.finishedAt) || "time UNKNOWN"}) is not newer than the move into Bug Fixing (${day(i.enteredAt)}) — re-run to confirm`);
}
