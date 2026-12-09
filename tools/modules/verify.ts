/**
 * MODULE verify — DOUBLE VERIFICATION for every onboarding failure claim.
 *
 * ── The problem ────────────────────────────────────────────────────────────────
 * The Onboarding tab publishes a failure THREE different ways, and they routinely
 * disagree because the payload accumulates state across retry attempts:
 *
 *   1. "Step Failure Reasons"  — a per-step `errorMessage` map. It is STICKY: a step
 *                                that failed in June and succeeded in August still
 *                                carries June's error text.
 *   2. "Failed Steps (N)"      — `onboardingOverallStatus.failedSteps`, the portal's
 *                                own rollup list.
 *   3. The step table's Status — Success / Failed / Skipped per step.
 *
 * Live example (`brand25bf-com`, 2026-08-21) — Step Failure Reasons carries TWO
 * entries while Failed Steps reads (1):
 *
 *   collectionIngestion    ⚠ Value cannot be null. (Parameter 'source')
 *   productIndexCreation   ⚠ Index creation failed … no available index resources …
 *   Failed Steps (1): Enrichment Stage 2 status: Failed
 *
 *   Collection Ingestion            Failed    3.479
 *   Milvus Product Index Creation   Success   0.595   ← the index DID get created
 *
 * `collectionIngestion` is REAL — its own row reads Failed. `productIndexCreation` is a
 * FALSE ERROR: the portal's Product Index pill is green because
 * `milvusProductIndexCreation` succeeded, so that reason belongs to a superseded
 * attempt. Reading the reason map alone reports two blockers where there is one.
 *
 * ── The rule ───────────────────────────────────────────────────────────────────
 *   > A failure needs TWO agreeing sources. One source alone is a CLAIM, not a fact,
 *   > and it is labelled as such — never silently promoted and never silently dropped.
 *
 *   confirmed  — ≥2 sources agree (e.g. status Failed + a reason).
 *   stale      — a reason (or a superseded sibling) contradicted by the step's own
 *                CURRENT status. This is the "false error" the tool must stop reporting.
 *   disputed   — the portal's OWN rollup says Failed while the step says Success. Two
 *                portal-published surfaces contradicting each other: reported, and the
 *                count is left ALONE (see the note on rollup precedence below).
 *   unverified — only one source could speak (step absent from the tab, or Skipped, or
 *                a status with no error text). UNKNOWN — never "fine", never "failed".
 *
 * ⚠ A `stale` verdict NEVER removes a row from `failedSteps`. The 2026-08-17 fix made
 * the rollup authoritative precisely because reading step objects alone MISSED real
 * failures; flipping that here would re-open the bug. This module changes what is
 * *reported as the current blocker* (`stepToFix`, the tab dump, the Failure Rollup),
 * and hands every verdict to the export so the numbers stay auditable.
 *
 * ── Attempt integrity (the second axis) ────────────────────────────────────────
 * The same payload mixes attempts, which is WHY the reasons go stale. In the example
 * above the step timestamps fall in three clusters — Jun 24 (header Start Time),
 * Jul 16 (Enrichment Pipeline), Aug 20 (the main run) and Aug 21 (a lone Collection
 * Ingestion retry) — and the header "Overall Time Elapsed - Without Enrichment"
 * reads 8.56 mins against a step table summing 4.90. `attemptEvidence()` clusters the
 * timestamps, names the steps whose status is left over from an older attempt, and
 * reports the elapsed disagreement instead of presenting one number as the truth.
 */

// ── Tunables ──────────────────────────────────────────────────────────────────

/** Gap (hours) between step timestamps that starts a NEW attempt cluster. */
const GAP_HOURS = Number(process.env.MCP_ATTEMPT_GAP_HOURS ?? 6);

/**
 * Steps that satisfy the same milestone — if EITHER succeeds the milestone is green on
 * the portal, so a failure reason on the other one is superseded. This is the portal's
 * own Product Index rule (`productIndexCreation.success || milvus…​.success`), applied
 * to the collection pair too. Override: MCP_SUPERSEDE_PAIRS="a:b,c:d".
 */
const SUPERSEDE_PAIRS: Record<string, string> = (() => {
  const base: Record<string, string> = {
    productindexcreation:          "milvusproductindexcreation",
    milvusproductindexcreation:    "productindexcreation",
    collectionindexcreation:       "milvuscollectionindexcreation",
    milvuscollectionindexcreation: "collectionindexcreation",
  };
  const env = process.env.MCP_SUPERSEDE_PAIRS;
  if (!env) return base;
  const out: Record<string, string> = {};
  for (const pair of env.split(",")) {
    const [a, b] = pair.split(":").map(s => norm(s));
    if (a && b) { out[a] = b; out[b] = a; }
  }
  return Object.keys(out).length ? out : base;
})();

/** A rollup entry naming this milestone is cross-checked against the Readiness tab. */
const E2_ROLLUP_RE = /enrichment\s*stage\s*2/i;

// ── Helpers ───────────────────────────────────────────────────────────────────

export const norm = (s: unknown): string => String(s ?? "").toLowerCase().replace(/[\s_\-]/g, "");

const SUCCESS_RE = /^(success|succeeded|completed|complete|ok|done)$/i;
const FAIL_RE    = /fail|error/i;
const SKIP_RE    = /^(skipped|skip|notapplicable|na|notrequired)$/i;

const ms = (iso: string | undefined): number => {
  if (!iso) return NaN;
  const t = new Date(iso).getTime();
  return isNaN(t) ? NaN : t;
};

const hoursBetween = (a: number, b: number): number => Math.abs(a - b) / 3_600_000;

/** "2d 4h" / "35m" — a duration in the shape the rest of the hub prints. */
export function fmtAge(hours: number): string {
  if (!isFinite(hours)) return "";
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))}m`;
  const d = Math.floor(hours / 24), h = Math.round(hours % 24);
  return d > 0 ? `${d}d${h ? ` ${h}h` : ""}` : `${Math.round(hours)}h`;
}

// ── Types ─────────────────────────────────────────────────────────────────────

/** One merged onboarding step, as `analyzeSteps` already assembles it. */
export interface VerifyStep {
  name:      string;
  key:       string;    // payload key (normalized internally)
  status:    string;
  error:     string;    // the "Step Failure Reasons" text for this step ("" = none)
  success?:  boolean;
  startAt?:  string;
  endAt?:    string;
  elapsedSec?: number;
}

export type Corroboration = "confirmed" | "stale" | "disputed" | "unverified";

/** Which surface asserted the failure. */
export type ClaimSource = "rollup" | "reason" | "status" | "readiness";

export interface FailureClaim {
  step:      string;            // display name
  key:       string;            // normalized key
  sources:   ClaimSource[];     // every surface asserting this failure
  text:      string;            // the error text ("" when only a status asserts it)
  ownStatus: string;            // the step table's own Status ("" = step absent from the tab)
  verdict:   Corroboration;
  evidence:  string;            // plain-language WHY this verdict
  ranAt:     string;            // the step's own newest timestamp ("" = portal shows N/A)
  ageHours?: number;            // how long before the payload's newest timestamp it ran
}

export interface AttemptEvidence {
  earliestAt:   string;
  latestAt:     string;
  attempts:     number;                 // timestamp clusters separated by > GAP_HOURS
  /** Steps whose status is left over from an OLDER attempt than the newest one. */
  staleSteps:   { step: string; at: string; ageHours: number }[];
  headerStartAt:    string;
  headerStartStale: boolean;            // header Start Time predates the earliest step run
  elapsedAllSecs?:    number;           // non-enrichment elapsed summed over EVERY step
  elapsedLatestSecs?: number;           // …summed over the newest attempt only
  note: string;                         // "" when the payload describes a single attempt
}

export interface VerifyReport {
  claims:     FailureClaim[];
  confirmed:  number;
  stale:      number;
  disputed:   number;
  unverified: number;
  attempt:    AttemptEvidence;
  /** One line for the run log / an Excel cell. */
  verdict:    string;
}

export interface VerifyInput {
  steps:        VerifyStep[];
  /** `onboardingOverallStatus.failedSteps`, already split into name + full entry text. */
  rollupFailed: { name: string; text: string }[];
  /** Tab header "Onboarding Start Time". */
  headerStartAt?: string;
  /** Readiness-tab `enrichmentStage2Status` — the independent source for the E2 rollup entry. */
  readinessEnrichment?: string;
}

// ── Attempt clustering ────────────────────────────────────────────────────────

/**
 * Cluster every step timestamp in the payload and report which steps are left over
 * from an older run. A payload describing ONE attempt yields `attempts: 1` and an
 * empty `staleSteps` — the normal, quiet case.
 */
export function attemptEvidence(steps: VerifyStep[], headerStartAt = ""): AttemptEvidence {
  const stamps: number[] = [];
  const stepAt = new Map<string, number>();      // step name → its newest timestamp
  for (const s of steps) {
    const t = [ms(s.endAt), ms(s.startAt)].filter(n => !isNaN(n));
    for (const n of t) stamps.push(n);
    if (t.length) stepAt.set(s.name, Math.max(...t));
  }
  const iso = (n: number) => (isNaN(n) ? "" : new Date(n).toISOString());

  if (stamps.length === 0) {
    return {
      earliestAt: "", latestAt: "", attempts: 0, staleSteps: [],
      headerStartAt, headerStartStale: false,
      elapsedAllSecs: sumElapsed(steps), elapsedLatestSecs: undefined,
      note: "no step timestamps in the payload — attempt history UNKNOWN, not single-attempt",
    };
  }

  stamps.sort((a, b) => a - b);
  // A gap larger than GAP_HOURS starts a new cluster: onboarding runs in one burst, so
  // a multi-hour hole means the pipeline was re-entered rather than kept running.
  let attempts = 1;
  let newestClusterStart = stamps[0];
  for (let i = 1; i < stamps.length; i++) {
    if (hoursBetween(stamps[i], stamps[i - 1]) > GAP_HOURS) { attempts++; newestClusterStart = stamps[i]; }
  }
  const earliest = stamps[0], latest = stamps[stamps.length - 1];

  const staleSteps: AttemptEvidence["staleSteps"] = [];
  const inLatest = new Set<string>();
  for (const [name, at] of stepAt) {
    if (at >= newestClusterStart) { inLatest.add(name); continue; }
    staleSteps.push({ step: name, at: iso(at), ageHours: hoursBetween(latest, at) });
  }
  staleSteps.sort((a, b) => b.ageHours - a.ageHours);

  const headerStale = !!headerStartAt && !isNaN(ms(headerStartAt)) &&
    hoursBetween(earliest, ms(headerStartAt)) > GAP_HOURS && ms(headerStartAt) < earliest;

  const elapsedAll    = sumElapsed(steps);
  const elapsedLatest = sumElapsed(steps.filter(s => inLatest.has(s.name)));

  const notes: string[] = [];
  if (attempts > 1)
    notes.push(`${attempts} attempt windows in one payload (steps span ${fmtAge(hoursBetween(latest, earliest))})`);
  if (staleSteps.length)
    notes.push(`${staleSteps.length} step status(es) left over from an earlier attempt: ` +
      staleSteps.slice(0, 4).map(s => `${s.step} (${fmtAge(s.ageHours)} older)`).join(" · "));
  if (headerStale)
    notes.push(`header "Onboarding Start Time" is ${fmtAge(hoursBetween(earliest, ms(headerStartAt)))} before the earliest step — it dates attempt 1, not this run`);
  if (elapsedAll != null && elapsedLatest != null && Math.abs(elapsedAll - elapsedLatest) > 0.5)
    notes.push(`"Overall Time Elapsed" sums ALL attempts (${(elapsedAll / 60).toFixed(2)} mins); the newest attempt alone is ${(elapsedLatest / 60).toFixed(2)} mins`);

  return {
    earliestAt: iso(earliest), latestAt: iso(latest), attempts, staleSteps,
    headerStartAt, headerStartStale: headerStale,
    elapsedAllSecs: elapsedAll, elapsedLatestSecs: elapsedLatest,
    note: notes.join(" · "),
  };
}

/** Portal "Overall Time Elapsed - Without Enrichment" — enrichment steps excluded. */
function sumElapsed(steps: VerifyStep[]): number | undefined {
  const timed = steps.filter(s => !/enrich/i.test(s.name) && !/enrich/i.test(s.key) && s.elapsedSec != null);
  if (!timed.length) return undefined;
  return Math.round(timed.reduce((n, s) => n + (s.elapsedSec ?? 0), 0) * 1000) / 1000;
}

// ── The verifier ──────────────────────────────────────────────────────────────

/**
 * Cross-check every failure claim in an onboarding payload against the other surfaces.
 * One claim per step, carrying every source that asserts it.
 */
export function verifyFailures(input: VerifyInput): VerifyReport {
  const steps = input.steps ?? [];
  const byKey = new Map<string, VerifyStep>();
  for (const s of steps) {
    byKey.set(norm(s.key), s);
    byKey.set(norm(s.name), s);
  }
  const attempt = attemptEvidence(steps, input.headerStartAt ?? "");
  const latestMs = ms(attempt.latestAt);
  const staleByStep = new Map(attempt.staleSteps.map(s => [s.step, s]));

  const succeeded = (s: VerifyStep | undefined): boolean =>
    !!s && (s.success === true || SUCCESS_RE.test(s.status.trim()));

  const rollup = new Map<string, string>();
  for (const e of input.rollupFailed ?? []) {
    const k = norm(e.name);
    if (k) rollup.set(k, e.text);
  }

  const claims: FailureClaim[] = [];
  const claimed = new Set<string>();

  for (const s of steps) {
    const key = norm(s.key) || norm(s.name);
    const sources: ClaimSource[] = [];
    const rollupText = rollup.get(key) ?? rollup.get(norm(s.name));
    if (rollupText != null) sources.push("rollup");
    if (s.error && s.error.trim()) sources.push("reason");
    const ownFailed  = s.success === false || FAIL_RE.test(s.status);
    const ownSuccess = succeeded(s);
    const ownSkipped = SKIP_RE.test(s.status.trim());
    if (ownFailed) sources.push("status");
    if (sources.length === 0) continue;      // a clean step makes no claim

    claimed.add(key);
    claimed.add(norm(s.name));

    const at = [ms(s.endAt), ms(s.startAt)].filter(n => !isNaN(n));
    const ranAt = at.length ? new Date(Math.max(...at)).toISOString() : "";
    const ageHours = at.length && !isNaN(latestMs) ? hoursBetween(latestMs, Math.max(...at)) : undefined;
    const ran = ranAt ? ` (ran ${new Date(ranAt).toISOString().slice(0, 16).replace("T", " ")}Z)` : "";
    const olderThanRun = staleByStep.get(s.name);

    // The supersede rule outranks everything: if the sibling step that satisfies the same
    // milestone succeeded, the portal shows that milestone GREEN and this text is history.
    const sibling = byKey.get(SUPERSEDE_PAIRS[key] ?? "");
    let verdict: Corroboration;
    let evidence: string;

    if (sibling && succeeded(sibling) && !ownSuccess) {
      verdict = "stale";
      evidence = `FALSE ERROR — superseded: ${sibling.name} succeeded, so the portal reports this milestone green. The text is from an attempt that has since been satisfied.`;
    } else if (ownSuccess && sources.includes("rollup")) {
      // Two portal-published surfaces contradict each other. Not resolvable from the
      // payload — say so and leave the count alone.
      verdict = "disputed";
      evidence = `DISPUTED — the step table reads ${s.status || "Success"}${ran} but the portal's own "Failed Steps" rollup lists it. Both are portal-published; neither is checkable from this payload.`;
    } else if (ownSuccess) {
      verdict = "stale";
      evidence = `FALSE ERROR — the step's current status is ${s.status || "Success"}${ran}. A "Step Failure Reasons" entry is sticky and survives a later success, so this text belongs to a superseded attempt.`;
    } else if (ownSkipped) {
      verdict = "unverified";
      evidence = `UNVERIFIED — the step reads ${s.status}; a skipped step did not run, so the failure text predates the skip and nothing in this payload dates it.`;
    } else if (ownFailed && sources.length >= 2) {
      verdict = "confirmed";
      evidence = `CONFIRMED by ${sources.length} sources (${sources.join(" + ")}) — the step's own status reads ${s.status || "Failed"}${ran}.`;
    } else if (ownFailed) {
      verdict = "unverified";
      evidence = `UNVERIFIED — only the step's own status (${s.status || "Failed"}) asserts this: no failure reason text, and it is not in the portal's "Failed Steps" rollup.`;
    } else {
      // In progress / queued with a leftover reason.
      verdict = "unverified";
      evidence = `UNVERIFIED — the step is ${s.status || "in an unreported state"}${ran}, neither Success nor Failed, so the failure text cannot be dated against it.`;
    }

    if (olderThanRun && verdict !== "stale")
      evidence += ` ⚠ This step last ran ${fmtAge(olderThanRun.ageHours)} before the newest step in the payload — its status is from an earlier attempt.`;

    claims.push({
      step: s.name, key, sources, ownStatus: s.status,
      text: (s.error || rollupText || "").replace(/\s+/g, " ").trim(),
      verdict, evidence, ranAt, ageHours,
    });
  }

  // Rollup entries with NO step object in the tab at all. They cannot be corroborated
  // against a status — but a sibling success or the Readiness tab sometimes can.
  for (const [key, text] of rollup) {
    if (claimed.has(key)) continue;
    const name = text.split(/[(:]/)[0].trim() || text;
    const sibling = byKey.get(SUPERSEDE_PAIRS[key] ?? "");
    let verdict: Corroboration;
    let evidence: string;

    if (sibling && succeeded(sibling)) {
      verdict = "stale";
      evidence = `FALSE ERROR — superseded: ${sibling.name} succeeded, so the portal reports this milestone green.`;
    } else if (E2_ROLLUP_RE.test(text)) {
      // Enrichment Stage 2 has an independent home: the Readiness tab.
      const rd = (input.readinessEnrichment ?? "").trim();
      if (FAIL_RE.test(rd)) {
        verdict = "confirmed";
        evidence = `CONFIRMED by 2 sources (rollup + readiness) — the Readiness tab independently reports enrichmentStage2Status "${rd}".`;
      } else if (rd) {
        verdict = "disputed";
        evidence = `DISPUTED — the rollup reports Enrichment Stage 2 failed, but the Readiness tab reads "${rd}". The Readiness tab is the authority for enrichment buckets; this rollup entry is not.`;
      } else {
        verdict = "unverified";
        evidence = `UNVERIFIED — the rollup reports Enrichment Stage 2 failed and the Readiness tab returned no enrichmentStage2Status to check it against. UNKNOWN, not "fine".`;
      }
    } else {
      verdict = "unverified";
      evidence = `UNVERIFIED — the portal's "Failed Steps" rollup names a step that has no row in the Onboarding tab, so there is no second source and no timestamp to date it.`;
    }
    claims.push({
      step: name, key, sources: ["rollup"], text: text.replace(/\s+/g, " ").trim(),
      ownStatus: "", verdict, evidence, ranAt: "",
    });
  }

  const count = (v: Corroboration) => claims.filter(c => c.verdict === v).length;
  const confirmed = count("confirmed"), stale = count("stale"),
        disputed = count("disputed"), unverified = count("unverified");

  const parts: string[] = [];
  if (confirmed)  parts.push(`${confirmed} confirmed`);
  if (stale)      parts.push(`${stale} FALSE (stale/superseded)`);
  if (disputed)   parts.push(`${disputed} disputed`);
  if (unverified) parts.push(`${unverified} unverified`);
  const verdict = claims.length === 0
    ? "No failure claims"
    : parts.join(" · ") + (attempt.note ? ` — ${attempt.note}` : "");

  return { claims, confirmed, stale, disputed, unverified, attempt, verdict };
}

// ── Read-out helpers used by the export / GUI ─────────────────────────────────

/** True when this step's failure text is a known FALSE error — do not report it as current. */
export function isFalseError(report: VerifyReport | undefined, stepName: string): boolean {
  const k = norm(stepName);
  return !!report?.claims.some(c => c.verdict === "stale" && (c.key === k || norm(c.step) === k));
}

/** The claim for one step, if the verifier made one. */
export function claimFor(report: VerifyReport | undefined, stepName: string): FailureClaim | undefined {
  const k = norm(stepName);
  return report?.claims.find(c => c.key === k || norm(c.step) === k);
}

/** `"collectionIngestion (Failed + reason)"`-style list for an Excel cell. "" when none. */
export function claimList(report: VerifyReport | undefined, verdict: Corroboration): string {
  return (report?.claims ?? [])
    .filter(c => c.verdict === verdict)
    .map(c => `${c.step}${c.text ? ` — ${c.text.slice(0, 160)}` : ""}`)
    .join("\n");
}

/** Multi-line audit cell: every claim with its verdict and the evidence behind it. */
export function verificationCell(report: VerifyReport | undefined): string {
  if (!report) return "";
  if (report.claims.length === 0) return "No failure claims — nothing to verify";
  const lines = report.claims.map(c =>
    `${c.verdict.toUpperCase()} · ${c.step} [${c.sources.join("+")}] status=${c.ownStatus || "(absent)"}` +
    (c.text ? `\n    claim: ${c.text.slice(0, 200)}` : "") +
    `\n    ${c.evidence}`);
  if (report.attempt.note) lines.push(`ATTEMPTS · ${report.attempt.note}`);
  return lines.join("\n");
}
