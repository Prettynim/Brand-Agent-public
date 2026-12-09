/**
 * tools/modules/retrigger-policy.ts
 *
 * THE retrigger guardrail. One module answers both questions every write path asks:
 *
 *   1. "Is this merchant even in scope right now?"  → `statePriority()`
 *   2. "May I fire this step?"                      → `stepRetriggerDecision()`
 *
 * Defined ONCE and read by every surface (Merchant Fixer writes, the Missing Steps
 * (Action) sheet, the hub dashboard) — per the one-rule-two-surfaces rule, a verdict is
 * never re-implemented locally. Two copies of a retrigger rule is how the same step got
 * fired run after run.
 *
 * ── The rule (2026-09-03, per ops) ───────────────────────────────────────────────
 *
 * **A step is retriggerable only when it is MISSING and has NEVER been triggered.**
 * Everything else is a deny with a named reason:
 *
 *   - A FAILED step already ran. It has an error to read and an owner to bill, and firing
 *     it again re-runs the same broken thing. It is triage, not a retrigger candidate.
 *   - A step with ANY trigger on record — ledger or Discussion, at ANY age — is not fired
 *     again by this tool. The 6h step cooldown was a rate limit; this is stricter and
 *     deliberately so: "already tried once and still missing" is a human's call, not a
 *     loop's. The audit surfaces still LIST those rows — see `retryable`.
 *   - A step whose history could not be read is UNKNOWN, and UNKNOWN never becomes an
 *     invitation to write. `history_unknown` denies.
 *
 * ── Enrichment is its own rule ───────────────────────────────────────────────────
 *
 * Per ops (2026-09-03): "Please don't retrigger enrichment for a merchant whose enrichment
 * is already triggered/queued. Retriggering it will not make it happen faster. Enrichment
 * can have a backlog, that's fine. Unless they have stalled or is not processing."
 *
 * So an enrichment step that is Queued / In Progress is **left alone** — a backlog is the
 * expected shape of the system right now, not a fault. It becomes actionable only when it
 * has **stalled** (running longer than `ENRICHMENT_STALL_HOURS`, default 24) or is **not
 * processing at all** (Failed). An in-progress enrichment with no timestamp is UNKNOWN —
 * backlog cannot be told from stall, so nothing is written.
 *
 * The pre-existing carve-out stands: enrichment does not run until the merchant is Live,
 * so a MISSING enrichment below priority 1 is by design and is never work.
 *
 * ── Why this exists now ──────────────────────────────────────────────────────────
 *
 * Merchants previously judged Unsafe are safe under the new safety-prompt standard, so a
 * cohort of them onboarded at once. That influx is the single cause behind the SLA-overdue
 * (orange) and enrichment-backlog (grey) dashboard readings — both EXPECTED — and behind
 * the pressure to "just retrigger it", which is exactly what must not happen.
 */

// ── Priority bands ────────────────────────────────────────────────────────────
//
// The work order, per ops. Priority is a property of the merchant's lifecycle STATE, and
// it is what the default scope is cut from — not a hand-maintained list of states in each
// tool.

/** 1 · 2 · 3 · 4 · 5, or `null` for a state we do not recognise (UNKNOWN — never a band). */
export type StatePriority = 1 | 2 | 3 | 4 | 5 | null;

export interface StateBand {
  pri:       StatePriority;
  /** Stable key for a checkbox / query param — `p1` … `p5`, `unknown`. */
  key:       string;
  label:     string;
  /** Ticked by default. Only P1-P3 are: they are the states where a retrigger can help. */
  byDefault: boolean;
  /** In scope for the readiness work at all (P1-P4). P5 is reported, never worked. */
  inScope:   boolean;
  /** Why this band sits where it does — shown on the tick box, not buried in a comment. */
  note:      string;
  /** The portal statuses that land in this band, in the portal's own wording. */
  states:    string[];
}

const norm = (s: unknown): string => String(s ?? "").toLowerCase().replace(/[\s_\-]/g, "");

/**
 * The bands, worst-work-first. P4 and P5 are **shown with their data and never ticked** —
 * a state that is out of the default is still counted and named, never silently dropped.
 */
export const STATE_BANDS: StateBand[] = [
  {
    pri: 1, key: "p1", label: "P1 · Live (Shipped + Flighting)", byDefault: true, inScope: true,
    note: "Live merchants. Enrichment is expected here, an SLA is running, and a missing step is real work.",
    states: ["Shipped", "Flighting"],
  },
  {
    pri: 2, key: "p2", label: "P2 · Merchant Testing", byDefault: true, inScope: true,
    note: "In testing. Onboarding steps still gate them, but enrichment has not been triggered yet by design.",
    states: ["Merchant Testing"],
  },
  {
    pri: 3, key: "p3", label: "P3 · Processing", byDefault: true, inScope: true,
    note: "Still onboarding. A missing step is worth firing once; enrichment is not expected yet.",
    states: ["Processing"],
  },
  {
    pri: 4, key: "p4", label: "P4 · Blocked (Merchant / Safety)", byDefault: false, inScope: true,
    note: "Blocked on the merchant or on safety — the block is upstream of every step, so a retrigger cannot clear it. "
        + "Shown with its data; never in the default scope.",
    states: ["Blocked on Merchant", "Blocked on Safety"],
  },
  {
    pri: 5, key: "p5", label: "P5 · Out of scope", byDefault: false, inScope: false,
    note: "Not an onboarding population at all. Reported with its numbers so the counts reconcile, never worked.",
    states: ["Bug Fixing", "Pending", "Pending Analysis", "Merchant Uninstalled", "Store Unavailable", "Waitlisted"],
  },
];

/**
 * UNKNOWN state — a status the band table does not know.
 *
 * It is NOT quietly filed under "out of scope" (that would read as a decision nobody made)
 * and NOT under P1 (that would put it in the default write scope). It gets its own band,
 * out of the default, and says so in words.
 */
export const UNKNOWN_BAND: StateBand = {
  pri: null, key: "unknown", label: "Unknown state", byDefault: false, inScope: false,
  note: "The portal reported a state this tool has no priority for. It is listed with its own count so a new "
      + "lifecycle state surfaces here instead of being folded into a band it was never assigned to.",
  states: [],
};

/**
 * The states a STATUS-SLICED live pull must cover: P2 (Merchant Testing) and P3
 * (Processing) — the main-scope bands whose merchants are still being onboarded, and the
 * two the Processing datasets used to miss half of (2026-09-22, ops).
 *
 * Derived from STATE_BANDS rather than typed out again, so a renamed or added state cannot
 * leave the pull behind while every sheet keeps calling the population complete.
 */
export const WORK_STATUSES: readonly string[] =
  STATE_BANDS.filter(b => b.pri === 2 || b.pri === 3).flatMap(b => b.states);

const BAND_BY_STATE = new Map<string, StateBand>();
for (const b of STATE_BANDS) for (const s of b.states) BAND_BY_STATE.set(norm(s), b);
// Cosmos-only roster status; not an onboarding population either.
BAND_BY_STATE.set("clarityappinstalled", STATE_BANDS[4]);
// The portal writes "Uninstalled" as well as "Merchant Uninstalled".
BAND_BY_STATE.set("uninstalled", STATE_BANDS[4]);

/** The band for one portal Status. A blank status is UNKNOWN, never P1. */
export function statePriority(status: string): StateBand {
  return BAND_BY_STATE.get(norm(status)) ?? UNKNOWN_BAND;
}

/** "P1 · Live (Shipped + Flighting)" — the label alone, for a cell. */
export const priorityLabel = (status: string): string => statePriority(status).label;

/** "P1" / "P4" / "—" — the short cell a sheet sorts and filters on. */
export function priorityTag(status: string): string {
  const b = statePriority(status);
  return b.pri === null ? "—" : `P${b.pri}`;
}

/** The ticked-by-default bands: P1, P2, P3. */
export const DEFAULT_PRIORITIES: number[] = STATE_BANDS.filter(b => b.byDefault).map(b => b.pri as number);

/**
 * Normalise a caller's priority selection.
 *
 * `undefined` / an empty list ⇒ the default (P1-P3). An explicit list is honoured as given,
 * including P4/P5 — those bands are non-default, not forbidden; ops can opt into them
 * deliberately, which is a different thing from falling into them by accident.
 */
export function parsePriorities(raw: unknown): number[] {
  const list = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(",") : [];
  const valid = new Set(STATE_BANDS.map(b => b.pri as number));
  const out = [...new Set(list.map(v => Number(String(v).replace(/^p/i, "").trim())).filter(n => valid.has(n)))];
  return out.length ? out.sort() : [...DEFAULT_PRIORITIES];
}

/** Is this merchant's state inside the selected priority scope? */
export function inPriorityScope(status: string, priorities: number[]): boolean {
  const b = statePriority(status);
  return b.pri !== null && priorities.includes(b.pri);
}

/**
 * THE EXPORT'S MAIN SCOPE (2026-09-11, per ops): P1-P3 — Shipped · Flighting · Merchant
 * Testing · Processing. Every other state (Blocked on Merchant / Safety · Bug Fixing · Pending ·
 * Pending Analysis · Waitlisted · Uninstalled · Store Unavailable) and an UNKNOWN state has no
 * row on any export sheet; it is counted by state in the Summary instead.
 *
 * Deliberately NOT `DEFAULT_PRIORITIES`: that is the Merchant Fixer's default tick-box set,
 * which ops may widen to P4/P5 for a run. The export scope is not a selection.
 */
export const MAIN_SCOPE_PRIORITIES: readonly number[] = [1, 2, 3];

/** Is this state inside the export's main scope? A blank or unknown state is not. */
export const inMainScope = (status: string): boolean => inPriorityScope(status, [...MAIN_SCOPE_PRIORITIES]);

/** "P1 412 · P2 90 · P4 18 (not selected) · Unknown 2 (not selected)" — every band counted. */
export function priorityBreakdown(statuses: string[], priorities: number[]): string {
  const bands = [...STATE_BANDS, UNKNOWN_BAND];
  const parts: string[] = [];
  for (const b of bands) {
    const c = statuses.filter(s => statePriority(s).key === b.key).length;
    if (c === 0) continue;
    const on = b.pri !== null && priorities.includes(b.pri);
    parts.push(`${b.pri === null ? "Unknown" : `P${b.pri}`} ${c}${on ? "" : " (not selected)"}`);
  }
  return parts.join(" · ") || "no merchants";
}

// ── Enrichment: backlog vs stall ──────────────────────────────────────────────

/** How long an enrichment may sit Queued/In Progress before it reads as stalled. */
export function enrichmentStallHours(): number {
  const n = Number(process.env.ENRICHMENT_STALL_HOURS);
  return Number.isFinite(n) && n > 0 ? n : 24;
}

/** The portal's enrichment verdict, as `onboardingEnrichmentVerdict` reports it. */
export type EnrichmentVerdict = "Completed" | "Failed" | "InProgress" | "Missing";

export interface EnrichmentState {
  verdict: EnrichmentVerdict;
  /** The raw status word, for the reason line ("Started" / "Queued" / "" …). */
  status:  string;
  /** ISO of the last enrichment state change. "" = unknown, which is NOT "just started". */
  at:      string;
}

/** Enrichment-family step names — the portal uses several spellings. */
export const ENRICHMENT_STEP_RE = /enrich/i;

// ── The decision ──────────────────────────────────────────────────────────────

export type DecisionCode =
  // allow
  | "never_triggered"            // MISSING + no trigger on record from either source
  | "never_triggered_unverified" // …but only ONE source could speak. Allowed, flagged.
  | "enrichment_stalled"         // running longer than the stall threshold
  | "enrichment_not_processing"  // Failed — it is not in the queue at all
  // deny
  | "not_missing"
  | "already_triggered"
  | "not_retriggerable"
  | "history_unknown"
  | "out_of_priority"
  | "upstream_missing"           // G1 — Milvus index while ingestion is still MISSING
  | "not_in_state"               // G2 — Client Config cannot be retriggered while Waitlisted
  | "enrichment_by_design"
  | "enrichment_running"
  | "enrichment_age_unknown"
  | "enrichment_completed";

export interface RetriggerDecision {
  /** May an automated run write this step, right now? */
  allow:   boolean;
  code:    DecisionCode;
  /** The sentence that goes on the row and in the log. It always says WHY. */
  reason:  string;
  /** Allowed on a SINGLE source — the caller must render the caveat, never silence it. */
  unverified: boolean;
  /**
   * Denied, but a human could reasonably fire it: tried before and still missing.
   * The audit sheets list these; no automated path writes them.
   */
  retryable: boolean;
}

const deny = (code: DecisionCode, reason: string, retryable = false): RetriggerDecision =>
  ({ allow: false, code, reason, unverified: false, retryable });
const allow = (code: DecisionCode, reason: string, unverified = false): RetriggerDecision =>
  ({ allow: true, code, reason, unverified, retryable: false });

/** What is known about past triggers for one merchant × step. */
export interface TriggerRecord {
  /** ISO of the most recent trigger from ANY source; "" when there is none on record. */
  last:   string;
  count:  number;
  /** `hub ledger` · `discussion (manual)` · both · "" — which source saw it. */
  source: string;
  /**
   * Was the merchant's Discussion actually read?
   *
   * `false` means the ledger was the only source that could speak, and the ledger recorded
   * NOTHING for onboarding steps before 2026-08-21 — so a clean ledger is not proof the
   * step was never fired. The decision is still allowed (otherwise nothing could ever be
   * fired), but it comes back `unverified` and must be shown that way.
   */
  discussionRead: boolean;
  /**
   * Did reading the history FAIL (a fetch error, as opposed to an empty result)? Then
   * nothing is known and nothing is fired — see `history_unknown`.
   */
  unreadable?: boolean;
}

export interface StepDecisionInput {
  /** The step as a valid retrigger-API key. "" when the step is not retriggerable. */
  stepKey:  string;
  /** How the step presents on the Onboarding tab. Only `missing` is ever retriggered. */
  kind:     "missing" | "failed" | "no_status" | "skipped" | "na_timing";
  /** The merchant's portal Status — drives the priority gate and the enrichment carve-out. */
  state:    string;
  /** The selected priority scope. Defaults to P1-P3. */
  priorities?: number[];
  history:  TriggerRecord;
  /** Required only for an enrichment step; ignored otherwise. */
  enrichment?: EnrichmentState;
  /**
   * Every step key MISSING on this merchant (this one included). Feeds the ordering rule
   * (G1). Absent ⇒ the siblings were not passed, and no ordering hold is applied — the
   * pre-existing behaviour, never an invented one.
   */
  missingKeys?: string[];
  now?: number;
}

/**
 * G1 (2026-12-07) — a step that READS what an earlier step writes. Firing it first asks the
 * earlier step for its data: the Milvus index retrigger asks for ingestion, so it is held
 * until ingestion has run. Upstream first, always.
 */
export const STEP_PREREQS: Record<string, string[]> = {
  MilvusProductIndexCreation: ["ProductIngestion", "CollectionIngestion"],
};

/** G2 (2026-12-07) — steps the portal will not retrigger in a given state. */
export const STEP_STATE_BLOCKS: Record<string, { states: string[]; why: string }> = {
  AdvertiserClientConfig: {
    states: ["Waitlisted"],
    why: "Client Config cannot be retriggered while the merchant is Waitlisted — the portal does not run it in that state.",
  },
};

/** "3d 4h ago" / "42m ago" / "". Kept local so this module stays a pure, dependency-free rule. */
function ago(iso: string, now: number): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "";
  const mins = Math.max(0, Math.round((now - t) / 60000));
  if (mins < 60) return `${mins}m ago`;
  const h = Math.floor(mins / 60);
  if (h < 24) return `${h}h ${mins % 60}m ago`;
  return `${Math.floor(h / 24)}d ${h % 24}h ago`;
}

/**
 * THE gate. Every retrigger write and every "Trigger Now?" cell reads this.
 *
 * Order matters and is deliberate: scope first (a merchant nobody is working is not a
 * candidate whatever its steps say), then retriggerability, then the enrichment rule
 * (which SUPERSEDES the generic never-triggered rule — a queued enrichment must not be
 * fired even if nobody ever fired it), then history.
 */
export function stepRetriggerDecision(input: StepDecisionInput): RetriggerDecision {
  const now        = input.now ?? Date.now();
  const priorities = input.priorities?.length ? input.priorities : DEFAULT_PRIORITIES;
  const band       = statePriority(input.state);

  // 1 — Scope. Out of the selected priorities is not "clean", it is "not being worked".
  if (band.pri === null || !priorities.includes(band.pri)) {
    return deny("out_of_priority",
      band.pri === null
        ? `State "${input.state || "(blank)"}" has no priority band — not written by an automated run. ${UNKNOWN_BAND.note}`
        : `${band.label} is not in the selected scope (${priorities.map(p => "P" + p).join(", ")}) — listed with its data, never fired.`);
  }

  // 2 — Retriggerable at all. POSTing a made-up stepKey is a fix run that quietly does nothing.
  if (!input.stepKey) {
    return deny("not_retriggerable",
      "The portal's retrigger API does not accept this step name — investigate by hand rather than firing a key it will reject.");
  }

  // 3 — Enrichment has its own rule, and it OUTRANKS the never-triggered rule below: a
  //     queued enrichment is left alone even when nobody has ever fired it.
  if (ENRICHMENT_STEP_RE.test(input.stepKey)) {
    return enrichmentDecision(input, band, now);
  }

  // 4 — MISSING only. A failed step already ran and has an error to read.
  if (input.kind !== "missing") {
    return deny("not_missing",
      input.kind === "failed"
        ? "The step FAILED — it already ran. Read its error and bill the owner; re-firing re-runs the same broken thing."
        : `The step is "${input.kind.replace("_", " ")}", not MISSING. Only a step with no row at all is retriggered.`);
  }

  // 5 — The state can rule the step out (G2), and an upstream step that is still MISSING
  //     holds a downstream one (G1). Both are named holds, never silent drops.
  const sb = STEP_STATE_BLOCKS[input.stepKey];
  if (sb && sb.states.some(s => s.toLowerCase() === String(input.state ?? "").trim().toLowerCase())) {
    return deny("not_in_state", `${sb.why} Held until the merchant leaves ${input.state}.`);
  }
  const up = (STEP_PREREQS[input.stepKey] ?? []).filter(k => input.missingKeys?.includes(k));
  if (up.length) {
    return deny("upstream_missing",
      `${up.join(" and ")} ${up.length > 1 ? "are" : "is"} still MISSING — fire ${up.length > 1 ? "them" : "it"} first. `
    + `${input.stepKey} reads what ingestion writes, so firing it now just asks for ingestion again. Held, not dropped.`);
  }

  // 6 — History. Unreadable ⇒ nothing is known ⇒ nothing is written.
  return historyDecision(input.history, now);
}

function historyDecision(h: TriggerRecord, now: number): RetriggerDecision {
  if (h.unreadable) {
    return deny("history_unknown",
      'The retrigger history could not be read for this merchant, so "never triggered" cannot be established. '
    + "An unread history is UNKNOWN, and UNKNOWN is never an invitation to write.");
  }
  if (h.last) {
    return deny("already_triggered",
      `Already triggered ${h.count}× — last ${ago(h.last, now)}${h.source ? ` via ${h.source}` : ""}. `
    + "This guardrail fires a step ONCE; that it is still missing is a human's call, not a second automated write.",
      true);
  }
  return h.discussionRead
    ? allow("never_triggered",
        "Never triggered — the hub ledger and the merchant's Discussion are both clean. Safe to fire once.")
    : allow("never_triggered_unverified",
        "No trigger in the hub ledger — but this merchant's Discussion was NOT read, and the ledger recorded nothing for "
      + "onboarding steps before 2026-08-21, so a hand-fired trigger would not show. Single-source: confirm before escalating.",
        true);
}

/**
 * Enrichment, per ops: a backlog is fine and must not be poked. Fire only when it has
 * stalled, or when it is not processing at all.
 */
function enrichmentDecision(input: StepDecisionInput, band: StateBand, now: number): RetriggerDecision {
  const enr   = input.enrichment;
  const stall = enrichmentStallHours();

  // Enrichment does not run until the merchant is Live — the pre-existing carve-out.
  if (band.pri !== 1 && (!enr || enr.verdict === "Missing")) {
    return deny("enrichment_by_design",
      `Enrichment does not run until the merchant is Live — MISSING on ${band.label} is by design, not a backlog item. `
    + "Retriggering it does nothing until the merchant ships with a non-zero rollout %.");
  }

  if (!enr) {
    return deny("enrichment_age_unknown",
      "No enrichment state was read for this merchant, so backlog cannot be told from stall. Not written.");
  }

  if (enr.verdict === "Completed") {
    return deny("enrichment_completed", "Enrichment has already completed — there is nothing to retrigger.");
  }

  // Not processing at all. Something ran and broke: that is the one enrichment state a
  // retrigger can move, and it is never "expected", in any lifecycle state.
  if (enr.verdict === "Failed") {
    return allow("enrichment_not_processing",
      `Enrichment is FAILED (${enr.status || "no status"}) — it is not in the queue at all, so this is not the backlog. Safe to fire.`);
  }

  if (enr.verdict === "InProgress") {
    const t = Date.parse(enr.at);
    if (!Number.isFinite(t)) {
      return deny("enrichment_age_unknown",
        `Enrichment is ${enr.status || "in progress"} but carries NO timestamp — a queued job cannot be told from a stalled one. `
      + "Retriggering will not make it happen faster, so it is left alone until the age is known.");
    }
    const hours = (now - t) / 3600_000;
    if (hours < stall) {
      return deny("enrichment_running",
        `Enrichment is already triggered/queued (${enr.status || "in progress"}, ${ago(enr.at, now)}). `
      + "Retriggering will NOT make it happen faster — enrichment has a backlog and that is expected. "
      + `It becomes actionable only after ${stall}h without moving.`);
    }
    return allow("enrichment_stalled",
      `Enrichment has been ${enr.status || "in progress"} for ${Math.floor(hours)}h — past the ${stall}h stall threshold. `
    + "This is no longer backlog; it has stopped moving.");
  }

  // Missing on a LIVE merchant — enrichment was expected and never appeared. Fall through
  // to the ordinary never-triggered rule.
  return historyDecision(input.history, now);
}

/** One-line cell for a sheet: "Yes — never triggered" / "No — already triggered". */
export function decisionCell(d: RetriggerDecision): string {
  const head = d.allow ? (d.unverified ? "Yes (unverified)" : "Yes") : "No";
  return `${head} — ${d.code.replace(/_/g, " ")}`;
}
