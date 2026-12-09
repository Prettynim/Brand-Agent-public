/**
 * tools/modules/retrigger-guard.ts
 *
 * Shared Shopify-rate-limit guardrail + audit ledger for every per-advertiser
 * retrigger WRITE in the Hub (brand voice, safety). Shopify began 429-throttling
 * us suddenly (suspected Shopify-side change), so every write path now funnels
 * through here to protect newly-onboarded merchants' SLAs.
 *
 * Guardrails (all env-overridable):
 *   RETRIGGER_MAX_RUNS_PER_DAY  (1)    — real write-runs per calendar day, per tool
 *   RETRIGGER_COOLDOWN_HOURS    (2)    — min gap between submissions for one advertiser+action
 *   RETRIGGER_HOURLY_CAP        (15)   — max advertiser submissions per rolling hour (all actions)
 *   RETRIGGER_MIN_DELAY_MS      (1500) — min spacing between write calls
 *   RETRIGGER_GUARDED_KINDS     ("brandvoice,safety") — issue kinds subject to the guard
 *   RETRIGGER_STEP_COOLDOWN_HOURS (6)  — min gap before re-firing the SAME onboarding step
 *
 * ── 2026-08-21: every write is recorded, not just the guarded ones ────────────────────
 * Onboarding-step and webhook retriggers used to leave NO ledger entry, so "did I already
 * trigger this missing step, and when?" was unanswerable and the same step got re-fired run
 * after run. They are now recorded as `onboarding:<StepKey>` / `webhooks` with
 * `guarded:false`, which keeps them out of the hourly-cap arithmetic (unchanged since
 * 2026-07-16) while making the history readable — see `retriggerHistory()`.
 *
 * Persistence (tools/data/):
 *   retrigger-ledger.json — every submission { adID, action, ts, runId, tool }
 *   hub-runs.json         — every Hub run     { runId, tool, ts, dateKey, dryRun, … }
 *
 * A 429 from Shopify/portal is surfaced by the callers; on 429 the write phase
 * stops immediately (retries paused) and the run is recorded `throttled:true`.
 */

import * as fs   from "fs";
import * as path from "path";

const DATA_DIR    = path.join(__dirname, "..", "data");
const LEDGER_FILE = path.join(DATA_DIR, "retrigger-ledger.json");
const RUNS_FILE   = path.join(DATA_DIR, "hub-runs.json");

export interface LedgerEntry {
  adID: string;
  /** `brandvoice` · `safety` · `webhooks` · `onboarding:<StepKey>` — see `stepAction()`. */
  action: string;
  ts: string;
  runId: string;
  tool: string;
  /**
   * Whether this write counts against the Shopify throttle quota.
   *
   * Only the guarded kinds (brandvoice / safety) do. Onboarding-step and webhook writes are
   * recorded for HISTORY — "when did I last trigger this?" — without changing the quota
   * arithmetic that has been in force since 2026-07-16. **Entries written before this field
   * existed have no flag**; they are all brandvoice/safety, so an absent flag is read as
   * guarded (see `isQuota`) rather than silently dropping historical usage out of the cap.
   */
  guarded?: boolean;
}

/** Valid onboarding step keys — verbatim from the portal bundle's retrigger guard.
 *  `POST /api/brands/retrigger-onboarding-step` accepts nothing else as `stepKey`. */
export const STEP_KEYS = [
  "ProductIngestion", "CollectionIngestion", "MilvusProductIndexCreation",
  "WebhookRegistration", "Enrichment", "EntryPoint", "EnableScriptInjection",
  "MetadataUpdate", "AdvertiserBrandVoiceConfig", "AdvertiserShopPoliciesConfig",
  "AdvertiserClientConfig",
];
const STEP_KEY_BY_NORM = new Map(STEP_KEYS.map(k => [k.toLowerCase(), k]));

/**
 * Portal step names → a valid `stepKey`.
 * `onboardingOverallStatus.missingSteps` / `failedSteps` entries look like
 * `ProductIngestion (Shopify StoreFront API error…)` or
 * `Advertiser eligibility check: NotEligible/InProgress` — strip the parenthetical/suffix and
 * match case-insensitively. **A name that is not a valid key returns `""`**: it is not
 * retriggerable, and POSTing a made-up stepKey is how a fix run quietly does nothing.
 */
export function toStepKey(name: unknown): string {
  const raw = String(name ?? "").split(/[(:]/)[0].trim().toLowerCase();
  return STEP_KEY_BY_NORM.get(raw) ?? "";
}

/** Ledger action for one onboarding step, so history is per step, not per merchant. */
export const stepAction = (stepKey: string): string => `onboarding:${stepKey}`;

/** One step the portal reported, as the retrigger surfaces see it. */
export interface StepCandidate {
  /** The portal's OWN name, verbatim minus the "(detail)" suffix. Never "". */
  step:    string;
  /** The retrigger API's key — **"" when the portal's name is not one it accepts**. */
  stepKey: string;
  kind:    "missing" | "failed";
}

/**
 * THE canonicaliser: the portal's rollup step lists → retrigger candidates.
 *
 * ONE function, two surfaces (per the one-rule-two-surfaces rule) — the `Missing Steps
 * (Action)` sheet and the Merchant Fixer's write path both read it, so a step the sheet
 * lists can never be a step the fixer silently never saw.
 *
 * **A name outside `STEP_KEYS` is KEPT with `stepKey: ""`, never dropped.** The Merchant
 * Fixer used to map-and-filter here, which deleted the candidate before the guardrail ever
 * saw it: a merchant whose missing steps were ALL unmappable produced no row, no held
 * entry and no log line, and read exactly like a clean merchant. That is UNKNOWN rendered
 * as a verdict. Those names now reach `stepRetriggerDecision`, which refuses them by name
 * as `not_retriggerable` — visible on the row, in the log and on `Held by Guardrail`.
 *
 * This is not hypothetical and it is not evenly spread: on the 2026-09-08 Processing pull
 * the portal named `ProductIndexCreation` (no such key) on 35 non-Shopify merchants against
 * 1 Shopify one, and `AdvertiserEnrichmentConfig` (no such key) on 355 Shopify merchants.
 *
 * MISSING wins over FAILED for the same step — a step cannot be both, and only MISSING is
 * ever fired. Deduped per kind on the cleaned name, case-insensitively.
 */
export function stepCandidates(missing: unknown, failed: unknown): StepCandidate[] {
  // `analyzeSteps().missingRequired` has already stripped the parenthetical; a portal
  // rollup read raw has not. Strip again — it is idempotent — so both callers agree.
  const clean = (s: unknown): string => String(s ?? "").split("(")[0].trim();
  const out: StepCandidate[] = [];
  const seen = new Map<string, string>();   // cleaned name (lc) → stepKey
  const push = (kind: "missing" | "failed") => (raw: unknown): void => {
    const step = clean(raw);
    if (!step) return;
    const lc = step.toLowerCase();
    if (seen.has(lc)) return;
    const stepKey = toStepKey(step);
    // A FAILED entry naming the same KEY as a MISSING one is the same step: missing wins.
    if (kind === "failed" && stepKey && [...seen.values()].includes(stepKey)) return;
    seen.set(lc, stepKey);
    out.push({ step, stepKey, kind });
  };
  (Array.isArray(missing) ? missing : []).forEach(push("missing"));
  (Array.isArray(failed)  ? failed  : []).forEach(push("failed"));
  return out;
}

export interface RunEntry {
  runId: string;
  tool: string;
  ts: string;
  dateKey: string;                // YYYY-MM-DD (local) — the calendar day of the run
  dryRun: boolean;
  segment?: string;
  audited: number;                // merchants examined
  eligible: number;               // merchants with a guarded issue
  submitted: number;              // real writes made
  newSubmitted: number;           // of `submitted`, first-ever for that advertiser
  skippedCooldown: number;
  deferredHourly: number;
  deferredDaily: number;          // >0 when the daily run guard blocked all writes
  throttled: boolean;             // a 429 stopped the run
  note?: string;
}

function num(v: string | undefined, d: number): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : d;
}

export function guardConfig() {
  const kinds = String(process.env.RETRIGGER_GUARDED_KINDS ?? "brandvoice,safety")
    .split(",").map(s => s.trim().toLowerCase()).filter(Boolean);
  return {
    maxRunsPerDay: num(process.env.RETRIGGER_MAX_RUNS_PER_DAY, 1),
    cooldownHours: num(process.env.RETRIGGER_COOLDOWN_HOURS, 2),
    /** An onboarding step needs time to actually run before re-firing means anything.
     *  Longer than the brandvoice/safety cooldown for that reason. */
    stepCooldownHours: num(process.env.RETRIGGER_STEP_COOLDOWN_HOURS, 6),
    hourlyCap:     num(process.env.RETRIGGER_HOURLY_CAP, 15),
    minDelayMs:    num(process.env.RETRIGGER_MIN_DELAY_MS, 1500),
    guardedKinds:  new Set(kinds),
  };
}

function readJsonArr<T>(fp: string): T[] {
  try { const j = JSON.parse(fs.readFileSync(fp, "utf8")); return Array.isArray(j) ? j : []; }
  catch { return []; }
}
function writeJsonArr(fp: string, arr: unknown[]): void {
  try { fs.mkdirSync(path.dirname(fp), { recursive: true }); fs.writeFileSync(fp, JSON.stringify(arr, null, 2)); }
  catch { /* best-effort — a lost ledger write must not crash a run */ }
}

export function loadRuns(): RunEntry[]     { return readJsonArr<RunEntry>(RUNS_FILE); }
export function loadLedger(): LedgerEntry[] { return readJsonArr<LedgerEntry>(LEDGER_FILE); }

/** Does this entry consume the Shopify throttle quota? Absent flag ⇒ yes (legacy entries). */
const isQuota = (e: LedgerEntry): boolean => e.guarded !== false;

// ── Retrigger history: "did I already trigger this, and when?" ────────────────

export interface TriggerHistory {
  /** Most recent submission (ISO), "" when never. */
  last:  string;
  count: number;
  /** Whole hours since `last`; `null` when never triggered — NOT 0, which reads as "just now". */
  hoursAgo: number | null;
}

const NEVER: TriggerHistory = { last: "", count: 0, hoursAgo: null };

/**
 * Every submission in the ledger, indexed by `adID|action` and by `adID`.
 *
 * This is what stops the same missing step being retriggered every run: a step already
 * submitted an hour ago has not had time to complete, and firing it again only burns the
 * Shopify budget the guard exists to protect.
 *
 * **A blank history means "no record", not "never triggered"** — writes made before a
 * kind was recorded at all (onboarding steps and webhooks, until 2026-08-21) left no entry.
 * Callers must render that as unknown rather than as an invitation to fire again.
 */
export function retriggerHistory(now = Date.now()): {
  forStep(adID: string, stepKey: string): TriggerHistory;
  forAction(adID: string, action: string): TriggerHistory;
  forMerchant(adID: string): TriggerHistory;
  /** Earliest entry in the ledger — before this, nothing was recorded for anyone. */
  since: string;
  size: number;
} {
  const ledger = loadLedger();
  const byKey  = new Map<string, { last: number; count: number }>();
  const bump = (k: string, t: number) => {
    const cur = byKey.get(k);
    if (!cur) byKey.set(k, { last: t, count: 1 });
    else { cur.count++; if (t > cur.last) cur.last = t; }
  };
  let since = Infinity;
  for (const e of ledger) {
    const t = Date.parse(e.ts);
    if (!Number.isFinite(t)) continue;
    if (t < since) since = t;
    const ad = e.adID.toLowerCase();
    bump(`${ad}|${e.action}`, t);
    bump(ad, t);
  }
  const read = (k: string): TriggerHistory => {
    const v = byKey.get(k);
    if (!v) return NEVER;
    return { last: new Date(v.last).toISOString(), count: v.count, hoursAgo: Math.floor((now - v.last) / 3600_000) };
  };
  return {
    forStep:     (adID, stepKey) => read(`${adID.toLowerCase()}|${stepAction(stepKey)}`),
    forAction:   (adID, action)  => read(`${adID.toLowerCase()}|${action}`),
    forMerchant: (adID)          => read(adID.toLowerCase()),
    since: Number.isFinite(since) ? new Date(since).toISOString() : "",
    size:  ledger.length,
  };
}

/** "3d 4h ago" / "42m ago" / "" — how long since a submission. */
export function agoLabel(iso: string, now = Date.now()): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "";
  const mins = Math.max(0, Math.round((now - t) / 60000));
  if (mins < 60) return `${mins}m ago`;
  const h = Math.floor(mins / 60), m = mins % 60;
  if (h < 24) return `${h}h ${m}m ago`;
  return `${Math.floor(h / 24)}d ${h % 24}h ago`;
}

export function dateKeyOf(d = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export interface RunGuard {
  runId: string;
  config: ReturnType<typeof guardConfig>;
  /** True if this issue kind is subject to the throttle guard. */
  isGuarded(kind: string): boolean;
  /** Gate a real write run against the per-day run cap. Dry-runs are always allowed. */
  precheckDay(dryRun: boolean): { allowed: boolean; reason: string; priorToday: number };
  /** First time this advertiser has EVER been submitted (any action) → "new". */
  isNew(adID: string): boolean;
  /** Cooldown state for one advertiser+action. */
  cooldown(adID: string, action: string): { blocked: boolean; minsAgo: number };
  /** Advertiser submissions in the last rolling hour (ledger, incl. this run). */
  hourlyUsed(): number;
  hourlyRemaining(): number;
  /** Unguarded writes (onboarding steps / webhooks) in the last hour — reported, not capped. */
  hourlyUnguarded(): number;
  /** Record a real submission (appends to in-memory + on-disk ledger). */
  record(adID: string, action: string): void;
  /** History for one advertiser+action across ALL past runs — "when did I last fire this?" */
  lastTriggered(adID: string, action: string): TriggerHistory;
  /** Persist a run-summary row to the run log. */
  recordRun(entry: Omit<RunEntry, "runId" | "tool" | "ts" | "dateKey">): RunEntry;
}

/**
 * Create a run-scoped guard. Loads the ledger once into memory; `record()` appends
 * to both memory and disk so cooldown / hourly checks reflect writes made earlier
 * in the same run.
 */
export function createRunGuard(tool: string): RunGuard {
  const config  = guardConfig();
  const ledger  = loadLedger();
  const runId   = `${tool}-${Date.now()}`;
  const nowKey  = dateKeyOf();
  const everSub = new Set(ledger.map(e => e.adID.toLowerCase()));

  return {
    runId,
    config,

    isGuarded(kind) { return config.guardedKinds.has(String(kind).toLowerCase()); },

    precheckDay(dryRun) {
      if (dryRun) return { allowed: true, reason: "", priorToday: 0 };
      const priorToday = loadRuns().filter(
        r => r.tool === tool && !r.dryRun && r.dateKey === nowKey && r.submitted > 0,
      ).length;
      if (priorToday >= config.maxRunsPerDay) {
        return {
          allowed: false, priorToday,
          reason: `Daily limit reached — ${priorToday} write-run(s) already today for "${tool}" `
                + `(max ${config.maxRunsPerDay}/day). Shopify throttle guard — audit/dry-run only until tomorrow `
                + `(override with RETRIGGER_MAX_RUNS_PER_DAY).`,
        };
      }
      return { allowed: true, reason: "", priorToday };
    },

    isNew(adID) { return !everSub.has(adID.toLowerCase()); },

    cooldown(adID, action) {
      const key = adID.toLowerCase();
      let latest = 0;
      for (const e of ledger) {
        if (e.adID.toLowerCase() === key && e.action === action) {
          const t = Date.parse(e.ts);
          if (t > latest) latest = t;
        }
      }
      if (!latest) return { blocked: false, minsAgo: Infinity };
      const minsAgo = (Date.now() - latest) / 60000;
      return { blocked: minsAgo < config.cooldownHours * 60, minsAgo };
    },

    // Only guarded writes count against the cap. Onboarding-step and webhook writes are now
    // recorded too (they were invisible before 2026-08-21), and counting them here would
    // silently tighten a throttle budget that has been tuned against brandvoice/safety
    // traffic alone — so they are reported separately instead of changing the arithmetic.
    hourlyUsed() {
      const cutoff = Date.now() - 3600_000;
      return ledger.filter(e => isQuota(e) && Date.parse(e.ts) >= cutoff).length;
    },
    hourlyUnguarded() {
      const cutoff = Date.now() - 3600_000;
      return ledger.filter(e => !isQuota(e) && Date.parse(e.ts) >= cutoff).length;
    },
    hourlyRemaining() { return Math.max(0, config.hourlyCap - this.hourlyUsed()); },

    record(adID, action) {
      // The kind is the part before ":" — `onboarding:ProductIngestion` is an onboarding
      // write. Guarded-ness is derived, never passed in, so a caller cannot mislabel a
      // throttled write as free.
      const kind = String(action).split(":")[0].toLowerCase();
      ledger.push({ adID, action, ts: new Date().toISOString(), runId, tool, guarded: config.guardedKinds.has(kind) });
      everSub.add(adID.toLowerCase());
      writeJsonArr(LEDGER_FILE, ledger);
    },

    lastTriggered(adID, action) {
      const key = adID.toLowerCase();
      let last = 0, count = 0;
      for (const e of ledger) {
        if (e.adID.toLowerCase() !== key || e.action !== action) continue;
        count++;
        const t = Date.parse(e.ts);
        if (t > last) last = t;
      }
      if (!count) return { last: "", count: 0, hoursAgo: null };
      return { last: new Date(last).toISOString(), count, hoursAgo: Math.floor((Date.now() - last) / 3600_000) };
    },

    recordRun(entry) {
      const full: RunEntry = { runId, tool, ts: new Date().toISOString(), dateKey: nowKey, ...entry };
      const runs = loadRuns();
      runs.push(full);
      writeJsonArr(RUNS_FILE, runs);
      return full;
    },
  };
}
