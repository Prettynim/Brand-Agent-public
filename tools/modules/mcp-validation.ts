/**
 * tools/modules/mcp-validation.ts  (ns = "mcp")
 *
 * MCP Validation — parses an exported Excel report, categorises export-derived
 * issues, then enriches the in-scope adIDs with a LIVE Product Index check, and
 * produces one combined workbook named MMDDYYYY_MCP.xlsx.
 *
 * Two-phase flow:
 *   Phase 1 (POST /mcp/upload)    — parse + categorise (fast, no browser):
 *     Out-of-scope rows removed (checks top-level Status AND the status nested in
 *     the CosmosMetadata JSON blob, case-insensitive):
 *       "Blocked on Merchant" | "Blocked on Safety" | "Merchant Uninstalled"
 *       | "Store unavailable" | "Waitlisted" | "ClarityAppInstalled" (Cosmos-only)
 *     Issues flagged per adID (from export columns):
 *       EnrichmentStage2Status — Failed (status Failed/Error) or Missing (anything
 *         that is not "Completed", INCLUDING queued / in-progress / "Started" — the
 *         portal Readiness tab has no in-progress state, so none are excluded)
 *       IsBrandVoiceEnabled    — empty
 *       IsClientConfigEnabled  — empty
 *   Phase 2 (POST /mcp/index-run) — live Product Index check (CDP 9222):
 *     For each in-scope adID, calls /api/brands/onboarding-summary and inspects
 *     productIndexCreation (see product-index.ts). productIndexCreation is NOT
 *     in the export — it can only be captured live.
 *
 * Output sheets (GET /mcp/export):
 *   Index                        — all in-scope rows
 *   Readiness                    — per-merchant readiness signals
 *   EnrichmentStage2 Issues      — Failed + Missing (incl. queued / in-progress)
 *   BrandVoice Missing           — IsBrandVoiceEnabled empty   (excl. Waitlisted)
 *   ClientConfig Missing         — IsClientConfigEnabled empty (excl. Waitlisted)
 *   Product_Index_Failures_List  — adID | Status | Error_Details   (Phase 2; only if run)
 *   Product Index Unknown        — portal-indeterminate adIDs       (Phase 2; only if run)
 *   Webhook Issues               — Shopify webhooks missing/unknown (Phase 2; only if run)
 *   Onboarding Steps             — the portal's Onboarding tab, one row per merchant×step
 *                                  (Failed → Skipped → Success)     (Phase 2; only if run)
 *   Missing Steps                — steps ABSENT from the payload (no row on the tab)
 *   Client Blocked (Re-OAuth)    — ProductIngestion credential failures only the merchant
 *                                  can fix — the named out-of-scope exception bucket
 *   Safety Cleared Not Progressed — safety block ruled FALSE_POSITIVE_CONFIRMED, yet the
 *                                  merchant is STILL not Merchant Testing / Shipped. Scanned
 *                                  over ALL rows: "Blocked on Safety" is an out-of-scope
 *                                  status, so an in-scope scan would always be empty. Always
 *                                  written, with a scan note saying what an empty sheet means.
 *   BA Upgrade Ready             — Shipped + all readiness green    (Phase 2; only if run)
 *   Test Failed                  — EVERY failed test, ALL states incl. Bug Fixing +
 *                                  Blocked on Merchant               (Phase 2; only if run)
 *   RDY <state>                  — one sheet per state (all merchants): test outcome
 *                                  (discussion) bucketed; test-not-run falls back to
 *                                  EnrichmentStage2                                   (Phase 2)
 *   Summary / Visual Summary     — counts incl. Product Index, BA Upgrade Ready, per-state readiness
 *
 * REMOVED (2026-08-18): "Product Ingestion Issues" — every row it produced is reproducible
 * on "Onboarding Steps" by filtering Step Name = Product Ingestion + Step Status = Failed,
 * and that sheet carries strictly more (elapsed · Start · End · the tab header block).
 *
 * Routes:
 *   POST /mcp/upload        — parse + categorise, return JSON stats
 *   POST /mcp/index-run     — run live Product Index enrichment over in-scope adIDs
 *   POST /mcp/cancel        — cancel in-progress index run
 *   GET  /mcp/export        — download combined MMDDYYYY_MCP.xlsx
 *   GET  /mcp/check-cdp     — { ready: bool }
 *   POST /mcp/launch-chrome — open Chrome with --remote-debugging-port=9222
 */

import * as http from "http";
import * as XLSX from "xlsx";
import { BroadcastFn, jsonRes, writeXlsx } from "./shared";
import { inMainScope, MAIN_SCOPE_PRIORITIES, WORK_STATUSES } from "./retrigger-policy";
import {
  enrichProductIndex, fetchMcpBrands, cdpReady, launchChrome, summarize, isClientBlocked, clientBlockedReason,
  merchantIngestBlocker, merchantIngestLabel, isMerchantBlocked, merchantBlockedReason, catalogErrors, jsonReviewRows, ingestionErrorRows, type IngestionErrorRow,
  type LiveBrandRow,
  isNotTestable, notTestableReason, storefrontSuspectKind,
  onboardingEnrichmentVerdict, onboardingEnrichmentStatus,
  enrichmentAtFor, enrichmentVsTest,
  discardedTriggers, isNoOpSkipReason, enrichmentSkipLabel, enrichSkipCheck, enrichmentTabLabel, enrichmentFailureReasonCell, type EnrichSkipCheckVerdict, enrichStageFailures, enrichStaleFailures,
  notOkSteps, stepHealth, stepIssueLabel,
  fleetWideMissingSteps, missingStepsExcludingEnrichment, enrichmentOnlyCheck,
  enrichmentDurationSec, enrichmentTimingLabel,
  onboardingTabView, onboardingOverallLabel, fmtPortalTs, stepTabLine, stepToFix, primaryFailedStep, classifyBlocker,
  isFullyOnboarded, onboardingRollupLabel, staleOnboardingErrors, onboardingProgress,
  verificationVerdict, falseErrorSteps, verifiedFailedSteps, attemptNote,
  stepGaps, stepGapSummary, EXPECTED_STEPS, stepMatches, isSkippedStatus,
  REQUIRED_STEPS, PiRow, StepIssue, TimelineEntry, StepGap,
  FALSE_POSITIVE_RE, SAFETY_CLEARANCE_RE,
  platformLabel, isShopifyAdId,
  countBrandFilters, type FetchTuning,
  rolloutPercent, rolloutLabel, partOf, safetyRunState,
  safetyOverrideOf, portalSafetyLabel, safetyShown, realUnsafeKind, type SafetyOverride, type RealUnsafeKind,
  rolloutOwner, ROLLOUT_OWNER_SHOPIFY, type BlockRevert, type RolloutEvent,
  uiMismatches, UI_MISMATCH_LABEL, UI_MISMATCH_ORDER, type UiMismatchCheck,
  enrichmentStallOf, type EnrichmentStall, requestWebhookSkip,
} from "./product-index";
import { fmtAge } from "./verify";
import { retriggerHistory, agoLabel, stepCandidates, guardConfig } from "./retrigger-guard";
import {
  stepRetriggerDecision, statePriority, priorityTag, decisionCell,
  DEFAULT_PRIORITIES, STATE_BANDS, UNKNOWN_BAND, enrichmentStallHours,
  type EnrichmentState,
} from "./retrigger-policy";
import { snapshotCaseLog, buildDailyReportCsv, dailyStats, isoNow } from "./case-log";
import { recordJournal, readJournal, journalView } from "./run-journal";
import { buildIssueSnap, writeIssueSnap, previousIssueSnap, diffIssueSnaps, fleetWideRollupMissing, ISSUE_CATS, OUTCOME_ORDER, type IssueDiff } from "./issue-tracker";
import { loadLedger, type LedgerEntry } from "./retrigger-guard";
import { bugFixAction, BUG_FIX_ORDER, type BugFixInput, type BugFixVerdict } from "./bug-fixing";
import { dailyTriage, worstBlocker, type DailyTriage } from "./daily-triage";
import { probeStorefronts, type StorefrontProbe } from "./accessibility";
import { partsFor } from "./split-run";

/** Today as YYYY-MM-DD, local — the key the snapshot files are named by. */
const todayKey = (): string => isoNow().slice(0, 10);

// ── Failure aggregation — TWO different units, and every tally says which ─────
//
// A merchant whose store cannot be read fails Product Ingestion AND Collection
// Ingestion, so it contributes TWO failures and ONE merchant. `byOwner` used to keep
// only the failure counter while the table beside it showed merchants, so the hub read
// "Merchant (client) 742" as 742 merchants when it was 742 failed STEPS across roughly
// 400 of them — 394 Product Ingestion + 359 Collection Ingestion, largely the same
// stores twice (2026-09-25, ops: "is it correct numbers?").
//
// Every aggregate now carries an adID Set as well as its counter — the same shape
// `catalogErrors` already uses for the Error Catalog's "Merchants" / "Occurrences"
// pair, so the two surfaces agree on units. The Sets also make `byStep`/`byError`
// ROBUST rather than merely correct: both previously relied on a step name never
// repeating inside one merchant's `failedSteps`.
//
// Extracted from the `/mcp/failures` route so the units can be pinned by a test; the
// route is now assembly only.

export interface OwnerFailureRow {
  owner: string; merchants: number; failures: number;
  actionable: boolean; action: string; steps: string[];
}

export function failureSummary(rows: PiRow[]) {
  interface Agg { n: number; ads: Set<string>; errs: Map<string, number> }
  const byStep  = new Map<string, Agg>();
  const byError = new Map<string, { n: number; step: string; ads: Set<string> }>();
  const byOwner = new Map<string, { n: number; ads: Set<string>; actionable: boolean; action: string; steps: Set<string> }>();
  let merchantsWithFailures = 0, totalFailures = 0, skippedSteps = 0, merchantsWithSkips = 0;

  for (const r of rows) {
    const failed = r.failedSteps ?? [];
    if ((r.skippedSteps?.length ?? 0) > 0) { merchantsWithSkips++; skippedSteps += r.skippedSteps!.length; }
    if (failed.length === 0) continue;
    merchantsWithFailures++;
    totalFailures += failed.length;
    for (const s of failed) {
      const msg = (s.errorMessage ?? "").replace(/\s+/g, " ").trim() || s.status || "(no error text)";
      const st  = byStep.get(s.stepName) ?? { n: 0, ads: new Set<string>(), errs: new Map<string, number>() };
      st.n++; st.ads.add(r.adID);
      st.errs.set(msg, (st.errs.get(msg) ?? 0) + 1);
      byStep.set(s.stepName, st);

      const ek = `${s.stepName} :: ${msg}`;
      const er = byError.get(ek) ?? { n: 0, step: s.stepName, ads: new Set<string>() };
      er.n++; er.ads.add(r.adID);
      byError.set(ek, er);

      const cls = classifyBlocker(s.stepName, msg);
      const ow  = byOwner.get(cls.owner)
        ?? { n: 0, ads: new Set<string>(), actionable: cls.actionable, action: cls.action, steps: new Set<string>() };
      ow.n++; ow.ads.add(r.adID); ow.steps.add(s.stepName);
      byOwner.set(cls.owner, ow);
    }
  }

  const steps = [...byStep.entries()].map(([step, e]) => {
    const top = [...e.errs.entries()].sort((a, b) => b[1] - a[1])[0];
    const cls = classifyBlocker(step, top?.[0] ?? "");
    return {
      step, merchants: e.ads.size, failures: e.n, distinctErrors: e.errs.size,
      topError: top?.[0] ?? "", topErrorCount: top?.[1] ?? 0,
      owner: cls.owner, action: cls.action, actionable: cls.actionable,
      sampleAdIds: [...e.ads].slice(0, 10),
    };
  }).sort((a, b) => b.merchants - a.merchants);

  const errors = [...byError.entries()].map(([k, e]) => ({
    step: e.step, error: k.slice(e.step.length + 4),
    merchants: e.ads.size, failures: e.n, sampleAdIds: [...e.ads].slice(0, 10),
    owner: classifyBlocker(e.step, k).owner,
  })).sort((a, b) => b.merchants - a.merchants).slice(0, 50);

  // `merchants` and `failures` are BOTH reported and are deliberately different numbers.
  // Sorted by merchants — "how many stores is this owner holding up" is the question the
  // panel is asked, and failures is the one that double-counts.
  const owners: OwnerFailureRow[] = [...byOwner.entries()].map(([owner, e]) => ({
    owner, merchants: e.ads.size, failures: e.n,
    actionable: e.actionable, action: e.action, steps: [...e.steps],
  })).sort((a, b) => b.merchants - a.merchants || b.failures - a.failures);

  const ownerMerchantSum = owners.reduce((n, o) => n + o.merchants, 0);
  return {
    merchantsWithFailures, totalFailures, merchantsWithSkips, skippedSteps,
    steps, errors, owners,
    // The owners' `merchants` column does NOT sum to `merchantsWithFailures`: a merchant
    // with two failures owned by two different owners is counted under each. Reported so
    // the overlap is a stated number rather than something a reader discovers by adding
    // the column up and finding it does not reconcile.
    ownerMerchantSum,
    ownerOverlap: ownerMerchantSum - merchantsWithFailures,
  };
}

/**
 * THE triage, constructed ONE way. Both the export's Visual Summary and `GET /mcp/today`
 * call this — neither assembles the inputs itself, because a tab and a workbook that
 * disagree about what arrived today is exactly the drift the one-rule-two-surfaces rule
 * exists to stop. The inputs are all existing shared functions: the state map off the
 * in-scope rows, `fleetWideMissingSteps` per run, and the guardrail's own `missingStepRows`.
 */
function buildTriage(result: ParsedResult, pi: PiRow[] | null): DailyTriage {
  const { inScope, adIdKey, statusKey } = result;
  const stateByAd = new Map<string, string>();
  for (const r of inScope) {
    const ad = cellVal(r, adIdKey);
    if (ad && !stateByAd.has(ad)) stateByAd.set(ad, cellVal(r, statusKey));
  }
  // A step MISSING for (almost) the whole fleet is a stale expectation, not a blocker on
  // every merchant — derived per run, never hardcoded.
  const fleetWide = new Set(
    fleetWideMissingSteps((pi ?? []).map(r => stepGaps(r, platformOf(r.adID), agentKindOf(r.adID))))
      .map(f => f.step));
  // An own-baseline population (LiveDataset.baseline "own") diffs against ITS OWN folder.
  return withSnapshotNs(result.snapshotNs, () => dailyTriage({
    merchants: [...stateByAd].map(([adID, state]) =>
      ({ adID, state, platform: platformOf(adID), agentKind: agentKindOf(adID) })),
    piByAd: new Map((pi ?? []).map(r => [r.adID, r])),
    fleetWide,
    msRows: missingStepRows(result, pi, retriggerHistory(), guardConfig().stepCooldownHours, msPrioritiesOf(result)),
    today: todayKey(),
    // Only the MCP daily pull writes the blocker snapshot, so only it may diff against
    // one. A state-sliced non-MCP run reported 20 merchants as NEW purely because they had
    // never been in the MCP population (2026-09-29, ops).
    baselineAvailable: result.baselineEligible,
    baselineUnavailableNote: result.datasetLabel
      ? `"${result.datasetLabel}" keeps no day-over-day baseline — only the MCP daily pull writes one. `
      + "NEW and RESOLVED are UNKNOWN for this population, NOT zero; every blocked merchant is "
      + "listed as carried with an UNKNOWN age. Run it again tomorrow and compare the sheets by hand."
      : undefined,
    ...(result.rosterMerge ? triageScope(result.rosterMerge) : {}),
  }));
}

/**
 * A split run diffs only ITS population against the MCP baseline: today's non-MCP rows have
 * no baseline (carried, UNKNOWN age), and a baseline entry counts as resolved here only if
 * it was in a covered state yesterday AND is not now in a state another run covers.
 */
export function triageScope(m: { states: string[]; mcpList: Roster; yesterdayStates?: Roster }): {
  baselineCovers: (adID: string) => boolean; baselineScope: (adID: string) => boolean;
} {
  const cov = new Set(m.states.map(s => s.toLowerCase()));
  const inCov = (s: string | undefined) => s !== undefined && cov.has(s.toLowerCase());
  return {
    baselineCovers: ad => ad in m.mcpList,
    // Yesterday's state unreadable ⇒ the entry cannot be attributed to this run — skipped,
    // never claimed as resolved.
    baselineScope: ad => inCov(m.yesterdayStates?.[ad]) && (!(ad in m.mcpList) || inCov(m.mcpList[ad])),
  };
}
import { snapshotIndexRoster, snapshotMergedRoster, readEodStates, findIssueBaseline, computeDailyDiff, computeOvernightDiff, computeStateCompare, dailyTrend, withSnapshotNs, unsafeDelta, INGESTION_BLOCKED_STATUS, CLIENT_BLOCKED_STATUS, PLATFORM_EXCLUDED_STATUS, type Roster } from "./index-snapshot";

// ── Constants ─────────────────────────────────────────────────────────────────

/** EnrichmentStage2Status values that count as a hard Failed. */
const ENRICHMENT_FAILED_RE = /fail|error/i;

/**
 * EnrichmentStage2 raw statuses that mean the step is actively RUNNING (queued /
 * started / in-progress) — NOT genuinely missing. The portal collapses these into
 * "Missing" (it has no in-progress state); we split them back out so a brand that
 * is still enriching is not reported as Missing. NotStarted is intentionally
 * excluded (that is genuinely not begun → Missing).
 */
const ENRICHMENT_IN_PROGRESS_RE = /^(queued|started|inprogress|running|processing)$/;

/** True when an EnrichmentStage2 raw status means it is actively running. */
function isEnrichmentInProgress(val: string): boolean {
  return ENRICHMENT_IN_PROGRESS_RE.test(norm(val));
}

// ── Types ─────────────────────────────────────────────────────────────────────

type RawRow = Record<string, string>;

export interface ParsedResult {
  headers:             string[];
  allRows:             RawRow[];
  /**
   * WordPress (2026-10-26) and Wix (2026-11-03) merchants dropped by a live dataset with `excludePlatforms` —
   * list fields only, NOT in `allRows`. Read by the Summary count and the roster (as
   * PlatformExcluded) and nothing else. Always [] for an upload.
   */
  platformExcluded:    RawRow[];
  inScope:            RawRow[];
  outOfScope:          RawRow[];
  safetyExcluded:      RawRow[];   // removed because SafetyCheckStatus !== "Safe" (incl. empty) AND no ATS override
  /**
   * Kept IN scope although SafetyCheckStatus is not "Safe", because the portal shows
   * "Safety Check: Cleared (ATS override)" — `CosmosMetadata.safetyOverride` (2026-10-23).
   * The portal's own verdict outranks the export's raw column (Domain Rule 4).
   */
  safetyOverrideKept:  RawRow[];
  /**
   * Main-scope rows whose CosmosMetadata `isEligible` is not "Eligible" (2026-09-11) — Not
   * Eligible · In Progress · Unknown · Other. Off every work sheet; listed on "Not Eligible
   * (Out of Scope)" and counted per bucket in the Summary. See `exportScopeOf`.
   */
  notEligible:         RawRow[];
  enrichmentFailed:    RawRow[];   // EnrichmentStage2Status = Failed/Error
  enrichmentMissing:   RawRow[];   // EnrichmentStage2Status genuinely absent (null / NotStarted)
  enrichmentInProgress: RawRow[];  // EnrichmentStage2Status queued / started / in-progress
  brandVoiceMissing:   RawRow[];
  clientConfigMissing: RawRow[];
  inScopeAdIds:        string[];
  /**
   * **MCP adIDs only** — every MCP row the export carved out by state (`outOfScope`),
   * eligibility (`notEligible`) or safety (`safetyExcluded`), minus anything that is also
   * in scope on another row.
   *
   * Used by ONE thing: the opt-in out-of-scope probe behind the "Merchant-Side Ingestion"
   * sheet. A merchant-side blocker (suspended host · CDN/WAF · dead REST route · store
   * gone) is the merchant's to fix in ANY state, and a carve-out was never a statement
   * that their storefront is fine — it is a statement about OUR worklist. Nothing else
   * reads this list, so no count moves.
   *
   * Non-MCP rows are NOT in here. When the extract has no Experience column, membership is
   * UNVERIFIABLE and every row passes `isMcpExperienceRow` — the sheet says so rather than
   * presenting the result as a confirmed MCP population.
   */
  outOfScopeAdIds:     string[];
  // ALWAYS EMPTY since 2026-09-11. Blocked on Merchant used to be re-attached to the "Test
  // Failed" sheet and queried by the index run for it; out of the main scope now means no row
  // on any sheet. The fields stay so every consumer degrades to "none" instead of breaking.
  blockedOnMerchant:      RawRow[];
  blockedOnMerchantAdIds: string[];
  adIdKey:    string;
  statusKey:  string;
  expKey:     string;    // "" = no Experience column ⇒ MCP membership is UNVERIFIABLE
  cosmosKey:  string;
  safetyKey:  string;
  e2Key:      string;
  bvKey:      string;
  ccKey:      string;
  date:      string;
  filename:  string;
  /**
   * WHAT WAS PULLED, in words. "" = unstated (an uploaded workbook), which the sheets
   * print as UNKNOWN rather than assuming the full MCP fleet. See LiveDataset.population.
   */
  population:   string;
  datasetLabel: string;
  /**
   * Whether TODAY may be diffed against yesterday's snapshot for THIS population.
   * Defaults TRUE so an uploaded MCP export keeps diffing exactly as it always has; only
   * a live dataset that declares `baseline: "none"` turns it off. See TriageInput.
   */
  baselineEligible: boolean;
  /**
   * Which snapshot folder this population's day-over-day baseline lives in: "" = the MCP
   * root (the MCP daily pull, an uploaded export), else the dataset key of a population that
   * keeps its OWN baseline (LiveDataset.baseline === "own"). See `withSnapshotNs`.
   */
  snapshotNs: string;
  /**
   * Set by a lighter split run that MERGES into the MCP daily roster (2026-10-14) — the
   * states it read, the COMPLETE list-only MCP membership (adID → Status) and yesterday's
   * states. TODAY reads it to diff only this run's population against the MCP baseline.
   * Absent = the full MCP pull (or a run that keeps no baseline).
   */
  rosterMerge?: { states: string[]; mcpList: Roster; yesterdayStates?: Roster };
  /**
   * A retrigger-only run (LiveDataset.retriggerOnly): `states` were the whole scope and the
   * guardrail is asked about `priorities` (their bands). Absent = the normal export.
   */
  retriggerOnly?: { states: string[]; priorities: number[]; workbook?: RetriggerWorkbook };
  sheetName:   string;    // which sheet was parsed
  sheetNames:  string[];  // all sheets in the workbook
  reupload:    boolean;   // looks like a prior MCP export (Index sheet already in-scope only)
  /**
   * This run vs the PREVIOUS run of the same dataset (issue-tracker.ts, 2026-11-11). Set at
   * the end of a complete live index run. Absent ⇒ `issueDiffNote` says why (first run ·
   * split parts pending · uploaded workbook) — never an empty "nothing resolved".
   */
  issueDiff?: IssueDiff;
  issueDiffNote?: string;
}

// ── Module state (last upload + last index run) ─────────────────────────────────

// ── Live datasets ───────────────────────────────────────────────────────────────
//
// WHAT a run pulls. One entry per selectable population; the hub's dropdown is rendered
// from this table (`GET /mcp/datasets`) so a dataset cannot exist on the server and be
// missing from the UI, or vice versa.

export interface LiveDataset {
  experience?: string; filter?: string; excludeMcp?: boolean;
  requireStatus?: string;
  /** One filtered pull per status, merged. `baseFilter` is ANDed onto each. */
  statuses?: readonly string[]; baseFilter?: string;
  label: string; slug: string; persist: boolean;
  /**
   * WHAT WAS PULLED, in words, for the workbook and the run log.
   *
   * Domain Rule 2d: "a sheet reading empty is a claim about the POPULATION as much as
   * the classifier". A state-sliced run is deliberately narrower than the export's main
   * scope, so it must say so where the numbers are read — otherwise "no non-MCP merchant
   * has a blocker" is readable off a workbook that only ever looked at Processing.
   */
  population: string;
  /** Which dropdown group it belongs to. */
  group: "MCP" | "MCP · by state" | "MCP + non-MCP" | "non-MCP · one state" | "non-MCP · combined";
  /**
   * Whether this population has a day-over-day baseline to diff TODAY against.
   *
   * Only the MCP daily pull writes `RosterSnap.issues`, so only it can read one. Kept
   * separate from `persist` on purpose: they happen to coincide today, and conflating
   * "does not write the case log" with "has no baseline" is how the next dataset would
   * inherit the wrong one silently.
   */
  /**
   * "own" (2026-10-23, ops: "compare with last day, as MCP does, for Processing + Merchant
   * Testing and Waitlisted"): the population writes and reads its OWN snapshot folder
   * (`index-snapshots/<key>/`) — never the MCP one, never the case log.
   */
  baseline: "mcp-daily" | "own" | "none";
  /**
   * WordPress (2026-10-26, ops: "I do not need WordPress merchants") and Wix (2026-11-03, same
   * rule) merchants are OUT — `excludedPlatformOf()` — no
   * readiness / index / Discussion read, on no sheet. Kept in the roster as PlatformExcluded
   * so they never read "Upgraded to BA", and counted in the Summary.
   */
  excludePlatforms?: boolean;
  /** Throughput only. Absent ⇒ the module defaults, i.e. exactly today's MCP behaviour. */
  tuning?: FetchTuning;
  /**
   * A lighter split run that feeds the MCP daily roster, case log and TODAY for the MCP
   * merchants in `states` only (2026-10-14, ops). Every other MCP merchant is carried from
   * the last snapshot; membership ("Upgraded to BA") comes from a list-only MCP pull, and a
   * short list writes NOTHING. Never split — a slice would read as a mass drop-off.
   */
  rosterMerge?: { states: string[] };
  /**
   * Shown in the dropdown (2026-10-20, ops: the daily three — MCP Only · All Processing /
   * Merchant Testing · All Waitlisted). Every other dataset is OFF the dropdown but still
   * defined and reachable by key on POST /mcp/live.
   */
  daily?: boolean;
  /**
   * RETRIGGER-ONLY run (2026-10-15, ops: "Waitlisted only, MCP + non-MCP — export just the
   * missing steps I need to retrigger"). The pulled `statuses` ARE the scope — they replace
   * the P1–P3 main-scope whitelist and the eligibility / safety gates, exactly as the Merchant
   * Fixer's segment write path has none — and the guardrail is asked about THEIR bands. The
   * export is the lean `buildRetriggerOnlyExcel` workbook, never the full ops workbook.
   */
  retriggerOnly?: boolean;
  /** A retrigger-only run with its own worklist on top (2026-11-12: "bugfix" = Bug Fixing · MCP;
   *  2026-11-18: "pending" = Pending Analysis · MCP). */
  workbook?: RetriggerWorkbook;
}

/** The extra worklist a retrigger-only workbook carries on top of the shared sheets. */
export type RetriggerWorkbook = "bugfix" | "pending";

/**
 * Throughput profile for the LARGE non-MCP populations, measured against the live portal
 * on 2026-09-29. MCP does not carry it and is byte-for-byte unchanged.
 *
 * The four serial phases a big pull used to spend its time in: list paging (now pooled,
 * 500/page), readiness, the per-merchant summary+discussion loop, and the webhook batches
 * (which had no pool at all and were ~7 min of the ~26 min a 10k run took).
 */
// concurrency 10 → 20 (2026-10-12): measured 114 ms/merchant at 10, 68 at 20, 70 at 30 —
// 20 is the knee; past it only p99 latency grows. At 10 a 15k pull spent ~28 min in the
// per-merchant phase alone, which is what read as "stuck".
const BULK_TUNING: FetchTuning = {
  // Webhooks: one adID per request since 2026-11-30 (a 100-id batch always overran the
  // gateway's 60s). 32 in flight measured fastest (3.3 merchants/s) — same as the default.
  pageSize: 500, concurrency: 20, listConcurrency: 4, webhookConcurrency: 32,
};

// ── Part runs — one big population in N short runs ──────────────────────────────
//
// A 15k non-MCP pull is ~20-30 min of server time at the portal's measured ceiling
// (~15-20 merchants/s), and nothing could be exported until the very end. A part run pulls
// one FIXED hash slice (`partOf`) and MERGES it with the parts already loaded, so the
// workbook grows part by part and is exportable after each. What was NOT loaded is printed
// in the population line on Summary + Visual Summary — a missing part is UNKNOWN, never
// "nobody there" (Domain Rule 2d).

export const MAX_PARTS = 20;

interface PartRun {
  dataset: string;
  parts:   number;
  /** part → its merchants' rows, as the list + readiness pull produced them. */
  raw:     Map<number, RawRow[]>;
  /** part → "done" | "incomplete — <why>" | "running". */
  state:   Map<number, string>;
  /** part → ISO time it was pulled; parts are pulled at DIFFERENT times and say so. */
  at:      Map<number, string>;
  /** Every PiRow across loaded parts. */
  pi:      PiRow[];
  /** filter → the raw brand list, paged once per split run (expires after LIST_CACHE_MIN). */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  lists:   Map<string, { items?: any[]; at?: string }>;
}
/** A split run re-uses its brand list this long; past it, the next part re-pages it. */
const LIST_CACHE_MIN = 120;
let partRun: PartRun | null = null;

/** What the hub shows next to the Split control. `null` dataset = no split run loaded. */
export function partStatus(): { dataset: string | null; parts: number; done: number[]; incomplete: { part: number; why: string }[]; running: number[]; notLoaded: number[] } {
  if (!partRun) return { dataset: null, parts: 1, done: [], incomplete: [], running: [], notLoaded: [] };
  const all = Array.from({ length: partRun.parts }, (_, i) => i + 1);
  const st = partRun.state;
  return {
    dataset: partRun.dataset, parts: partRun.parts,
    done:       all.filter(k => st.get(k) === "done"),
    incomplete: all.filter(k => (st.get(k) ?? "").startsWith("incomplete")).map(k => ({ part: k, why: st.get(k)! })),
    running:    all.filter(k => st.get(k) === "running"),
    notLoaded:  all.filter(k => !st.has(k)),
  };
}

/** The population line for a part-run workbook — names what is loaded AND what is not. */
export function partPopulation(base: string, parts: number, state: Map<number, string>, at: Map<number, string>): string {
  const all = Array.from({ length: parts }, (_, i) => i + 1);
  const done = all.filter(k => state.get(k) === "done");
  const bad  = all.filter(k => state.has(k) && state.get(k) !== "done");
  const none = all.filter(k => !state.has(k));
  const when = (k: number) => `${k} @ ${(at.get(k) ?? "").slice(11, 16) || "?"}`;
  const head = none.length === 0 && bad.length === 0
    ? `ALL ${parts} parts loaded — the full population, pulled in ${parts} runs (${all.map(when).join(", ")} UTC).`
    : `PARTIAL — ${done.length} of ${parts} parts loaded (${done.map(when).join(", ") || "none"} UTC)`
      + (bad.length ? ` · INCOMPLETE: ${bad.map(k => `${k} (${state.get(k)})`).join(", ")}` : "")
      + (none.length ? ` · NOT loaded: ${none.join(", ")}` : "")
      + `. A part is a fixed hash slice of adIDs (~1/${parts} of the population; a merchant is always in the same part). `
      + `Every count and every empty sheet covers ONLY the loaded parts.`;
  return `${base} — ${head}`;
}

/** The non-MCP states offered individually, worst-work-first (P1 → P3). */
const SLICE_STATES: ReadonlyArray<{ state: string; band: string }> =
  STATE_BANDS.filter(b => b.pri !== null && (b.pri as number) <= 3)
    .flatMap(b => b.states.map(state => ({ state, band: b.label })));

const slug = (s: string) => s.replace(/[^A-Za-z0-9]+/g, "");

/** States picked BY NAME out of STATE_BANDS — a renamed state drops out (and a test fails)
 *  instead of a typed string pulling a status the portal no longer has. */
const pickStates = (...want: string[]): string[] =>
  want.filter(s => SLICE_STATES.some(x => x.state === s));
const MCP_MT_LIVE = pickStates("Merchant Testing", "Shipped", "Flighting");
const PROCESSING_ONLY = pickStates("Processing");
/** P5, so picked off the whole band table — still by name, so a rename drops it (and a test fails). */
const WAITLISTED_ONLY = STATE_BANDS.flatMap(b => b.states).filter(s => s === "Waitlisted");
const BUG_FIXING_ONLY = STATE_BANDS.flatMap(b => b.states).filter(s => s === "Bug Fixing");
/** "Pending" is NOT a portal status — `status=Pending` answers 200 with the whole fleet
 *  (measured 2026-11-18: 4,375 MCP rows, every state). The state is "Pending Analysis". */
const PENDING_ANALYSIS_ONLY = STATE_BANDS.flatMap(b => b.states).filter(s => s === "Pending Analysis");

export const LIVE_DATASETS: Record<string, LiveDataset> = {
  // ⚠ UNTOUCHED. This is the daily pull that works and the only one that persists the
  // roster and the case log. It carries no tuning on purpose.
  mcp: {
    experience: "MCP", label: "MCP Only", slug: "MCP", persist: true,
    group: "MCP", daily: true,
    baseline: "mcp-daily", excludePlatforms: true,
    population: "Experience = MCP — every state. The full MCP fleet.",
  },

  // ── Lighter runs (2026-10-14, ops) ────────────────────────────────────────────
  // The full MCP pull is heavy; these three split the worked population into shorter runs:
  //   1. MCP · Merchant Testing + Shipped + Flighting (Flighting = same condition as Shipped)   2. Processing · MCP + non-MCP
  //   3. Merchant Testing · non-MCP  (= the existing `nonmcp_merchanttesting` slice)
  // 1 and 2 MERGE their MCP merchants into the daily roster / case log / TODAY (`rosterMerge`)
  // — only the states they read; every other MCP merchant is carried from the last snapshot.
  // The non-MCP halves (2's non-MCP rows, all of 3) keep no baseline. The full `mcp` pull
  // still works and is still the only one that may START the roster.
  mcp_mt_live: {
    experience: "MCP", statuses: MCP_MT_LIVE, baseFilter: "experience=MCP",
    label: "Merchant Testing + Shipped + Flighting · MCP",
    slug: "MT+Live-MCP", persist: false,
    group: "MCP · by state",
    baseline: "mcp-daily",
    rosterMerge: { states: MCP_MT_LIVE },
    population: `Status ∈ {${MCP_MT_LIVE.join(", ")}} AND Experience = MCP. `
      + `Covers neither Processing nor P4/P5 — an empty sheet here means "no MCP `
      + `Merchant Testing / Shipped / Flighting merchant matched", never "nobody matched".`,
    tuning: BULK_TUNING,
  },
  processing_mcp_nonmcp: {
    statuses: PROCESSING_ONLY,
    label: "Processing · MCP + non-MCP",
    slug: "Processing-MCP+nonMCP", persist: false,
    group: "MCP + non-MCP",
    baseline: "mcp-daily",
    rosterMerge: { states: PROCESSING_ONLY },
    population: `Status = ${PROCESSING_ONLY.join(", ")} (P3), BOTH experiences, every batch. `
      + `ONE state: this run says NOTHING about Merchant Testing, Shipped or Flighting.`,
    tuning: BULK_TUNING,
  },
  // Retrigger-only (2026-10-15, ops). Waitlisted is P5 — off the main scope, so the normal
  // workbook would carve every row out. This run makes Waitlisted its whole scope, skips the
  // eligibility / safety gates (the fixer's write path has neither) and exports only the
  // missing-step retrigger list. No baseline, no roster, no case log.
  waitlisted_retrigger: {
    statuses: WAITLISTED_ONLY,
    label: "All Waitlisted",
    slug: "Waitlisted-Retrigger", persist: false,
    group: "MCP + non-MCP", daily: true,
    baseline: "own", excludePlatforms: true,
    retriggerOnly: true,
    population: `Status = ${WAITLISTED_ONLY.join(", ")} (P5), BOTH experiences, every batch, ANY eligibility / `
      + `safety verdict. RETRIGGER-ONLY: the export lists MISSING steps and the guardrail's verdict on each `
      + `(asked about P5) — nothing else. ONE state: says NOTHING about any other.`,
    tuning: BULK_TUNING,
  },

  // Bug Fixing · MCP (2026-11-12, ops: "these usually test failed and other issues might
  // have — I may need to retrigger or validate the test run"). P5, so off the main scope;
  // shaped like Waitlisted (the state IS the scope, own baseline) plus the Bug Fixing
  // Worklist — one action per merchant (bug-fixing.ts). MCP only.
  bugfixing_mcp: {
    experience: "MCP", statuses: BUG_FIXING_ONLY, baseFilter: "experience=MCP",
    label: "MCP Bug Fixing",
    slug: "BugFixing-MCP", persist: false,
    group: "MCP", daily: true,
    baseline: "own", excludePlatforms: true,
    retriggerOnly: true, workbook: "bugfix",
    population: `Status = ${BUG_FIXING_ONLY.join(", ")} (P5) AND Experience = MCP, ANY eligibility / safety verdict. `
      + `ONE state: says NOTHING about any other — an empty sheet means "no MCP Bug Fixing merchant matched".`,
    tuning: BULK_TUNING,
  },

  // All Pending Analysis (2026-11-18, ops: "run for Pending — what onboarding error we have,
  // what step needs retriggering, and check the Cosmos status … all pending, not just MCP").
  // BOTH experiences, every batch. Shaped like Waitlisted / Bug Fixing: the state IS the scope,
  // own baseline, plus the Pending Worklist — one row per merchant with the portal state beside
  // Cosmos `status`, the onboarding errors and the guardrail's verdict on every missing step.
  pending_all: {
    statuses: PENDING_ANALYSIS_ONLY,
    label: "All Pending Analysis",
    slug: "PendingAnalysis-All", persist: false,
    group: "MCP + non-MCP", daily: true,
    baseline: "own", excludePlatforms: true,
    retriggerOnly: true, workbook: "pending",
    population: `Status = ${PENDING_ANALYSIS_ONLY.join(", ")} (P5), BOTH experiences, every batch, ANY eligibility / safety verdict. `
      + `ONE state: says NOTHING about any other — an empty sheet means "no Pending Analysis merchant matched".`,
    tuning: BULK_TUNING,
  },

  // ── non-MCP, ONE STATE per run ────────────────────────────────────────────────
  // Why single-state runs exist (2026-09-29, ops): the combined non-MCP dataset below is
  // ~11.4k merchants and the whole non-MCP fleet is ~66k, against ~3.4k for MCP. A slice
  // is what makes the non-MCP missing-step worklist finishable at all.
  //
  // This is a DELIBERATE narrowing of the Domain Rule 2d population, not an oversight of
  // it: the rule exists because a Processing-only pull silently answered questions about
  // Merchant Testing. The answer here is not to refuse the slice but to NAME it —
  // `population` rides into the workbook's Summary, the Visual Summary and the run log,
  // so a sheet reading empty says which state it looked at.
  ...Object.fromEntries(SLICE_STATES.map(({ state, band }) => [
    `nonmcp_${slug(state).toLowerCase()}`,
    {
      statuses: [state], excludeMcp: true,
      label: `${state} · non-MCP`,
      slug: `${slug(state)}-nonMCP`,
      persist: false,
      group: "non-MCP · one state",
      baseline: "none",
      population: `Status = ${state} (${band}) AND Experience ≠ MCP — every batch. `
        + `ONE state: this run says NOTHING about any other state, and an empty sheet here `
        + `means "no ${state} non-MCP merchant matched", never "nobody matched".`,
      tuning: BULK_TUNING,
    } as LiveDataset,
  ])),

  // ── non-MCP / all-experience, COMBINED ────────────────────────────────────────
  processing_nonmcp: {
    statuses: WORK_STATUSES, baseFilter: `batch=${encodeURIComponent("Self Serve")}`,
    excludeMcp: true,
    label: "Processing + Merchant Testing · Self Serve · non-MCP",
    slug: "Processing+MT-SelfServe-nonMCP", persist: false,
    group: "non-MCP · combined",
    baseline: "none",
    population: `Status ∈ {${WORK_STATUSES.join(", ")}} (P2+P3) AND batch = Self Serve AND `
      + `Experience ≠ MCP. Covers neither Shipped nor Flighting — for those, run the P1 slices.`,
    tuning: BULK_TUNING,
  },
  // Both experiences, every batch — one run instead of the MCP/BA pair.
  processing_all: {
    statuses: WORK_STATUSES,
    label: "All Processing / Merchant Testing",
    slug: "Processing+MT-BA+MCP", persist: false,
    group: "non-MCP · combined", daily: true,
    baseline: "own", excludePlatforms: true,
    population: `Status ∈ {${WORK_STATUSES.join(", ")}} (P2+P3), BOTH experiences, every batch. `
      + `Covers neither Shipped nor Flighting.`,
    tuning: BULK_TUNING,
  },
};

/** The list-API query string a dataset pulls, one per status. Shared by the run and the
 *  pre-flight count, so the number shown can never be for a different filter than the
 *  one that will actually be walked. */
export function datasetFilters(d: LiveDataset): string[] {
  const pulls: ReadonlyArray<string | null> = d.statuses ?? [null];
  return pulls.map(st => st
    ? [`status=${encodeURIComponent(st)}`, d.baseFilter].filter(Boolean).join("&")
    : (d.filter ?? `experience=${encodeURIComponent(d.experience ?? "MCP")}`));
}

let lastParsed:   ParsedResult | null = null;
// The export build in flight, keyed by the dataset objects it was built from (see GET /mcp/export).
let exportInFlight: { key: readonly unknown[]; p: Promise<Buffer> } | null = null;
// The last "parsed" / "index_done" events, kept so a page opened AFTER the run (a refresh,
// a hub restart's reconnect, a second browser) can replay them via GET /mcp/last. The
// numbers used to arrive ONLY as live events, so every tile read "–" until the next run
// although the hub was holding the whole result (2026-10-07).
let lastParsedEvent: Record<string, unknown> | null = null;
let lastIndexEvent:  Record<string, unknown> | null = null;
let piResults:    PiRow[] | null = null;
// PiRows for Blocked-on-Merchant adIDs. Kept OUT of `piResults` on purpose: every stat,
// bucket, denominator, roster and case-log entry reads `piResults`, and those merchants
// are out of scope for all of it. Only the "Test Failed" sheet reads this.
let piBlockedResults: PiRow[] | null = null;
/**
 * Out-of-scope MCP merchants probed by the opt-in ingestion sweep. Read by the
 * "Merchant-Side Ingestion" sheet ONLY — never by a count, a denominator or another sheet.
 * `null` = the probe did not run (UNKNOWN); `[]` = it ran and found nobody.
 */
let piOutOfScopeResults: PiRow[] | null = null;
/**
 * Browser verdicts for the storefront-suspect merchants, keyed by adID.
 *
 * `null` = the probe DID NOT RUN (opt-in, off by default) — UNKNOWN, and every surface
 * says so rather than reporting nobody as down. An empty Map = it ran and no merchant
 * carried a storefront-existence blocker. Collapsing those two would turn "we did not
 * look" into "we looked and everything is fine".
 */
let storefrontProbes: Map<string, StorefrontProbe> | null = null;
let piRunning     = false;
let piCancelFlag  = false;
let liveRunning   = false;   // realtime /mcp/live load (brand list + readiness) in progress
// Heartbeat — when the last `mcp` event left the server, so the tab can tell a slow run
// from a frozen one (or from a page that merely missed `index_done`). 0 = none yet.
let runStartedAt  = 0;
let lastEventAt   = 0;
let lastEventType = "";

// ── Helpers ───────────────────────────────────────────────────────────────────

function norm(s: string): string {
  return String(s ?? "").toLowerCase().replace(/[\s_\-]/g, "");
}

function readBodyBuffer(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data",  (c: Buffer) => chunks.push(c));
    req.on("end",   () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function findKey(headers: string[], candidates: string[]): string {
  const normCandidates = candidates.map(norm);
  for (const h of headers) {
    if (normCandidates.includes(norm(h))) return h;
  }
  return "";
}

function cellVal(row: RawRow, key: string): string {
  return String(row[key] ?? "").trim();
}

function isEmpty(val: string): boolean {
  const v = val.toLowerCase();
  return v === "" || v === "null" || v === "undefined" || v === "n/a";
}

/**
 * Pull the `status` field out of a CosmosMetadata cell. The cell is a JSON blob
 * like {"status":"ClarityAppInstalled", ...}; some out-of-scope states (e.g.
 * ClarityAppInstalled) only live here, not in the top-level Status column.
 * Tries JSON.parse first, falls back to a regex for malformed / partial JSON.
 */
function extractCosmosStatus(cell: string): string {
  if (!cell) return "";
  try {
    const obj = JSON.parse(cell);
    if (obj && typeof obj === "object" && (obj as { status?: unknown }).status != null) {
      return String((obj as { status?: unknown }).status);
    }
  } catch { /* not clean JSON — fall through to regex */ }
  const m = cell.match(/"status"\s*:\s*"([^"]*)"/i);
  return m ? m[1] : "";
}

/**
 * CosmosMetadata `isEligible`, verbatim — "" when the key is absent or the cell is unreadable.
 * On the 2026-09-11 MCP pull it was a STRING on all 1,478 rows ("Eligible" 1,471 · "InProgress"
 * 6 · "NotEligible" 1), not the boolean `status-check.ts` assumes.
 */
export function extractCosmosEligibility(cell: string): string {
  if (!cell) return "";
  try {
    const obj = JSON.parse(cell);
    if (obj && typeof obj === "object") {
      const v = (obj as { isEligible?: unknown }).isEligible;
      return v === undefined || v === null ? "" : String(v);
    }
  } catch { /* not clean JSON — fall through to regex */ }
  const m = cell.match(/"isEligible"\s*:\s*"?([^",}\s]*)"?/i);
  return m ? m[1] : "";
}

// ── Clarity project link (SemantIQ Overview → CosmosMetadata.clarityProjectId) ──
//
// The Overview tab shows a merchant's Clarity project, and some merchants have none
// (2026-09-22, ops). It is the same field `team-map.ts` resolves per adID
// (`CosmosMetadata.clarityProjectId`) and reports as "No Clarity Project" — read here off
// the roster payload the export already holds, so the whole fleet is checked without one
// extra request and without scraping Clarity.
//
// ⚠ A missing project moves NO count and carves nobody out: it says nothing about whether
// the storefront works or whether we can act on the merchant. It is a reporting gap — the
// Clarity side of a merchant (sessions, team emails, the project link on Overview) is what
// is unreachable without it.

export type ClarityProjectState = "Linked" | "MISSING" | "UNKNOWN";

export interface ClarityProjectVerdict {
  state:     ClarityProjectState;
  projectId: string;   // verbatim, "" unless state is "Linked"
  reason:    string;   // why this verdict — never blank
}

/**
 * CosmosMetadata `clarityProjectId`, verbatim — "" when the key is absent, null or blank.
 * Same JSON-then-regex strategy as the other Cosmos readers.
 */
export function extractCosmosClarityProject(cell: string): string {
  if (!cell) return "";
  try {
    const obj = JSON.parse(cell);
    if (obj && typeof obj === "object") {
      const v = (obj as { clarityProjectId?: unknown }).clarityProjectId;
      const id = v === undefined || v === null ? "" : String(v).trim();
      // "undefined" / "null" / "n/a" reach us as TEXT on some rows — a placeholder is not
      // an id, and treating one as a linked project hides the gap this check exists to find.
      return isEmpty(id) ? "" : id;
    }
  } catch { /* not clean JSON — fall through to regex */ }
  const m = cell.match(/"clarityProjectId"\s*:\s*"?([^",}\s]*)"?/i);
  const v = m ? m[1].trim() : "";
  return isEmpty(v) ? "" : v;
}

/**
 * Is a Clarity project linked to this merchant?
 *
 * ⚠ MISSING and UNKNOWN are different answers and are never merged (Domain Rule 0). The key
 * is only "absent" when the blob could actually be READ: a row with no CosmosMetadata
 * column, an empty cell, or a blob that neither parses nor matches proves nothing about the
 * merchant, and reporting it as missing would send somebody to create a project that may
 * already exist.
 */
export function clarityProject(cosmosCell: string, hasCosmosColumn: boolean): ClarityProjectVerdict {
  if (!hasCosmosColumn) {
    return { state: "UNKNOWN", projectId: "", reason: "the extract carries no CosmosMetadata column — the Clarity link could not be read at all" };
  }
  const cell = (cosmosCell || "").trim();
  if (!cell) {
    return { state: "UNKNOWN", projectId: "", reason: "this row's CosmosMetadata cell is empty — nothing was read, which is not the same as no project" };
  }
  const pid = extractCosmosClarityProject(cell);
  if (pid) return { state: "Linked", projectId: pid, reason: "" };
  let readable = false;
  try { const o = JSON.parse(cell); readable = typeof o === "object" && o !== null; } catch { readable = false; }
  return readable
    ? { state: "MISSING", projectId: "", reason: "CosmosMetadata was read and carries no clarityProjectId — the merchant has no Clarity project on the SemantIQ Overview" }
    : { state: "UNKNOWN", projectId: "", reason: "CosmosMetadata could not be parsed and names no clarityProjectId — UNREADABLE, not proof the project is absent" };
}

export type EligibilityBucket = "Eligible" | "Not Eligible" | "In Progress" | "Unknown" | "Other";

/**
 * THE eligibility rule (2026-09-11, per ops): only `"isEligible": "Eligible"` is in scope.
 * Everything else is bucketed and never guessed — an absent key is UNKNOWN (never Eligible),
 * and a value nobody has named is OTHER, shown verbatim rather than folded into Not Eligible.
 */
export function eligibilityBucket(raw: string): EligibilityBucket {
  const n = norm(raw);
  if (n === "eligible")                          return "Eligible";
  if (n === "noteligible" || n === "ineligible") return "Not Eligible";
  if (n === "inprogress")                        return "In Progress";
  if (n === "")                                  return "Unknown";
  return "Other";
}

/**
 * The export scope of one raw row — ONE predicate, read by `categorize` and by Safety Cleared
 * Not Progressed, so the two can never disagree about who is in.
 *
 *   "state"       — not Shipped · Flighting · Merchant Testing · Processing, or a KNOWN
 *                   non-main state nested in CosmosMetadata (checked first: no row anywhere)
 *   "eligibility" — a main-scope state whose CosmosMetadata isEligible is not "Eligible"
 *   "in"          — tracked
 *
 * A Cosmos status the band table does not know (the live payload says "Onboarded") is never
 * allowed to exclude — it would empty the export.
 */
/**
 * MCP membership — the one definition, shared by the BA-upgrade report and the
 * out-of-scope ingestion probe so the two can never disagree about who is MCP.
 *
 * `expKey === ""` means the extract carries no Experience column: membership is
 * **UNVERIFIABLE**, every row passes, and the caller MUST say so (`mcpVerified: !!expKey`)
 * rather than presenting the result as a confirmed MCP population.
 */
export const isMcpExperienceRow = (row: RawRow, expKey: string): boolean =>
  !expKey || cellVal(row, expKey).toUpperCase() === "MCP";

export function exportScopeOf(row: RawRow, statusKey: string, cosmosKey: string): "in" | "state" | "eligibility" {
  const cosmos       = cosmosKey ? cellVal(row, cosmosKey) : "";
  const cosmosStatus = extractCosmosStatus(cosmos);
  const cosmosPri    = cosmosStatus ? statePriority(cosmosStatus).pri : null;
  if (!inMainScope(cellVal(row, statusKey)) || (cosmosPri !== null && !MAIN_SCOPE_PRIORITIES.includes(cosmosPri))) return "state";
  if (eligibilityBucket(extractCosmosEligibility(cosmos)) !== "Eligible") return "eligibility";
  return "in";
}

/**
 * Pull the merchant `createdAt` ISO timestamp out of a CosmosMetadata cell — the
 * brand's onboarding/creation time, used to tell NEW merchants apart from
 * long-standing ones. Same JSON-then-regex strategy as extractCosmosStatus.
 */
function extractCosmosCreatedAt(cell: string): string {
  if (!cell) return "";
  try {
    const obj = JSON.parse(cell);
    if (obj && typeof obj === "object" && (obj as { createdAt?: unknown }).createdAt != null) {
      return String((obj as { createdAt?: unknown }).createdAt);
    }
  } catch { /* not clean JSON — fall through to regex */ }
  const m = cell.match(/"createdAt"\s*:\s*"([^"]*)"/i);
  return m ? m[1] : "";
}

/** ISO timestamp → "YYYY-MM-DD" (date-only, for clean Excel filter/sort); "" if unparseable. */
function ymd(iso: string): string {
  const m = String(iso ?? "").match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : "";
}

// ── Core parser ───────────────────────────────────────────────────────────────

function readWorkbook(buf: Buffer): XLSX.WorkBook {
  try {
    return XLSX.read(buf, { type: "buffer" });
  } catch {
    return XLSX.read(buf.toString("utf-8"), { type: "string" });
  }
}

function parseAndCategorize(buf: Buffer): ParsedResult {
  const wb = readWorkbook(buf);
  // Prefer an "Index" sheet if the upload is already an MCP output; else sheet 1.
  const sheetName = wb.SheetNames.find(n => n.toLowerCase() === "index") ?? wb.SheetNames[0];
  // A prior MCP export carries a "Summary" sheet — its Index sheet is in-scope only,
  // so Removed / Not Safe will legitimately be 0 when such a file is re-uploaded.
  const reupload  = wb.SheetNames.some(n => n.toLowerCase() === "summary")
                 && wb.SheetNames.some(n => n.toLowerCase() === "index");
  const ws  = wb.Sheets[sheetName];
  const raw = XLSX.utils.sheet_to_json<RawRow>(ws, { defval: "" });

  if (raw.length === 0) throw new Error("Uploaded file has no data rows.");
  return categorize(raw, { sheetName, sheetNames: wb.SheetNames, reupload });
}

/** "WordPress 3 · Wix 1" — the excluded-platform rows counted by the platform they carry. */
export function excludedBreakdown(rows: RawRow[]): string {
  const by = rows.reduce((m, r) => m.set(r.PlatformExcluded || "?", (m.get(r.PlatformExcluded || "?") ?? 0) + 1), new Map<string, number>());
  return [...by].map(([p, n]) => `${p} ${n}`).join(" · ");
}

/**
 * Run the in-scope filter + readiness categorisation over a row set. Shared by the
 * uploaded-export path (parseAndCategorize) and the realtime API path (/mcp/live),
 * so both feed identical ParsedResult into summarize / buildOutputExcel.
 */
export function categorize(
  raw: RawRow[],
  meta: {
    sheetName: string; sheetNames: string[]; reupload: boolean; datasetSlug?: string;
    /** What was pulled, in words — see LiveDataset.population. */
    population?: string; datasetLabel?: string;
    /** Default true — see ParsedResult.baselineEligible. */
    baselineEligible?: boolean;
    /** Default "" (the MCP root) — see ParsedResult.snapshotNs. */
    snapshotNs?: string;
    /** Retrigger-only run: these states ARE the scope (no eligibility / safety gate). */
    retriggerStates?: readonly string[];
    /** LiveDataset.workbook — "bugfix" adds the Bug Fixing worklist to the retrigger-only workbook. */
    workbook?: RetriggerWorkbook;
  },
): ParsedResult {
  if (raw.length === 0) throw new Error("No data rows.");
  // WordPress + Wix (LiveDataset.excludePlatforms): carved out BEFORE anything reads the rows, so
  // no sheet, count or scanner of `allRows` ever sees them. Counted, never silent.
  const platformExcluded = raw.filter(r => r.PlatformExcluded);
  if (platformExcluded.length > 0) {
    raw = raw.filter(r => !r.PlatformExcluded);
    if (raw.length === 0) throw new Error(`No data rows — all ${platformExcluded.length} pulled merchant(s) are on an excluded platform (${excludedBreakdown(platformExcluded)}).`);
  }
  const rtStates = meta.retriggerStates?.length ? new Set(meta.retriggerStates.map(norm)) : null;

  const headers = Object.keys(raw[0]);

  const adIdKey   = findKey(headers, ["adid", "adID", "Ad ID", "advertiserid", "Advertiser ID", "AdvertiserId"]);
  const statusKey = findKey(headers, ["status", "Status"]);
  const cosmosKey = findKey(headers, ["cosmosmetadata", "CosmosMetadata", "Cosmos Metadata"]);
  const safetyKey = findKey(headers, ["safetycheckstatus", "SafetyCheckStatus", "Safety Check Status"]);
  const e2Key     = findKey(headers, ["enrichmentstage2status", "EnrichmentStage2Status"]);
  const bvKey     = findKey(headers, ["isbrandvoiceenabled",    "IsBrandVoiceEnabled"]);
  const ccKey     = findKey(headers, ["isclientconfigenabled",  "IsClientConfigEnabled"]);
  // Optional — present on the live pull and on portal exports, absent on hand-made files.
  // "" means the population CANNOT be verified as MCP; callers must say so, never assume.
  const expKey    = findKey(headers, ["experience", "Experience"]);
  // Three platforms: Shopify · WooCommerce · WordPress. WordPress runs the CONTENT agent.
  // Absent on hand-made files ⇒ platform stays UNKNOWN for non-Shopify rows, never "WooCommerce".
  const platKey   = findKey(headers, ["platform", "Platform"]);
  const akKey     = findKey(headers, ["agentkind", "AgentKind", "Agent Kind", "agent"]);

  if (!adIdKey)   throw new Error("Column 'adID' not found in uploaded file. Headers: " + headers.join(", "));
  if (!statusKey) throw new Error("Column 'Status' not found in uploaded file. Headers: " + headers.join(", "));

  const outOfScope:          RawRow[] = [];
  const safetyExcluded:      RawRow[] = [];
  const safetyOverrideKept:  RawRow[] = [];
  const notEligible:         RawRow[] = [];
  const inScope:             RawRow[] = [];
  const enrichmentFailed:     RawRow[] = [];
  const enrichmentMissing:    RawRow[] = [];
  const enrichmentInProgress: RawRow[] = [];
  const brandVoiceMissing:   RawRow[] = [];
  const clientConfigMissing: RawRow[] = [];
  const inScopeAdIds:        string[] = [];
  const blockedOnMerchant:      RawRow[] = [];
  const blockedOnMerchantAdIds: string[] = [];
  const seenAdId = new Set<string>();
  // adIDs carved out by state / eligibility / safety — MCP rows only. Narrowed at the end
  // to the ones that are NOT also in scope on some other row, because a duplicated adID
  // must never be probed as though it were out of scope.
  const carvedAdIds = new Set<string>();

  for (const row of raw) {
    // EXPORT MAIN SCOPE (2026-09-11, per ops): Shipped · Flighting · Merchant Testing ·
    // Processing — `inMainScope()`, cut from the one state-band table in retrigger-policy.
    // A WHITELIST: the old blacklist (OUT_OF_SCOPE_STATUSES) let Bug Fixing, Pending and any
    // state nobody had named straight into every sheet — 170 Bug Fixing rows on 2026-09-11.
    // The CosmosMetadata-nested status still excludes when it names a KNOWN non-main state
    // (ClarityAppInstalled lives only in Cosmos); a Cosmos value the band table does not
    // know is never allowed to empty the export.
    const status       = cellVal(row, statusKey);
    const cosmosStatus = cosmosKey ? extractCosmosStatus(cellVal(row, cosmosKey)) : "";
    // A retrigger-only run's scope is its own states — the main-scope whitelist would carve
    // every Waitlisted row out. Everything else still lands in `outOfScope`, counted.
    const scope        = rtStates ? (rtStates.has(norm(status)) ? "in" : "state")
                                  : exportScopeOf(row, statusKey, cosmosKey);
    if (scope === "state") {
      // No re-attach: out of the main scope means no row on any sheet (Test Failed included).
      outOfScope.push(row);
      if (isMcpExperienceRow(row, expKey)) carvedAdIds.add(cellVal(row, adIdKey));
      continue;
    }
    // ELIGIBILITY (2026-09-11, per ops): only CosmosMetadata `"isEligible": "Eligible"` is
    // tracked. Checked AFTER the state gate, so an out-of-scope state still shows nowhere.
    if (scope === "eligibility") {
      notEligible.push(row);
      if (isMcpExperienceRow(row, expKey)) carvedAdIds.add(cellVal(row, adIdKey));
      continue;
    }

    // SafetyCheckStatus gate — only "Safe" stays in scope. Everything else
    // (ClosedOther, ClosedUnavailable, Inconclusive, Not Run, SitescrapeFailed,
    // SkipNoProducts, Unsafe, and empty) is excluded.
    // Not on a retrigger-only run: the step write path (Merchant Fixer) has no safety gate, so
    // the list it reads must not have one either. Safety rides on the row as a column instead.
    if (!rtStates && safetyKey && norm(cellVal(row, safetyKey)) !== "safe") {
      // ATS override (CosmosMetadata.safetyOverride): the portal shows "Cleared" whatever the
      // automated verdict says, and the portal's verdict wins. Only a FOUND override keeps the
      // row; an unreadable blob is UNKNOWN and stays excluded, exactly as before this rule.
      if (cosmosKey && safetyOverrideOf(cellVal(row, cosmosKey)).state === "found") {
        safetyOverrideKept.push(row);
      } else {
      safetyExcluded.push(row);
      if (isMcpExperienceRow(row, expKey)) carvedAdIds.add(cellVal(row, adIdKey));
      continue;
      }
    }

    inScope.push(row);

    const adId = cellVal(row, adIdKey);
    if (adId && !seenAdId.has(adId)) { seenAdId.add(adId); inScopeAdIds.push(adId); }

    if (e2Key) {
      // "Completed" → ok, "Failed"/Error → Failed, queued/started/in-progress →
      // InProgress (split out of Missing), anything else (empty / NotStarted) → Missing.
      const val = cellVal(row, e2Key).trim();
      if (ENRICHMENT_FAILED_RE.test(val))      enrichmentFailed.push(row);
      else if (/^completed$/i.test(val))       { /* ok — not an issue */ }
      else if (isEnrichmentInProgress(val))    enrichmentInProgress.push(row);
      else                                     enrichmentMissing.push(row);
    }

    // BrandVoice / ClientConfig are not expected on a Waitlisted merchant (they
    // haven't progressed that far) — flagging them "missing" is noise. Waitlisted
    // stays IN scope for enrichment / roster / BA-upgrade; only these two buckets
    // exclude it. Checks both top-level Status and the Cosmos-nested status.
    const isWaitlisted = norm(status) === "waitlisted" || norm(cosmosStatus) === "waitlisted";

    if (bvKey && !isWaitlisted) {
      const val = cellVal(row, bvKey);
      if (isEmpty(val)) brandVoiceMissing.push(row);
    }

    if (ccKey && !isWaitlisted) {
      const val = cellVal(row, ccKey);
      if (isEmpty(val)) clientConfigMissing.push(row);
    }
  }

  // Register what the portal SAID about each merchant's platform, so platformOf() reports
  // rather than infers. Cleared each parse — a stale entry would relabel the next dataset.
  PLATFORM_BY_AD.clear();
  if (platKey || akKey) {
    for (const r of raw) {
      const ad = cellVal(r, adIdKey).trim().toLowerCase();
      if (!ad) continue;
      PLATFORM_BY_AD.set(ad, {
        platform:  platKey ? cellVal(r, platKey).trim() : "",
        agentKind: akKey   ? cellVal(r, akKey).trim()   : "",
      });
    }
  }

  const now   = new Date();
  const mm    = String(now.getMonth() + 1).padStart(2, "0");
  const dd    = String(now.getDate()).padStart(2, "0");
  const yyyy  = now.getFullYear();
  const date  = `${mm}${dd}${yyyy}`;

  return {
    headers, allRows: raw, platformExcluded,
    inScope, outOfScope, safetyExcluded, safetyOverrideKept, notEligible,
    enrichmentFailed, enrichmentMissing, enrichmentInProgress, brandVoiceMissing, clientConfigMissing,
    inScopeAdIds,
    // An adID that is in scope on ANY row is never treated as carved out.
    outOfScopeAdIds: [...carvedAdIds].filter(a => a && !seenAdId.has(a)),
    blockedOnMerchant, blockedOnMerchantAdIds,
    adIdKey, statusKey, expKey, cosmosKey, safetyKey, e2Key, bvKey, ccKey,
    date,
    // The workbook is named for the population it holds — a Processing run that
    // downloads as "…_MCP.xlsx" is indistinguishable from the real MCP export on disk.
    filename: `${date}_${meta.datasetSlug || "MCP"}.xlsx`,
    // An UPLOADED file states no population — it is whatever the person exported, and
    // saying so is the honest answer (never "MCP, every state", which would be a guess).
    population:   meta.population   ?? "",
    datasetLabel: meta.datasetLabel ?? "",
    baselineEligible: meta.baselineEligible ?? true,
    snapshotNs: meta.snapshotNs ?? "",
    ...(rtStates ? { retriggerOnly: {
      states: [...meta.retriggerStates!],
      priorities: [...new Set(meta.retriggerStates!.map(s => statePriority(s).pri).filter((p): p is Exclude<typeof p, null> => p !== null))].sort() as number[],
      ...(meta.workbook ? { workbook: meta.workbook } : {}),
    } } : {}),
    sheetName: meta.sheetName, sheetNames: meta.sheetNames, reupload: meta.reupload,
  };
}

// ── Excel builder ─────────────────────────────────────────────────────────────

function autoWidths(headers: string[]): XLSX.ColInfo[] {
  return headers.map(h => ({ wch: Math.max(String(h).length + 2, 18) }));
}

/** Header-row AutoFilter — row 1 sort/filter dropdowns across the whole sheet. */
function addAutoFilter(ws: XLSX.WorkSheet): void {
  if (ws["!ref"]) ws["!autofilter"] = { ref: ws["!ref"] };
}

/**
 * Enrichment Stage 2 readiness verdict for a raw status string, mirroring the
 * portal Readiness tab EXACTLY: "Completed" → Completed, "Failed"/Error → Failed,
 * ANYTHING ELSE (null / empty / "Started" / "Queued") → Missing. There is no
 * in-progress / Queued state in the portal.
 */
function e2Verdict(val: string): "Completed" | "Failed" | "Missing" {
  const v = String(val ?? "").trim();
  if (/^completed$/i.test(v)) return "Completed";
  if (ENRICHMENT_FAILED_RE.test(v)) return "Failed";
  return "Missing";
}

/**
 * Explains WHY a brand's EnrichmentStage2 is not Completed, so the "issues" can be
 * triaged into actionable vs expected. Three distinct causes:
 *
 *  1. Real blocker — a failed ProductIngestion whose errorMessage names the root cause
 *     (e.g. "WooCommerce credentials not found for advertiser <adID>", Shopify
 *     401/UNAUTHORIZED, 404 dead store). Enrichment can't run until ingestion succeeds.
 *
 *  2. Enrichment SKIPPED (from the Discussion, enrichment_skipped_notification_processor)
 *     — "Enrichment was skipped (reason: X)". Surfaced verbatim, e.g. reason
 *     `already_triggered` (pipeline already ran it, so a re-trigger was a no-op).
 *     `not_live` is treated as the expected case (3) rather than a note.
 *
 *  3. EXPECTED (not a problem) — a Missing enrichment on a merchant that has NOT reached
 *     Shipped/Flighting. Per the onboarding flow, enrichment only triggers once the
 *     merchant ships; the merchant sets their own rollout % and we must NOT set it for
 *     them, so at rollout 0% they simply haven't gone live yet. Missing enrichment is
 *     only an actionable problem for Shipped + Flighting merchants.
 *
 * ⚠ THE COLUMN IS NEVER BLANK. A blank cell used to mean five different things — the
 * step that failed was not an *ingestion* step · a required step is MISSING rather than
 * failed · the merchant was never covered by the index run · the Discussion was never
 * read so a skip reason could not have shown · genuinely nothing wrong — and a reader
 * could not tell "we looked and found nothing" from "we never looked". Every one of
 * those now says which it is, and `blockerSource()` gives the sheet a filterable label.
 */
function enrichmentBlockerFor(piRow: PiRow | undefined, group: StateGroup, verdict: string): string {
  const clean = (s: string) => s.replace(/\s+/g, " ").trim();

  // 0. No PiRow at all — this adID was never covered by the index run, so NOTHING was
  //    read for it. The verdict on this row came from the uploaded export snapshot.
  //    Reported as UNKNOWN; asserting "no cause" for a merchant we never opened is how a
  //    real blocker ends up looking like a mystery.
  if (!piRow) {
    return verdict === "Missing" && group !== "shipped_flighting"
      ? "Not shipped — rollout 0% (merchant self-service; enrichment not triggered)"
      : "UNKNOWN — not covered by the index run; no onboarding payload was read for this merchant (verdict is from the uploaded export)";
  }

  // 0b. The payload itself was unreadable.
  if (piRow.verdict === "unknown" || piRow.verdict === "fetch_error") {
    return `UNKNOWN — the onboarding payload could not be read: ${clean(piRow.errorDetails || piRow.statusLabel)}`;
  }

  // 1. A FAILED STEP is the blocker. Ingestion first — it is the canonical upstream gate
  //    (no catalog ⇒ nothing to enrich) — but ANY failed step is reported, which is the
  //    gap that left this column blank: productIndexCreation, milvus*, enrichmentTrigger*,
  //    shopPoliciesConfig and "Advertiser eligibility check" do NOT match /ingest/.
  //    Verified-FALSE failures are skipped: a sticky reason on a step that has since
  //    succeeded is not why enrichment did not run (see verify.ts).
  const real = verifiedFailedSteps(piRow);
  const pick = real.find(s => /ingest/i.test(s.stepName)) ?? primaryFailedStep(piRow);
  if (pick && pick.verified !== "stale") {
    const why   = clean(pick.errorMessage || "") || `step reads ${pick.status || "Failed"} with no error text`;
    const extra = real.length - 1;
    return `${pick.stepName} failed — ${why}${extra > 0 ? ` (+${extra} more failed step${extra > 1 ? "s" : ""})` : ""}`;
  }
  if (piRow.verdict === "not_reached" && /blocked/i.test(piRow.statusLabel) && piRow.errorDetails) {
    return clean(piRow.errorDetails);
  }

  // 2. A required step is MISSING rather than failed — it has no row on the Onboarding
  //    tab at all, so no failed-step scan could ever have found it. Enrichment cannot run
  //    until it is registered (e.g. AdvertiserEnrichmentConfig).
  const miss = piRow.missingRequired ?? [];
  if (miss.length) {
    return `Onboarding step MISSING (never ran, not failed): ${miss.join(", ")} — enrichment cannot run until it is registered`;
  }

  // 3. Discussion says enrichment was SKIPPED — surface the reason so the sheet explains
  //    why enrichment did not (re-)run. `already_triggered` = the pipeline had already
  //    triggered it, so a (re-)trigger was a no-op (enrichment_skipped_notification_processor).
  //    `not_live` is the expected "not shipped yet" case handled in step 4.
  const skip = clean(piRow.enrichSkipReason ?? "");
  if (skip && !/not_live/i.test(skip)) {
    const when = piRow.enrichSkipAt ? ` @ ${piRow.enrichSkipAt}` : "";
    return `Enrichment skipped (reason: ${skip})${when}`;
  }

  // 4. Missing on a non-shipped merchant = expected (rollout 0%, merchant self-service).
  if (verdict === "Missing" && group !== "shipped_flighting") {
    return "Not shipped — rollout 0% (merchant self-service; enrichment not triggered)";
  }

  // 5. Nothing in the onboarding payload explains it. Whether that is a FINDING or a GAP
  //    depends entirely on whether the Discussion was read — and that is exactly the
  //    distinction the blank cell used to destroy.
  const falseOnly = falseErrorSteps(piRow).length > 0
    ? ` (the ${falseErrorSteps(piRow).length} error(s) the portal shows on this merchant were verified FALSE — see the Verification sheet)`
    : "";
  if (piRow.discussionRead) {
    return `No blocker found${falseOnly} — every onboarding step reads Success, no required step is missing, and the Discussion reports no enrichment-skipped event. Enrichment simply has not run: RETRIGGER.`;
  }
  return `UNKNOWN — no blocker in the onboarding payload${falseOnly}, and this merchant's Discussion was NOT read, so an "enrichment skipped (reason: …)" event would not show here. Not "no cause".`;
}

/**
 * A short, filterable label for WHERE the blocker text came from. Pairs with
 * `enrichmentBlockerFor` — filter this column to separate the four populations that a
 * blank cell used to merge: real failures · expected-by-design · actionable retriggers ·
 * and the two flavours of UNKNOWN.
 */
function blockerSource(piRow: PiRow | undefined, group: StateGroup, verdict: string): string {
  if (!piRow) {
    return verdict === "Missing" && group !== "shipped_flighting"
      ? "Expected (not live)" : "UNKNOWN — not indexed";
  }
  if (piRow.verdict === "unknown" || piRow.verdict === "fetch_error") return "UNKNOWN — payload unreadable";
  const pick = verifiedFailedSteps(piRow).find(s => /ingest/i.test(s.stepName)) ?? primaryFailedStep(piRow);
  if (pick && pick.verified !== "stale") return /ingest/i.test(pick.stepName) ? "Failed step (ingestion)" : "Failed step (other)";
  if (piRow.verdict === "not_reached" && /blocked/i.test(piRow.statusLabel) && piRow.errorDetails) return "Failed step (ingestion)";
  if ((piRow.missingRequired ?? []).length) return "Missing step";
  const skip = (piRow.enrichSkipReason ?? "").trim();
  if (skip && !/not_live/i.test(skip)) return "Enrichment skipped (discussion)";
  if (verdict === "Missing" && group !== "shipped_flighting") return "Expected (not live)";
  return piRow.discussionRead ? "No blocker — RETRIGGER" : "UNKNOWN — discussion not read";
}

export type EnrVerdict = "Completed" | "Failed" | "InProgress" | "Missing";

/**
 * The SINGLE source of truth for a brand's enrichment verdict: the LIVE Readiness-tab
 * value (PiRow.readinessEnrichmentStatus from /api/brands/readiness) when present,
 * else the export/Phase-1 snapshot. Mapped via e2Verdict (Completed/Failed/Missing).
 * Used everywhere (cards, sheets, State Readiness, BA Upgrade Ready) so every GUI
 * element reports the same number.
 *
 * DIVERGES from the portal on one point (by request): the portal collapses the
 * Readiness values `Queued` / `InProgress` into "Missing"; we recover those as
 * **InProgress**. The split is derived SOLELY from the Readiness value
 * (enrichmentStage2Status) — NOT the onboarding `enrichmentCompletion` step, which
 * reports "Started" for hundreds of brands whose Readiness is `null` (that step is a
 * different signal and over-counts in-progress). Readiness `null` / `NotStarted` /
 * empty stays Missing.
 */
function enrichmentVerdictFor(pr: PiRow | undefined, e2Snapshot: string): EnrVerdict {
  const readiness = pr?.readinessEnrichmentStatus !== undefined ? pr.readinessEnrichmentStatus : e2Snapshot;
  const base = e2Verdict(readiness);   // Completed | Failed | Missing (portal mirror)
  if (base !== "Missing") return base;
  // Queued / InProgress in the Readiness value → InProgress; null / NotStarted → Missing.
  if (isEnrichmentInProgress(readiness)) return "InProgress";
  return "Missing";
}

/**
 * Classify every in-scope brand (dedup by adID) into Failed / InProgress / Missing /
 * Completed enrichment rows, via enrichmentVerdictFor (live Readiness preferred). This
 * is the one place enrichment "issues" are counted. InProgress (queued/started) is
 * split out of Missing — a still-enriching brand is not a Missing issue.
 */
function enrichmentIssueRows(result: ParsedResult, pi: PiRow[] | null): { failed: RawRow[]; missing: RawRow[]; inProgress: RawRow[]; merchantBlocked: RawRow[]; okCount: number } {
  const { inScope, adIdKey, e2Key } = result;
  const piByAd = new Map((pi ?? []).map(r => [r.adID, r]));
  const failed: RawRow[] = [], missing: RawRow[] = [], inProgress: RawRow[] = [], merchantBlocked: RawRow[] = [];
  let okCount = 0;
  const seen = new Set<string>();
  for (const row of inScope) {
    const adID = cellVal(row, adIdKey);
    if (!adID || seen.has(adID)) continue;
    seen.add(adID);
    const pr = piByAd.get(adID);
    // MERCHANT-SIDE BLOCKED is NOT actionable on our side — enrichment can never run
    // until the merchant acts (re-OAuth, restore the host, allowlist our egress, expose the
    // REST route…). Pull the whole population out of the Failed/Missing problem set and
    // track it separately. Widened 2026-08-31 from the credential case alone to EVERY
    // merchant-side ingest blocker; a Shopify 502 / timeout / 429 / Milvus failure on the
    // same step is OURS and still lands in the buckets below.
    if (isMerchantBlocked(pr)) { merchantBlocked.push(row); continue; }
    const snap = e2Key ? cellVal(row, e2Key) : "";
    const v = enrichmentVerdictFor(pr, snap);
    if (v === "Failed") failed.push(row);
    else if (v === "InProgress") inProgress.push(row);
    else if (v === "Missing") missing.push(row);
    else okCount++;
  }
  return { failed, missing, inProgress, merchantBlocked, okCount };
}

/**
 * Enrichment reporting groups. Per engineering, enrichment is NOT applied to
 * non-shipped merchants — so the Missing/Failed enrichment signal is split by
 * lifecycle state for both the GUI and the export:
 *   shipped_flighting — Shipped + Flighting (enrichment expected)
 *   merchant_testing  — Merchant Testing (enrichment not yet applied)
 *   other             — every other in-scope state
 */
export type StateGroup = "shipped_flighting" | "merchant_testing" | "processing" | "other";

const STATE_GROUP_LABELS: Record<StateGroup, string> = {
  shipped_flighting: "Shipped + Flighting",
  merchant_testing:  "Merchant Testing",
  processing:        "Processing",
  other:             "Other states",
};

/** Group order used by every table, log line and tile that walks the groups. */
const STATE_GROUP_ORDER: StateGroup[] = ["shipped_flighting", "merchant_testing", "processing", "other"];

export function stateGroup(status: string): StateGroup {
  const n = norm(status);
  if (n === "shipped" || n === "flighting") return "shipped_flighting";
  if (n === "merchanttesting") return "merchant_testing";
  if (n === "processing") return "processing";
  return "other";
}

/**
 * Enrichment does not run until the merchant is LIVE.
 *
 * Onboarding lets the merchant set their own rollout %; at 0% they have not shipped, and
 * enrichment is never triggered — so on Processing / Merchant Testing a **Missing**
 * enrichment is EXPECTED, not a backlog item, and retriggering it does nothing. (Same rule
 * as `isLiveState` in index-snapshot.ts, which already gates the case log and the roster
 * diffs.)
 *
 * **A FAILED enrichment is never "expected"** — see `enrichmentFailedRows`: something ran
 * and broke, in any state, and that is always worth reading.
 */
export function enrichmentExpectedMissing(group: StateGroup): boolean {
  return group !== "shipped_flighting";
}

interface EnrGroupCounts { failed: number; inProgress: number; missing: number; }
export type EnrByGroup = Record<StateGroup, EnrGroupCounts>;

function emptyEnrByGroup(): EnrByGroup {
  return {
    shipped_flighting: { failed: 0, inProgress: 0, missing: 0 },
    merchant_testing:  { failed: 0, inProgress: 0, missing: 0 },
    processing:        { failed: 0, inProgress: 0, missing: 0 },
    other:             { failed: 0, inProgress: 0, missing: 0 },
  };
}

/**
 * Break enrichment issue rows down by state group (Shipped+Flighting / Merchant
 * Testing / Other). Counts are kept for the whole in-scope set (headline totals are
 * unchanged); only the DISPLAY is split.
 */
function enrichmentByGroup(
  enr: { failed: RawRow[]; inProgress: RawRow[]; missing: RawRow[] },
  statusKey: string,
): EnrByGroup {
  const g = emptyEnrByGroup();
  for (const r of enr.failed)     g[stateGroup(cellVal(r, statusKey))].failed++;
  for (const r of enr.inProgress) g[stateGroup(cellVal(r, statusKey))].inProgress++;
  for (const r of enr.missing)    g[stateGroup(cellVal(r, statusKey))].missing++;
  return g;
}

// ── Onboarding errors by state group ─────────────────────────────────────────
//
// Added 2026-08-25. Merchant Testing was ALWAYS in scope and its onboarding errors were
// always on the detail sheets — but every headline number was scoped to
// `shipped_flighting`, so an MT merchant with a broken onboarding run had no visible
// count anywhere. This splits the onboarding-error population by state group so each one
// has its own number.
//
// ⚠ ONBOARDING errors only. The enrichment carve-out is untouched: a MISSING enrichment
// before Live stays by design (ops rule — enrichment does not trigger until the merchant
// ships and sets a non-zero rollout %), and a FAILED enrichment stays tracked in every
// state. Nothing here moves `enrichmentIssues`.

export interface OnbErrorGroup {
  merchants: number;   // in this state group, with ≥1 actionable onboarding error
  failed:    number;   // merchants with ≥1 FAILED step (verified — false errors excluded)
  missing:   number;   // merchants with ≥1 MISSING step
  noStatus:  number;   // merchants with ≥1 step present but carrying no status
  clean:     number;   // no actionable error (cosmetic Skipped / N-A timing do not count)
  notIndexed: number;  // no PiRow — UNKNOWN, never counted clean
  total:     number;   // every ACTIONABLE in-scope merchant in the group (excl. clientBlocked)
  /**
   * Client-blocked (WooCommerce credentials not found → merchant re-OAuth). Carved OUT of
   * `total` and every bucket — same "fully out of scope" rule readiness has applied since
   * 2026-07-27 — and counted here so the carve-out is visible rather than silent.
   */
  clientBlocked: number;
  /**
   * Carried actionable step errors, but the portal's own verdict is `isCompletedSuccessfully:
   * true` — the tab's "All onboarding steps completed successfully". The errors belong to a
   * superseded attempt, so the merchant is NOT an onboarding failure (2026-09-11, per ops).
   * Inside `total`, outside `merchants` and `clean`, named on "Onboarding Ignored (Complete)".
   * An UNKNOWN verdict is never counted here — it stays in `merchants`.
   */
  completeIgnored: number;
}
export type OnbByGroup = Record<StateGroup, OnbErrorGroup>;

const emptyOnbGroup = (): OnbErrorGroup =>
  ({ merchants: 0, failed: 0, missing: 0, noStatus: 0, clean: 0, notIndexed: 0, total: 0, clientBlocked: 0, completeIgnored: 0 });

/**
 * Actionable onboarding gaps for one merchant — Failed / MISSING / no-status only.
 * Skipped and "Success but N/A timing" are reported on the Step Matrix but are NOT
 * errors: Entry Point Creation is routinely Skipped and Brand Voice Configuration
 * routinely reports no duration, so counting them would put every merchant on the list.
 */
export function actionableGaps(pr: PiRow | undefined, platform: string, agentKind = ""): StepGap[] {
  return (stepGaps(pr, platform, agentKind) ?? [])
    .filter(g => g.kind === "failed" || g.kind === "missing" || g.kind === "no_status");
}

export function onboardingErrorsByGroup(result: ParsedResult, pi: PiRow[] | null): OnbByGroup {
  const { inScope, adIdKey, statusKey } = result;
  const piByAd = new Map((pi ?? []).map(r => [r.adID, r]));
  const out = {
    shipped_flighting: emptyOnbGroup(), merchant_testing: emptyOnbGroup(),
    processing: emptyOnbGroup(), other: emptyOnbGroup(),
  } as OnbByGroup;
  const seen = new Set<string>();
  for (const row of inScope) {
    const adID = cellVal(row, adIdKey);
    if (!adID || seen.has(adID)) continue;
    seen.add(adID);
    const g = out[stateGroup(cellVal(row, statusKey))];
    const pr = piByAd.get(adID);
    // Merchant-side blocked: the whole step table is downstream of an ingestion that can
    // never run without the merchant, so it is neither an onboarding error of ours nor
    // clean. Out of the total entirely, counted on its own line.
    if (isMerchantBlocked(pr)) { g.clientBlocked++; continue; }
    g.total++;
    if (!pr) { g.notIndexed++; continue; }     // UNKNOWN — never counted clean
    const gaps = actionableGaps(pr, platformOf(adID), agentKindOf(adID));
    if (gaps.length === 0) { g.clean++; continue; }
    // The portal says onboarding completed successfully — the gaps are leftovers, not
    // failures. `onboardingFully === true` only: an UNKNOWN verdict stays counted below.
    if (isFullyOnboarded(pr)) { g.completeIgnored++; continue; }
    g.merchants++;
    if (gaps.some(x => x.kind === "failed"))    g.failed++;
    if (gaps.some(x => x.kind === "missing"))   g.missing++;
    if (gaps.some(x => x.kind === "no_status")) g.noStatus++;
  }
  return out;
}

// ── Missing steps: what to trigger, and whether it was already triggered ──────
//
// Two questions this answers, both asked on 2026-08-21 while opening Processing and
// Merchant Testing as working states:
//   1. Which missing steps do I actually need to take care of? (Enrichment on a non-live
//      merchant is BY DESIGN — retriggering it does nothing until the merchant is Live.)
//   2. Was this one already triggered, and WHEN? — so the same step is not fired every run.

export interface MissingStepRow {
  adID:      string;
  state:     string;
  group:     StateGroup;
  /** The portal's own missing-step name, verbatim. */
  step:      string;
  /** The retrigger API's key for it — "" when the step is not retriggerable. */
  stepKey:   string;
  /** Expected at this lifecycle state, so NOT a backlog item. */
  expected:  boolean;
  why:       string;
  lastTriggered: string;   // ISO; "" = no record
  triggerCount:  number;
  /** Where `lastTriggered` came from — `hub ledger` · `discussion (manual)` · both · "". */
  triggerSource: string;
  /** Manual "triggered manually" entries from the Discussion for THIS step. */
  manualNote:    string;
  /** Manual triggers on the merchant that name no step — context, never a suppressor. */
  merchantNote:  string;
  /**
   * Manual triggers the pipeline DISCARDED ("Enrichment was skipped (reason: already_triggered)"
   * within seconds of the trigger). "" when none. A row with this note must never read
   * "Yes — never triggered": the trigger was sent, the pipeline threw it away (2026-09-15).
   */
  discardedNote: string;
  /** Was the merchant's Discussion read? false ⇒ an empty Discussion note is UNKNOWN, not "none". */
  discussionRead?: boolean;
  /** Yes / No + the reason — the column you filter to get a HUMAN work list. */
  action:    string;

  // ── The guardrail, from `retrigger-policy` ────────────────────────────────────
  // `action` above is the human work list ("should someone look at this?"). These three
  // are the AUTOMATED write gate ("will the Merchant Fixer fire this?") and they are
  // deliberately stricter — a step already tried once is a human's call, not a loop's.
  // Both readings sit on the row side by side; neither is quietly substituted for the
  // other, and both are cut from the SAME decision object so they cannot drift.
  /** "P1" … "P5" · "—" for an unknown state. */
  pri:       string;
  priLabel:  string;
  /** `decisionCell()` — "Yes — never triggered" / "No — already triggered". */
  guard:     string;
  guardWhy:  string;
  /** Will an automated run fire this step? */
  autoEligible: boolean;
}

/**
 * The trigger-history cells of a missing-step row as PRINTED (2026-12-07, export review): a
 * blank cell said nothing — "none", "not read" and "not applicable" all looked the same, and
 * 41 AdvertiserEnrichmentConfig rows read "(no record) · 0" beside "3 triggers DISCARDED"
 * (those were Enrichment triggers; this step was never fired itself). The row's fields stay
 * "" for the code that tests them as truthy — only the sheet says why.
 */
export function msTriggerCells(m: MissingStepRow): {
  last: string; source: string; manual: string; discarded: string; merchant: string;
} {
  const unread = "UNKNOWN — Discussion not read";
  const none = (what: string) => m.discussionRead === false ? unread : `none — ${what}`;
  return {
    last: fmtPortalTs(m.lastTriggered)
      || (m.discardedNote ? "(this step never fired — see Trigger DISCARDED: those were enrichment triggers)" : "(no record)"),
    source: m.triggerSource || (m.lastTriggered ? "" : "— never triggered"),
    manual: m.manualNote
      || (!m.stepKey ? "n/a — not a retriggerable step key" : none("no manual trigger for this step")),
    discarded: m.discardedNote || none("no trigger was discarded"),
    merchant: m.merchantNote || none("no step-less manual trigger"),
  };
}

/**
 * The priority bands the guardrail is asked about for THIS population — P1-P3 by default,
 * the run's own bands on a retrigger-only run. One answer for the sheet, the run log and
 * TODAY, so none of them reads a Waitlisted step as `out_of_priority` while another fires it.
 */
export const msPrioritiesOf = (r: ParsedResult): number[] => r.retriggerOnly?.priorities ?? DEFAULT_PRIORITIES;

/** Enrichment-family step names (the portal uses several spellings). */
const ENRICHMENT_STEP_RE = /enrich/i;

/**
 * One row per (merchant × missing step), with the by-design carve-out and the retrigger
 * history attached.
 *
 * `history` is injected so the caller reads the ledger once per export instead of per row,
 * and so this stays a pure function for the tests.
 */
export function missingStepRows(
  result: ParsedResult,
  pi: PiRow[] | null,
  history: ReturnType<typeof retriggerHistory>,
  stepCooldownHours: number,
  /** The priority scope the guardrail columns are evaluated against. Defaults to P1-P3. */
  priorities: number[] = DEFAULT_PRIORITIES,
): MissingStepRow[] {
  if (!pi) return [];
  const { adIdKey, statusKey, inScope } = result;
  const stateByAd = new Map(inScope.map(r => [cellVal(r, adIdKey), cellVal(r, statusKey)]));
  const out: MissingStepRow[] = [];

  for (const r of pi) {
    const state = stateByAd.get(r.adID) ?? "";
    const group = stateGroup(state);
    // Manual triggers this merchant's Discussion reports but that name no step. They prove
    // SOMETHING was fired; they must never suppress a specific step, because suppressing the
    // wrong one leaves a merchant stuck waiting for a trigger nobody sent.
    // Triggers the pipeline discarded. Matched per step below; an enrichment-family step also
    // accepts a discard whose entry named the sibling key (the portal's missing step is
    // `AdvertiserEnrichmentConfig`, the Discussion entry says `Enrichment`).
    const discardedAll = discardedTriggers(r);
    const unattributed = (r.manualTriggers ?? []).filter(m => !m.step);
    const merchantNote = unattributed.length
      ? `${unattributed.length} manual trigger(s) on this merchant naming no step — latest ${agoLabel(unattributed[0].at)}: "${unattributed[0].text.slice(0, 120)}"`
      : "";

    // `stepCandidates` is the SAME function the Merchant Fixer's write path reads, so this
    // sheet cannot list a step the fixer never saw (nor the reverse). This surface answers
    // MISSING only — the failed list is `Onboarding Failures`' job — so it passes none.
    const msCands = stepCandidates(r.missingRequired, []);
    // Every MISSING key on this merchant — the guardrail's upstream-first rule (G1) reads it.
    const missingKeys = msCands.map(c => c.stepKey).filter(Boolean);
    for (const { step, stepKey } of msCands) {
      const ledger  = stepKey ? history.forStep(r.adID, stepKey) : { last: "", count: 0, hoursAgo: null };
      // The Discussion is the better source: it sees hand triggers the ledger never
      // recorded. Take whichever is more recent and say which one it was.
      const manual  = stepKey ? (r.manualTriggers ?? []).filter(m => m.step === stepKey) : [];
      const mLast   = manual[0]?.at ?? "";
      const useManual = Boolean(mLast) && (!ledger.last || Date.parse(mLast) > Date.parse(ledger.last));
      const h: { last: string; count: number; hoursAgo: number | null } = useManual
        ? { last: mLast, count: ledger.count + manual.length, hoursAgo: Math.floor((Date.now() - Date.parse(mLast)) / 3600_000) }
        : { last: ledger.last, count: ledger.count + manual.length, hoursAgo: ledger.hoursAgo };
      const triggerSource = !h.last ? ""
        : ledger.count && manual.length ? "hub ledger + discussion (manual)"
        : useManual ? "discussion (manual)" : "hub ledger";
      const manualNote = manual.length
        ? `${manual.length} manual trigger(s): latest ${agoLabel(mLast)}${manual[0].user ? ` by ${manual[0].user}` : ""} — "${manual[0].text.slice(0, 140)}"`
        : "";

      const isEnr   = ENRICHMENT_STEP_RE.test(step);
      const expected = isEnr && enrichmentExpectedMissing(group);

      // Discards that belong to THIS step: the same key, an unattributed entry, or — for an
      // enrichment-family step — any enrichment-named entry.
      const discarded = discardedAll.filter(d =>
        (stepKey && d.step === stepKey) || !d.step || (isEnr && ENRICHMENT_STEP_RE.test(d.step)));
      const noOpDiscarded = discarded.filter(d => isNoOpSkipReason(d.reason));
      const discardedNote = discarded.length
        ? `${discarded.length} manual trigger(s) DISCARDED by the pipeline — latest ${agoLabel(discarded[0].at)}`
          + `${discarded[0].user ? ` by ${discarded[0].user}` : ""} → "Enrichment was skipped (reason: ${discarded[0].reason})"`
        : "";

      let action: string, why: string;
      if (expected) {
        why = `Enrichment does not run until the merchant is Live — expected on ${STATE_GROUP_LABELS[group]}`;
        action = "No — by design until Live";
      } else if (!stepKey) {
        // Never invent a stepKey: retrigger-onboarding-step rejects anything outside its
        // list, and POSTing a made-up one is a fix run that quietly does nothing.
        why = "Not a retriggerable step key — the portal's retrigger API does not accept it";
        action = "No — not retriggerable (investigate manually)";
      } else if (h.hoursAgo === null) {
        // "No record" is not the same as "never fired" when the discussion was never read.
        why = r.manualTriggers === undefined
          ? "No retrigger on record — and this merchant's Discussion was not read, so a manual trigger would not show"
          : "No retrigger on record for this step (ledger and Discussion both clean)";
        action = "Yes — never triggered";
      } else if (h.hoursAgo < stepCooldownHours) {
        why = `Retriggered ${agoLabel(h.last)} via ${triggerSource} — still running`;
        action = `No — triggered ${agoLabel(h.last)} (${stepCooldownHours}h step cooldown)`;
      } else {
        why = `Retriggered ${h.count}×, last ${agoLabel(h.last)} via ${triggerSource} — still missing`;
        action = `Yes — last triggered ${agoLabel(h.last)}, still missing`;
      }

      // A trigger the pipeline DISCARDED outranks every verdict above: it was fired and thrown
      // away, so "never triggered" is false and "trigger it again" is advice to repeat a no-op.
      // The reason is named so `not_live` (wait for the merchant to ship) stays distinct from
      // `already_triggered` (the pipeline holds it; work the underlying step).
      if (!expected && noOpDiscarded.length) {
        why = `${noOpDiscarded.length} manual trigger(s) were DISCARDED — the pipeline answered "skipped (reason: ${noOpDiscarded[0].reason})"`
            + ` ${agoLabel(noOpDiscarded[0].at)}. Another retrigger is a no-op.`;
        action = `No — retriggers are DISCARDED (${noOpDiscarded[0].reason})`;
      }

      // The automated write gate — the SAME function the Merchant Fixer calls before it
      // POSTs, so the sheet can never promise a write the fixer will refuse (or hide one
      // it will make). A missing enrichment step carries its live state so the backlog
      // rule can tell a queued job from a stalled one.
      const enrichment: EnrichmentState | undefined = isEnr
        ? { verdict: onboardingEnrichmentVerdict(r), status: onboardingEnrichmentStatus(r), at: r.readinessEnrichmentAt || r.enrichmentStage2At || "" }
        : undefined;
      const decision = stepRetriggerDecision({
        stepKey, kind: "missing", state, priorities, enrichment, missingKeys,
        history: { last: h.last, count: h.count, source: triggerSource, discussionRead: r.manualTriggers !== undefined },
      });

      out.push({
        adID: r.adID, state, group, step, stepKey, expected, why,
        lastTriggered: h.last, triggerCount: h.count, triggerSource,
        manualNote, merchantNote, discardedNote, action, discussionRead: r.manualTriggers !== undefined,
        pri: priorityTag(state), priLabel: statePriority(state).label,
        guard: decisionCell(decision), guardWhy: decision.reason, autoEligible: decision.allow,
      });
    }
  }
  // Work order, per ops (2026-09-03): **state priority first**, then actionability.
  // A P1 (Live) merchant's step outranks a P3 (Processing) one whatever their trigger
  // history says — that is what "prioritize per state" means. Within a band the old order
  // holds: never-triggered, then already-tried, then cooling, then by-design.
  // An unknown state sorts LAST but is never dropped.
  const priRank = (m: MissingStepRow): number => statePriority(m.state).pri ?? 99;
  const rank = (m: MissingStepRow): number =>
    m.expected ? 3 : m.action.startsWith("Yes — never") ? 0 : m.action.startsWith("Yes") ? 1 : 2;
  return out.sort((a, b) => priRank(a) - priRank(b) || rank(a) - rank(b) || a.adID.localeCompare(b.adID));
}

// ── Safety block cleared, but the merchant never moved ────────────────────────
//
// Asked for 2026-09-03, and it is the tail of the same operation as the guardrail work: the
// safety-prompt standard changed, blocks were disputed, and the safety side answered
// FALSE_POSITIVE_CONFIRMED — the block was WRONG.
//
// Some of those merchants then resumed onboarding and reached Merchant Testing / Shipped.
// The ones that did NOT are the finding. They are invisible everywhere else, because:
//
//   - `blockedonsafety` is in OUT_OF_SCOPE_STATUSES, so they are not in `inScope` and carry
//     no readiness numbers, no buckets, no roster line;
//   - their readiness signals look identical to any other blocked merchant's;
//   - the only trace that a human already ruled in their favour is a Discussion entry.
//
// It scans **allRows** — a cleared Processing merchant whose SafetyCheckStatus is still not
// "Safe" is not in `inScope`, and would vanish from an in-scope scan. Since 2026-09-11 only
// MAIN-SCOPE states are listed (Processing · Flighting; Merchant Testing / Shipped have
// progressed). A cleared merchant still in Blocked on Safety or any other out-of-scope state
// is COUNTED on the sheet's scan note (`scope: "outside"`), never listed — per the main-scope rule.

/**
 * The states that count as having moved on. Per the request: **Merchant Testing** and
 * **Shipped** — "we are expecting these should be Merchant Testing or Shipped".
 *
 * `PROGRESSED_STATES` is the normalised matcher; `PROGRESSED_STATES_LABEL` is the portal's
 * own wording, used on the sheet so the row states the expectation it is measuring against
 * rather than leaving the reader to infer it.
 */
const PROGRESSED_STATES_LABEL = ["Merchant Testing", "Shipped"];
const PROGRESSED_STATES = new Set(PROGRESSED_STATES_LABEL.map(norm));

export interface SafetyClearedRow {
  adID:     string;
  state:    string;
  pri:      string;
  priLabel: string;
  /** The clearance verdict as written — `FALSE_POSITIVE_CONFIRMED`, or "" for a request with no answer. */
  verdict:  string;
  /** A confirmed false positive, as opposed to a clearance merely requested. */
  falsePositive: boolean;
  clearedAt: string;
  clearedBy: string;
  /** The clearance operation id (`op=csb-…`) — the handle the safety side knows it by. */
  opId:      string;
  /** The safety version it was cleared under (`Safe under safety version 4.1`). */
  safetyVersion: string;
  /** What the state SHOULD be, stated on the row so the sheet says what it is asserting. */
  expected:  string;
  /** Whole days since the clearance. `null` when the entry carries no timestamp — UNKNOWN, not 0. */
  ageDays:  number | null;
  /** Where the evidence came from — `discussion` · `export: <column>` · both. Never blank. */
  source:   string;
  /** The clearance entry / cell verbatim. The signature is lossy; this is what goes in a ticket. */
  evidence: string;
  /** The merchant's CURRENT SafetyCheckStatus — is the block even still on the record? */
  safetyNow: string;
  /** The earliest thing still holding this merchant, if the index run read one. */
  blocker:  string;
  /**
   * Is the reason it never moved on the MERCHANT'S side?
   *
   * This sheet deliberately keeps merchant-blocked rows (like `Error Catalog`, it is about a
   * signal, not about who is in scope) — excluding them would hide exactly the merchants most
   * likely to be stuck. But the row must say so, because "cleared and nothing is wrong, it
   * just never moved" is ours to chase and "cleared but their store is unreachable" is not.
   */
  ownerNote: string;
  row:      RawRow;
}

/**
 * Merchants whose safety block was cleared (`FALSE_POSITIVE_CONFIRMED`) but which are NOT
 * in Merchant Testing or Shipped.
 *
 * Two independent sources, and the row names which one spoke:
 *   1. the merchant's **Discussion** (`PiRow.safetyClearance`) — where the verdict is posted;
 *   2. any **cell of the export row** carrying the token — so if the portal starts writing it
 *      into `SafetyCheckStatus`, a Cosmos field or a column that does not exist yet, it is
 *      still found and the column is named rather than the sheet silently coming back empty.
 *
 * `pi === null` (no index run) does not exclude anybody — source 2 still applies, and the
 * row says the Discussion was never read rather than claiming no clearance was raised.
 */
export function safetyClearedNotProgressed(
  result: ParsedResult,
  pi: PiRow[] | null,
  piBlocked: PiRow[] | null = null,
  /** "main" — the sheet's rows. "outside" — cleared merchants in an out-of-scope state, for the count only. */
  scope: "main" | "outside" = "main",
): SafetyClearedRow[] {
  const { allRows, adIdKey, statusKey, safetyKey, cosmosKey } = result;
  // Blocked-on-Merchant PiRows are kept apart from `pi` by design; a cleared merchant can
  // easily be sitting there, so both pools are read.
  const piByAd = new Map([...(pi ?? []), ...(piBlocked ?? [])].map(r => [r.adID, r]));
  const out: SafetyClearedRow[] = [];
  const seen = new Set<string>();
  const now = Date.now();

  for (const row of allRows) {
    const adID = cellVal(row, adIdKey);
    if (!adID || seen.has(adID)) continue;
    seen.add(adID);

    const state = cellVal(row, statusKey);
    // Export scope only (2026-09-11): a main-scope state AND isEligible "Eligible" — the same
    // `exportScopeOf` categorize uses. `scope: "outside"` returns exactly the rows this skips.
    if ((scope === "main") !== (exportScopeOf(row, statusKey, result.cosmosKey) === "in")) continue;
    // Moved on — the clearance did its job. Nothing to chase.
    if (PROGRESSED_STATES.has(norm(state))) continue;

    const pr = piByAd.get(adID);

    // Source 1 — the Discussion.
    const disc = (pr?.safetyClearance ?? []).find(c => c.falsePositive);

    // Source 2 — any cell of the export row. Scanned by VALUE, not by a known column list:
    // the token has to be findable even if it lands somewhere nobody added a key for.
    let cellHit = "", cellCol = "";
    for (const [k, v] of Object.entries(row)) {
      if (v && FALSE_POSITIVE_RE.test(String(v))) { cellCol = k; cellHit = String(v).replace(/\s+/g, " ").trim().slice(0, 300); break; }
    }

    if (!disc && !cellHit) continue;

    const source = disc && cellHit ? `discussion + export: ${cellCol}`
                 : disc ? "discussion" : `export: ${cellCol}`;
    const at = disc?.at ?? "";
    const t  = Date.parse(at);
    // A missing timestamp is UNKNOWN age, never 0 days — "cleared just now" and "cleared
    // three weeks ago and forgotten" are the whole difference this sheet exists to show.
    const ageDays = Number.isFinite(t) ? Math.floor((now - t) / 86400_000) : null;

    out.push({
      adID, state,
      pri: priorityTag(state), priLabel: statePriority(state).label,
      verdict: disc?.verdict || (cellHit ? "FALSE_POSITIVE_CONFIRMED" : ""),
      falsePositive: true,
      clearedAt: at, clearedBy: disc?.user ?? "",
      opId: disc?.opId ?? "", safetyVersion: disc?.safetyVersion ?? "",
      expected: [...PROGRESSED_STATES_LABEL].join(" or "),
      ageDays, source,
      evidence: disc?.text || cellHit,
      safetyNow: (safetyKey ? safetyShown(cellVal(row, safetyKey), cosmosKey ? cellVal(row, cosmosKey) : "") : "") || "(blank — the portal's \"Not Run\")",
      blocker: primaryFailedStep(pr)
        ? `${primaryFailedStep(pr)!.stepName}: ${(primaryFailedStep(pr)!.errorMessage || "no error text").replace(/\s+/g, " ").slice(0, 180)}`
        : pr ? "no failed step on record — nothing is failing; it simply never moved"
             : "not indexed — the onboarding tab was never read for this merchant",
      ownerNote: isMerchantBlocked(pr)
        ? `MERCHANT-SIDE — ${merchantBlockedReason(pr)}. The clearance was correct; this merchant is blocked for an unrelated reason and is NOT ours to chase.`
        : pr ? "OURS to chase — nothing merchant-side is blocking it"
             : "UNKNOWN — not indexed, so no merchant-side check could run",
      row,
    });
  }

  // Oldest clearance first: the longest-forgotten merchant is the worst one, and an unknown
  // age sorts last rather than pretending to be new.
  return out.sort((a, b) => (b.ageDays ?? -1) - (a.ageDays ?? -1) || a.adID.localeCompare(b.adID));
}

/**
 * Clearances that were RAISED but never answered — a different failure from this sheet's,
 * and never folded into it. Counted in the Summary so "no confirmed false positives" cannot
 * be read as "nothing is waiting on the safety side".
 */
export function safetyClearanceRequestedNoVerdict(pi: PiRow[] | null): PiRow[] {
  return (pi ?? []).filter(r => (r.safetyClearance ?? []).length > 0
                             && !(r.safetyClearance ?? []).some(c => c.falsePositive));
}

/**
 * Enrichment FAILED, in every state.
 *
 * Missing enrichment on a non-live merchant is by design and is carved out everywhere else;
 * a **failure** is not. Something ran and broke, and that is a real signal on Processing and
 * Merchant Testing too — it is the one enrichment number worth watching before a merchant
 * goes Live. Client-blocked merchants stay excluded (they are out of scope everywhere).
 */
/**
 * G4 (2026-12-07, readiness review §4.5) — the point at which Enrichment FAILED goes to the
 * Enrichment team. One threshold, read by the workbook (Summary + Visual Summary) and the
 * Overview (via GET /mcp/journal), so the two cannot disagree about when to escalate.
 */
export const ENRICHMENT_ESCALATE_AT = Number(process.env.ENRICHMENT_ESCALATE_AT) > 0
  ? Number(process.env.ENRICHMENT_ESCALATE_AT) : 10;

/** The escalation row: a verdict + the adIDs ready to paste into the message. */
export function enrichmentEscalation(adIDs: string[]): { escalate: boolean; line: string; list: string } {
  const n = adIDs.length;
  return {
    escalate: n >= ENRICHMENT_ESCALATE_AT,
    line: n >= ENRICHMENT_ESCALATE_AT
      ? `⚠ ESCALATE to the Enrichment team — ${n} failed (threshold ${ENRICHMENT_ESCALATE_AT}); the adIDs are in the next column`
      : `  below the escalation point (${n} of ${ENRICHMENT_ESCALATE_AT}) — keep working them here`,
    list: n >= ENRICHMENT_ESCALATE_AT ? adIDs.join(", ") : "",
  };
}

export function enrichmentFailedRows(result: ParsedResult, pi: PiRow[] | null): { adID: string; state: string; group: StateGroup; readiness: string; onboarding: string; row: RawRow }[] {
  const { inScope, adIdKey, statusKey, e2Key } = result;
  const piByAd = new Map((pi ?? []).map(r => [r.adID, r]));
  const out: { adID: string; state: string; group: StateGroup; readiness: string; onboarding: string; row: RawRow }[] = [];
  const seen = new Set<string>();
  for (const row of inScope) {
    const adID = cellVal(row, adIdKey);
    if (!adID || seen.has(adID)) continue;
    seen.add(adID);
    const pr = piByAd.get(adID);
    if (isMerchantBlocked(pr)) continue;
    if (enrichmentVerdictFor(pr, e2Key ? cellVal(row, e2Key) : "") !== "Failed") continue;
    const state = cellVal(row, statusKey);
    out.push({
      adID, state, group: stateGroup(state),
      readiness: pr?.readinessEnrichmentStatus || (e2Key ? cellVal(row, e2Key) : "") || "(blank)",
      onboarding: onboardingEnrichmentStatus(pr),
      row,
    });
  }
  return out;
}

/** Display label for a brand's Webhooks readiness verdict (Shopify live check; WooCommerce skipped = N/A). */
function webhookLabel(pi?: PiRow): string {
  switch (pi?.webhookVerdict) {
    case "registered": return "Registered";
    case "missing":    return "Missing";
    case "unknown":    return "Unknown";
    case "na":         return "N/A";
    default:           return "—";   // no live run yet
  }
}

/**
 * Prioritized remediation for a brand's readiness signals — the SINGLE most
 * blocking next step to make it BA Upgrade Ready, in lifecycle order
 * (enrichment → product index → onboarding steps → config toggles). Export-derived
 * signals are authoritative; live Phase 2 data (Product Index verdict, failed /
 * missing steps) is folded in only when an index run has been done (`pi` present).
 * Returns "Ready" when every signal is green.
 */
function nextStep(args: { e2: string; bvMissing: boolean; ccMissing: boolean; pi?: PiRow }): string {
  const { e2, bvMissing, ccMissing, pi } = args;

  // Enrichment — Failed / InProgress / Missing all block readiness. InProgress is
  // transient (queued/started); Missing is genuinely not begun.
  if (e2 === "Failed")     return "Re-run EnrichmentStage2 (enrichmentCompletion)";
  if (e2 === "InProgress") return "Wait — EnrichmentStage2 in progress (queued / started)";
  if (e2 === "Missing")    return "Complete EnrichmentStage2 (not started)";

  if (pi) {
    if (pi.webhookVerdict === "missing") return "Register Webhooks (missing topics)";
    if (pi.webhookVerdict === "unknown" && !pi.webhookSkipped) return "Investigate Shopify auth — webhook status unknown (401/502)";

    if (pi.verdict === "failed")      return "Re-run ProductIndexCreation";
    if (pi.verdict === "not_reached") {
      // "Not reached" is almost always blocked by a failed upstream ProductIngestion
      // (index creation runs only after the catalog ingests). Point at the real fix.
      const ingestFail = (pi.failedSteps ?? []).find(s => /ingest/i.test(s.stepName));
      if (ingestFail) return "Fix ProductIngestion (re-auth store / catalog fetch) — blocks Product Index";
      return "Advance onboarding to ProductIndexCreation";
    }
    const missing = pi.missingRequired ?? [];
    if (missing.length)               return `Complete missing step: ${missing.join(", ")}`;
    const failed = pi.failedSteps ?? [];
    if (failed.length)                return `Fix failed step: ${failed.map(s => s.stepName).join(", ")}`;
  }

  if (bvMissing) return "Enable BrandVoice";
  if (ccMissing) return "Enable ClientConfig";

  if (pi && pi.verdict === "unknown")        return "Investigate — Product Index state unknown";

  return "Ready";
}

/** Storefront platform inferred from the adID host (myshopify.com → Shopify). */
/** adID → the platform/agent the PORTAL reported, filled by categorize(). Three platforms
 *  exist (Shopify · WooCommerce · WordPress) and only Shopify is provable from the adID, so
 *  everything else has to be read rather than guessed. */
const PLATFORM_BY_AD = new Map<string, { platform: string; agentKind: string }>();

/** "commerce" | "content" | "" — "" means the row carried no AgentKind (unknown, not commerce). */
function agentKindOf(adID: string): string {
  return PLATFORM_BY_AD.get((adID || "").trim().toLowerCase())?.agentKind ?? "";
}

/**
 * Platform for reporting — the portal's `Platform` field when the dataset carried one, else
 * the adID fallback. The rule itself is `platformLabel()` in product-index.ts, shared with
 * the Step Matrix tab and the Merchant Fixer; only the per-export registry lives here.
 */
function platformOf(adID: string): string {
  return platformLabel(adID, PLATFORM_BY_AD.get((adID || "").trim().toLowerCase())?.platform ?? "");
}

/**
 * Insert a "Platform" column (Shopify / WooCommerce) immediately after the adID
 * column — assumed to be column 0 of `aoa`, with the header in row 0.
 */
function withPlatformCol(aoa: (string | number)[][]): (string | number)[][] {
  return aoa.map((row, i) => [
    row[0],
    i === 0 ? "Platform" : platformOf(String(row[0] ?? "")),
    ...row.slice(1),
  ]);
}

function buildSheet(
  wb: XLSX.WorkBook, name: string, cols: string[], rows: RawRow[], adIdKey?: string,
): void {
  const idx = adIdKey ? cols.indexOf(adIdKey) : -1;
  // The uploaded export already carries its own Platform column, and inserting a second one
  // gave the Index sheet two identical headers (2026-09-22). Insert only when there is none.
  const hasPlatform = cols.some(c => norm(c) === "platform");
  const outCols = idx >= 0 && !hasPlatform
    ? [...cols.slice(0, idx + 1), "Platform", ...cols.slice(idx + 1)]
    : [...cols];
  const ws = XLSX.utils.aoa_to_sheet([
    outCols,
    ...rows.map(r => {
      const vals: (string | number)[] = cols.map(h => (r[h] ?? "") as string | number);
      if (idx >= 0 && !hasPlatform) vals.splice(idx + 1, 0, platformOf(cellVal(r, adIdKey!)));
      return vals;
    }),
  ]);
  ws["!cols"] = autoWidths(outCols);
  addAutoFilter(ws);
  XLSX.utils.book_append_sheet(wb, ws, name);
}

/**
 * BA Upgrade Ready — an in-scope adID is upgrade-ready when its project is
 * SHIPPED and every readiness signal is green:
 *   Status === "Shipped"             (top-level Status column)
 *   EnrichmentStage2  — not Failed, not Missing (a real completed value)
 *   IsBrandVoiceEnabled    — set
 *   IsClientConfigEnabled  — set
 *   Product Index verdict === "pass" (live Phase 2)
 *   no failed steps · no missing required steps  (live Phase 2)
 * Requires a live index run — without `pi`, nothing qualifies (returns []).
 */
/**
 * Rows whose EVERY readiness signal is green: live Product Index pass (no failed/missing
 * steps), EnrichmentStage2 Completed, and BrandVoice + ClientConfig enabled. `stateOk`
 * restricts by project Status. Shared by BA Upgrade Ready (Shipped only) and the
 * green-but-test-failed list (Shipped/Flighting). The Discussion test is NOT a gate here.
 */
function computeGreenReady(
  result: ParsedResult,
  pi: PiRow[],
  stateOk: (state: string) => boolean,
  /**
   * Trust the portal's "Fully Onboarded" rollup over the onboarding-derived error signals
   * (Product Index verdict · failed steps · missing steps). **Default OFF**, and switched on
   * only by the Test Failed surface — every other count in this workbook (BA Upgrade Ready,
   * State Readiness, the dashboards) keeps the strict gate, so nothing silently moves.
   *
   * It never relaxes the OTHER readiness surfaces: Enrichment (Readiness tab), BrandVoice
   * and ClientConfig are published independently of onboarding and still gate.
   */
  trustFullyOnboarded = false,
): RawRow[] {
  const {
    inScope, adIdKey, statusKey, e2Key,
    brandVoiceMissing, clientConfigMissing,
  } = result;

  const adSet = (rows: RawRow[]) => new Set(rows.map(r => cellVal(r, adIdKey)));
  const bvBad = adSet(brandVoiceMissing);
  const ccBad = adSet(clientConfigMissing);
  const piByAd = new Map(pi.map(r => [r.adID, r]));

  // Live Product Index readiness per adID: pass + no failed/missing steps — unless the
  // portal's own rollup says the merchant is Fully Onboarded, in which case those errors
  // belong to a superseded run and are stale (see `readOnboardingRollupStatus`).
  const piGreen = new Map<string, boolean>();
  for (const r of pi) {
    const strict = r.verdict === "pass" &&
      (r.failedSteps?.length ?? 0) === 0 &&
      (r.missingRequired?.length ?? 0) === 0;
    piGreen.set(r.adID, strict || (trustFullyOnboarded && isFullyOnboarded(r)));
  }

  return inScope.filter(row => {
    if (!stateOk(cellVal(row, statusKey))) return false;
    const adId = cellVal(row, adIdKey);
    if (!adId || bvBad.has(adId) || ccBad.has(adId)) return false;
    // Enrichment must be Completed (live Readiness-tab signal — Missing/Failed block).
    if (enrichmentVerdictFor(piByAd.get(adId), e2Key ? cellVal(row, e2Key) : "") !== "Completed") return false;
    return piGreen.get(adId) === true;
  });
}

/** First row per adID, preserving order — an export can carry an adID more than once. */
function dedupeByAdId(rows: RawRow[], adIdKey: string): RawRow[] {
  const seen = new Set<string>();
  return rows.filter(r => {
    const a = cellVal(r, adIdKey);
    if (!a || seen.has(a)) return false;
    seen.add(a);
    return true;
  });
}

// ── Clarity project gaps — ONE definition, four surfaces ─────────────────────
//
// The sheet, the Summary, the run log and GET /mcp/clarity-gaps all read this function, so
// the tab and the workbook can never disagree about who is missing a project (Domain Rule 5).

export interface ClarityGapRow {
  adID:        string;
  state:       ClarityProjectState;
  projectId:   string;
  reason:      string;
  status:      string;
  band:        string;    // P1…P5 / Unknown — the same statePriority every sheet sorts by
  inScope:     boolean;   // export main scope (state ∩ eligibility, minus blocked) — NOT a filter here
  blocked:     boolean;   // merchant-side blocked ⇒ out of scope whatever the state says
  eligibility: string;
  created:     string;
  cosmosRaw:   string;
}

export interface ClarityGapReport {
  scanned:         number;
  linked:          number;
  missing:         number;
  unknown:         number;
  missingInScope:  number;
  unknownInScope:  number;
  /** false ⇒ the whole answer is UNKNOWN: there is no CosmosMetadata column to read. */
  hasCosmosColumn: boolean;
  /**
   * The LISTED gaps: MISSING or UNKNOWN **and in the export's main scope** (state ∩
   * eligibility, minus merchant-side blocked), worst first.
   *
   * ⚠ A carved-out merchant is COUNTED (see `carvedOut*`) and NEVER listed — an out-of-scope,
   * not-eligible or blocked adID may not appear on a sheet that is not its own (the rule
   * six sheets broke in 2026-08-31, guarded by tests/export-scope.spec.ts).
   */
  rows:            ClarityGapRow[];
  /** Gaps on carved-out merchants — counted and named as a number, never as rows. */
  carvedOut:        number;
  carvedOutMissing: number;
  carvedOutUnknown: number;
}

/**
 * Every merchant in the pull whose Clarity project is MISSING or UNKNOWN.
 *
 * Scans **`allRows`**, not `inScope`: a merchant with no Clarity project has none whatever
 * state we filed them under, and the scope gate answers a different question (is this on our
 * worklist?). The scope is carried on the row as a COLUMN so the list can be filtered, never
 * as a silent cut — the same reasoning as `Merchant-Side Ingestion` covering every state.
 *
 * Nothing here excludes anybody or moves any other count.
 */
export function clarityProjectGaps(
  result: ParsedResult,
  /**
   * Merchant-side blocked? Optional — when given, the row says so, because a blocked
   * merchant is out of scope in ANY state (2026-09-21, ops) and this sheet must never
   * read as a worklist. Omitted ⇒ the flag is simply not claimed either way.
   */
  isBlocked: (adID: string) => boolean = () => false,
): ClarityGapReport {
  const { adIdKey, statusKey, cosmosKey } = result;
  const has = !!cosmosKey;
  // THE in-scope set, taken from `categorize` itself rather than re-derived: it already
  // applies state, eligibility AND safety. Re-deriving it from `exportScopeOf` alone missed
  // the SafetyCheckStatus carve-out and leaked an unsafe merchant onto this sheet.
  const inScopeAds = new Set(result.inScope.map(r => cellVal(r, adIdKey)));
  const rows: ClarityGapRow[] = [];
  let linked = 0, missing = 0, unknown = 0, missingInScope = 0, unknownInScope = 0;
  let carvedOut = 0, carvedOutMissing = 0, carvedOutUnknown = 0;

  for (const row of dedupeByAdId(result.allRows, adIdKey)) {
    const cosmos  = has ? cellVal(row, cosmosKey) : "";
    const v       = clarityProject(cosmos, has);
    if (v.state === "Linked") { linked++; continue; }
    const status  = cellVal(row, statusKey);
    const adID    = cellVal(row, adIdKey);
    const blocked = isBlocked(adID);
    const inScope = !blocked && inScopeAds.has(adID);
    if (v.state === "MISSING") { missing++; if (inScope) missingInScope++; }
    else                       { unknown++; if (inScope) unknownInScope++; }
    if (!inScope) {
      // Counted, never listed — see ClarityGapReport.rows.
      carvedOut++;
      if (v.state === "MISSING") carvedOutMissing++; else carvedOutUnknown++;
      continue;
    }
    const band = statePriority(status);
    rows.push({
      adID, blocked,
      state: v.state, projectId: v.projectId, reason: v.reason,
      status: status || "unknown — no Status in the extract",
      band: band.pri === null ? (status ? "Unknown band" : "Unknown — no Status in the extract") : `P${band.pri}`,
      inScope,
      eligibility: has ? (extractCosmosEligibility(cosmos) || "(key absent or unreadable)") : "(no CosmosMetadata column)",
      created: extractCosmosCreatedAt(cosmos),
      // The blob is carried so a verdict can be checked against its own evidence; clipped
      // because a Cosmos payload is long and writeXlsx's cell limit is not a place to land.
      cosmosRaw: cosmos.replace(/\s+/g, " ").slice(0, 400),
    });
  }
  // MISSING before UNKNOWN — one is a finding, the other is a gap in what we could read —
  // then by band, then by adID.
  rows.sort((a, b) =>
    (a.state === "MISSING" ? 0 : 1) - (b.state === "MISSING" ? 0 : 1) ||
    a.band.localeCompare(b.band) || a.adID.localeCompare(b.adID));

  return {
    scanned: linked + missing + unknown,
    linked, missing, unknown, missingInScope, unknownInScope,
    carvedOut, carvedOutMissing, carvedOutUnknown,
    hasCosmosColumn: has, rows,
  };
}

/**
 * Why a failed-test merchant is not simply retestable, most-blocking first. "" when
 * nothing blocks it (green — a real regression, retest it).
 *
 * The WooCommerce credential case is called out by name because it is categorically
 * different from every other blocker on this sheet: the catalog can never ingest until
 * the MERCHANT re-authorizes their store, so no amount of retriggering on our side moves
 * it. It is reported here but is never a retest candidate.
 */
function testFailedBlockerNote(pr: PiRow | undefined, enrV: EnrVerdict, bv: string, cc: string): string {
  const notes: string[] = [];
  // The portal's own rollup outranks the step wreckage it still carries: "Fully Onboarded"
  // means the onboarding run FINISHED, so every onboarding-derived error below belongs to a
  // superseded attempt. They are named, not hidden — an ignored error you cannot see is
  // indistinguishable from one that was never there.
  const stale = staleOnboardingErrors(pr);
  if (isFullyOnboarded(pr)) {
    if (stale.length) {
      notes.push(`Onboarding errors IGNORED — portal reports Fully Onboarded (${stale.length} stale: ${stale.slice(0, 3).join(" · ")}${stale.length > 3 ? " …" : ""})`);
    }
  } else {
    if (isClientBlocked(pr)) {
      const ing = (pr?.failedSteps ?? []).find(s => /ingest/i.test(s.stepName));
      const detail = (ing?.errorMessage || pr?.errorDetails || "").replace(/\s+/g, " ").trim();
      notes.push(`WooCommerce credentials not found — merchant re-OAuth required (NOT fixable our side)${detail ? `: ${detail}` : ""}`);
    } else {
      // The other merchant-side ingest blockers — suspended host, CDN/WAF, REST route,
      // maintenance, DNS, TLS, store gone, API auth, or a page where the API should be.
      const mb = merchantIngestBlocker(pr);
      if (mb) notes.push(`${mb.label} — ${mb.action} (NOT fixable our side)${mb.reason ? `: ${mb.reason}` : ""}`);
    }
    if (pr?.verdict === "failed")       notes.push("Product Index failed");
    else if (pr?.verdict === "not_reached" && !isMerchantBlocked(pr)) notes.push(`Product Index not reached — ${pr.statusLabel}`);
    else if (pr?.verdict === "unknown") notes.push("Product Index unknown (portal indeterminate)");
    if (pr?.onboardingFully === false)  notes.push("Onboarding not complete (portal rollup)");
  }
  // Readiness-tab signals are published independently of onboarding — a Fully Onboarded
  // verdict says nothing about them, so they always gate.
  if (enrV !== "Completed")           notes.push(`Enrichment ${enrV}`);
  if (bv === "Missing")               notes.push("BrandVoice not enabled");
  if (cc === "Missing")               notes.push("ClientConfig not enabled");
  if (pr?.testUnavailable)            notes.push(`test verdict not authoritative — ${pr.testUnavailable}`);
  return notes.join(" · ");
}

/**
 * BA-ready (every readiness gate green) split by what is still in the way — the TEST
 * (2026-10-07, ops: "only the actionable number"). On the 2026-10-07 pull all 108 ready
 * merchants had a FAILED last test: 42 on JS-disabled stores, 66 failing in 3–17 s after
 * repeated retriggers — an engineering problem nobody on ops can act on.
 *   passed      — nothing left: ACTIONABLE (upgrade)
 *   jsDisabled  — ACTIONABLE by the merchant: ask them to enable JS (Script Email)
 *   testFailing — NOT actionable here: test fails with readiness green → engineering
 *   notRun      — NOT actionable yet: no test verdict (not run / unreadable) — UNKNOWN
 * The headline shows `actionable`; the rest is shown beside it, never dropped.
 */
export type BaReadyBucket = "passed" | "jsDisabled" | "testFailing" | "notRun";
export interface BaReadySplit { passed: number; jsDisabled: number; testFailing: number; notRun: number; actionable: number }

export function baReadyBucket(pr: PiRow | undefined, row: RawRow): BaReadyBucket {
  if (pr?.testStatus === "pass") return "passed";
  if (pr?.testStatus === "fail") return jsDisabledReason(pr, row) ? "jsDisabled" : "testFailing";
  return "notRun";
}

export function baReadySplit(rows: RawRow[], piByAd: Map<string, PiRow>, adIdKey: string): BaReadySplit {
  const out: BaReadySplit = { passed: 0, jsDisabled: 0, testFailing: 0, notRun: 0, actionable: 0 };
  for (const row of rows) out[baReadyBucket(piByAd.get(cellVal(row, adIdKey)), row)]++;
  out.actionable = out.passed + out.jsDisabled;
  return out;
}

function computeBaUpgradeReady(result: ParsedResult, pi: PiRow[] | null): RawRow[] {
  if (!pi) return [];
  return computeGreenReady(result, pi, s => norm(s) === "shipped");
}

// ── Shipped (MCP) → BA upgrade: who is left, and what is holding them ──────────
//
// Every merchant in the MCP roster is BY DEFINITION not yet upgraded — upgrading to
// Brand Agent drops a merchant out of the `experience=MCP` pull entirely. So the Shipped
// count here IS "shipped and still NOT upgraded to BA", and the question that matters is
// which readiness gate each one is failing.
//
// The gates are exactly `computeGreenReady`'s, in CASCADE order: an unusable catalog
// makes everything downstream unusable, so the earliest failing gate is the one that
// actually unblocks the merchant. Each merchant is attributed to ONE primary gate (the
// counts sum to `blocked`) while `total` reports everyone failing that gate (overlapping).

const BA_GATES = ["clientBlocked", "productIndex", "enrichment", "brandVoice", "clientConfig"] as const;
type BaGate = typeof BA_GATES[number];

const BA_GATE_META: Record<BaGate, { label: string; fix: string; actionable: boolean }> = {
  clientBlocked: { label: "Merchant-side blocked (re-OAuth / storefront)", fix: "Only the merchant can clear it — re-OAuth, restore the host, allowlist our egress, expose the REST route — NOT fixable our side", actionable: false },
  productIndex:  { label: "Product Index not green",    fix: "Fix ingestion / re-run the index — nothing downstream works without a catalog", actionable: true },
  enrichment:    { label: "Enrichment not Completed",   fix: "Retrigger enrichment once the catalog is indexed", actionable: true },
  brandVoice:    { label: "BrandVoice not enabled",     fix: "Retrigger brand voice generation", actionable: true },
  clientConfig:  { label: "ClientConfig not enabled",   fix: "Enable the client config", actionable: true },
};

interface BaBlockedRow { adID: string; primary: BaGate; gates: BaGate[]; details: Record<BaGate, string> }

/** Why one Shipped merchant fails a gate — the specific reason, never just the gate name. */
function baGateDetail(gate: BaGate, pr: PiRow | undefined, enrV: EnrVerdict): string {
  switch (gate) {
    case "clientBlocked":
      return merchantBlockedReason(pr) || "Merchant-side ingest blocker";
    case "productIndex":
      if (!pr) return "not covered by the index run";
      if (pr.verdict === "failed")      return "Product Index failed";
      if (pr.verdict === "not_reached") return `Product Index not reached — ${pr.statusLabel}`;
      if (pr.verdict === "unknown")     return "Product Index unknown (portal indeterminate)";
      if (pr.verdict === "fetch_error") return "onboarding-summary fetch failed";
      if ((pr.failedSteps?.length ?? 0) > 0)
        return `${pr.failedSteps!.length} failed step(s): ${pr.failedSteps!.map(s => s.stepName).join(", ")}`;
      if ((pr.missingRequired?.length ?? 0) > 0)
        return `missing required step(s): ${pr.missingRequired!.join(", ")}`;
      return "Product Index not green";
    case "enrichment":   return `Enrichment ${enrV}`;
    case "brandVoice":   return "IsBrandVoiceEnabled not set";
    case "clientConfig": return "IsClientConfigEnabled not set";
  }
}

export interface BaUpgradeReport {
  hasRun:        boolean;
  mcpVerified:   boolean;   // false ⇒ the dataset carries no Experience column (see below)
  shippedTotal:  number;    // Status=Shipped on MCP — reconciles against the portal
  carvedOut:     number;    // Shipped but not actionable (not Safe / out-of-scope status)
  inScope:       number;    // shippedTotal − carvedOut
  notIndexed:    number;    // in scope but no PiRow — UNKNOWN, never counted ready
  readyToUpgrade: number;
  ready:         BaReadySplit;   // readyToUpgrade split by test outcome — the GUI shows `actionable`
  blocked:       number;
  blockedOurs:   number;    // blocked, primary gate is actionable by us
  blockedClient: number;    // blocked, primary gate needs the MERCHANT (re-OAuth)
  gates: { gate: BaGate; label: string; fix: string; actionable: boolean;
           primary: number; total: number; topDetail: string; sampleAdIds: string[] }[];
}

export function computeBaUpgradeReport(result: ParsedResult, pi: PiRow[] | null): BaUpgradeReport {
  const { allRows, inScope, adIdKey, statusKey, expKey, e2Key } = result;
  const isShippedRow = (r: RawRow) => norm(cellVal(r, statusKey)) === "shipped";
  // No Experience column ⇒ MCP membership is UNVERIFIABLE. Report `mcpVerified:false` and
  // let the GUI say so — silently treating an unverified population as MCP is exactly the
  // bug this guards against.
  const isMcpRow = (r: RawRow) => isMcpExperienceRow(r, expKey);

  const shipped   = dedupeByAdId(allRows.filter(r => isShippedRow(r) && isMcpRow(r)), adIdKey);
  const scoped    = dedupeByAdId(inScope.filter(r => isShippedRow(r) && isMcpRow(r)), adIdKey);
  const base: BaUpgradeReport = {
    hasRun: pi !== null, mcpVerified: !!expKey,
    shippedTotal: shipped.length, carvedOut: shipped.length - scoped.length, inScope: scoped.length,
    notIndexed: 0, readyToUpgrade: 0,
    ready: { passed: 0, jsDisabled: 0, testFailing: 0, notRun: 0, actionable: 0 }, blocked: 0, blockedOurs: 0, blockedClient: 0, gates: [],
  };
  if (!pi) return base;

  const piByAd = new Map(pi.map(r => [r.adID, r]));
  const bvBad  = new Set(result.brandVoiceMissing.map(r => cellVal(r, adIdKey)));
  const ccBad  = new Set(result.clientConfigMissing.map(r => cellVal(r, adIdKey)));

  const blockedRows: BaBlockedRow[] = [];
  for (const row of scoped) {
    const adID = cellVal(row, adIdKey);
    const pr   = piByAd.get(adID);
    if (!pr) { base.notIndexed++; continue; }   // UNKNOWN — never counted ready or blocked

    const enrV = enrichmentVerdictFor(pr, e2Key ? cellVal(row, e2Key) : "");
    const gates: BaGate[] = [];
    if (isMerchantBlocked(pr)) gates.push("clientBlocked");
    // The merchant-side blocker already explains the dead catalog — do not also bill it as
    // a Product Index failure, which would double-count the same root cause.
    else if (pr.verdict !== "pass" || (pr.failedSteps?.length ?? 0) > 0 || (pr.missingRequired?.length ?? 0) > 0)
      gates.push("productIndex");
    if (enrV !== "Completed") gates.push("enrichment");
    if (bvBad.has(adID))      gates.push("brandVoice");
    if (ccBad.has(adID))      gates.push("clientConfig");

    if (gates.length === 0) { base.readyToUpgrade++; base.ready[baReadyBucket(pr, row)]++; continue; }
    const primary = BA_GATES.find(g => gates.includes(g))!;
    // Keep the reason for EVERY failing gate, not just the primary one. A gate whose
    // merchants are all attributed elsewhere (enrichment, once the catalog is dead) still
    // has to render a reason — reading blank looks like a bug, not like a cascade.
    const details = {} as Record<BaGate, string>;
    for (const g of gates) details[g] = baGateDetail(g, pr, enrV);
    blockedRows.push({ adID, primary, gates, details });
  }
  base.ready.actionable = base.ready.passed + base.ready.jsDisabled;
  base.blocked = blockedRows.length;
  for (const r of blockedRows) {
    if (BA_GATE_META[r.primary].actionable) base.blockedOurs++; else base.blockedClient++;
  }

  base.gates = BA_GATES.map(gate => {
    const rows = blockedRows.filter(r => r.gates.includes(gate));
    // Group on the reason with the merchant's OWN adID stripped out: portal errors embed
    // it ("WooCommerce credentials not found for advertiser branded16-com"), so counting
    // raw text makes every row unique and the "most common reason" always reads ×1.
    const detailCount = new Map<string, number>();
    for (const r of rows) {
      const key = generalizeDetail(r.details[gate] ?? "", r.adID);
      if (key) detailCount.set(key, (detailCount.get(key) ?? 0) + 1);
    }
    const top = [...detailCount.entries()].sort((a, b) => b[1] - a[1])[0];
    return {
      gate, ...BA_GATE_META[gate],
      primary: blockedRows.filter(r => r.primary === gate).length,
      total:   rows.length,
      topDetail:   top ? `${top[0]}${top[1] > 1 ? ` (×${top[1]})` : ""}` : "",
      sampleAdIds: rows.slice(0, 10).map(r => r.adID),
    };
  }).filter(g => g.total > 0).sort((a, b) => b.primary - a.primary || b.total - a.total);

  return base;
}

/** Drop the merchant's own adID (and any "for advertiser <x>" tail) so reasons group. */
function generalizeDetail(detail: string, adID: string): string {
  let s = detail.replace(/\bfor advertiser\s+\S+/gi, "for advertiser <id>");
  // Substitute only a SUBSTANTIAL id, and only as a whole token. A short adID used as a
  // plain substring shreds ordinary words ("failed" → "f<id>iled" for adID "a"); adIDs
  // carry dots and dashes, so \b cannot be relied on for the boundary.
  if (adID.length >= 6) {
    const esc = adID.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    s = s.replace(new RegExp(`(^|[^A-Za-z0-9])${esc}(?![A-Za-z0-9])`, "gi"), "$1<id>");
  }
  return s.replace(/\s+/g, " ").trim();
}

/**
 * Enrichment cross-check: the Readiness tab and the ONBOARDING tab report the same
 * milestone from two different sources. `computeGreenReady` gates on Readiness
 * (enrichmentVerdictFor); this reports whether the onboarding `enrichmentCompletion`
 * step agrees. "" = agree (or no Readiness Completed to contradict); otherwise a
 * human-readable disagreement carrying BOTH values, so the row is auditable without
 * re-running the scan.
 */
function enrichmentAgreement(pr: PiRow | undefined, readinessVerdict: EnrVerdict): string {
  const ob = onboardingEnrichmentVerdict(pr);
  if (ob === "Completed") return "";
  return `disagree (Readiness=${readinessVerdict} · Onboarding=${onboardingEnrichmentStatus(pr)})`;
}

/**
 * Shipped/Flighting merchants that are green on EVERY readiness signal yet whose last
 * Discussion test FAILED — "ready except the test regressed". Split into:
 *   `retest`      — the clean actionable retest list (only the failing test blocks them).
 *   `notTestable` — carved out because the store is not testable (JS disabled): the test
 *                   harness can never run, so the "fail" is not a real regression.
 *   `enrMismatch` — carved out because the ONBOARDING tab's `enrichmentCompletion` step
 *                   does NOT read Completed even though the Readiness tab does. Enrichment
 *                   is cross-checked on both surfaces here (this list must be green on
 *                   EVERY signal), and a still-Started / Failed / absent onboarding step
 *                   means the merchant is not actually done enriching — retesting it now
 *                   would just re-fail. Kept ON the sheet with its reason, never dropped.
 * A row that is both not-testable and mismatched lands in `notTestable` (the harder
 * blocker — the test can never run there at all); the agreement column still reports it.
 * Superset of the Shipped-only `baTestFailed`, adding Flighting.
 */
function computeGreenTestFailedSplit(result: ParsedResult, pi: PiRow[] | null): { retest: RawRow[]; notTestable: RawRow[]; enrMismatch: RawRow[] } {
  if (!pi) return { retest: [], notTestable: [], enrMismatch: [] };
  const { adIdKey } = result;
  const piByAd = new Map(pi.map(r => [r.adID, r]));
  const failedGreen = computeGreenReady(result, pi, s => stateGroup(s) === "shipped_flighting")
    .filter(row => piByAd.get(cellVal(row, adIdKey))?.testStatus === "fail");
  const retest: RawRow[] = [], notTestable: RawRow[] = [], enrMismatch: RawRow[] = [];
  for (const row of failedGreen) {
    const pr = piByAd.get(cellVal(row, adIdKey));
    if (jsDisabledReason(pr, row)) { notTestable.push(row); continue; }
    // Second enrichment source (onboarding tab) must agree with the Readiness "Completed".
    if (onboardingEnrichmentVerdict(pr) !== "Completed") { enrMismatch.push(row); continue; }
    retest.push(row);
  }
  return { retest, notTestable, enrMismatch };
}

export interface JsDisabledFail { adID: string; state: string; reason: string; finishedAt: string }

/** Portal `IsJSEnabled` off the row: "false" | "true" | "" (blank / unreadable = UNKNOWN). */
export function portalJsFlag(row: RawRow | undefined): string {
  if (!row) return "";
  const k = Object.keys(row).find(h => h.replace(/[\s_]/g, "").toLowerCase() === "isjsenabled");
  const v = k ? String(row[k] ?? "").trim().toLowerCase() : "";
  return v === "false" || v === "true" ? v : "";
}

/**
 * Why a FAILED test is not testable, or "" — TWO sources (2026-10-07, ops):
 *   - the failure timeline SAYS JavaScript is disabled (`isNotTestable`), or
 *   - the portal's own `IsJSEnabled` is explicitly false on the merchant's list row.
 * The timeline alone missed every JS-off merchant whose harness failed with a generic
 * message, so the tile read 0 while the portal said otherwise. A blank / unreadable flag
 * with a silent timeline is UNKNOWN and stays a failure — never cut on a guess.
 */
export function jsDisabledReason(pr: PiRow | undefined, row: RawRow | undefined): string {
  if (!pr || pr.testStatus !== "fail") return "";
  const tl     = isNotTestable(pr) ? notTestableReason(pr) : "";
  const portal = portalJsFlag(row) === "false";
  if (portal && tl) return `Portal IsJSEnabled = false · timeline: ${tl}`;
  if (portal)       return "Portal IsJSEnabled = false";
  return tl;
}

/**
 * Test Failed merchants whose store is JS-DISABLED, across every state the Test Failed
 * population covers (in scope + the Blocked-on-Merchant merchants queried for it). The
 * harness cannot run there, so the "fail" is a test that never happened — they are OFF
 * the Test Failed sheet (2026-09-22). Off the sheet is not out of sight: the MCP tab
 * shows them by default (2026-10-07, ops) — removed, never dropped. ONE rule for the run
 * log's funnel and the tab's tile. Merchant-side blocked merchants are not counted here;
 * the funnel subtracts them first.
 */
export function testFailedJsDisabled(result: ParsedResult, pi: PiRow[], blockedPi: PiRow[] | null,
                                     stateByAd: Map<string, string>): JsDisabledFail[] {
  const inScopeIds = new Set(result.inScope.map(r => cellVal(r, result.adIdKey)).filter(Boolean));
  const rawByAd = new Map([...result.inScope, ...result.blockedOnMerchant].map(r => [cellVal(r, result.adIdKey), r]));
  const fails = [
    ...pi.filter(r => r.testStatus === "fail" && inScopeIds.has(r.adID)).map(r => ({ r, state: stateByAd.get(r.adID) || "(unknown)" })),
    ...(blockedPi ?? []).filter(r => r.testStatus === "fail").map(r => ({ r, state: "Blocked on Merchant" })),
  ];
  return fails
    .map(x => ({ ...x, why: jsDisabledReason(x.r, rawByAd.get(x.r.adID)) }))
    .filter(({ r, why }) => !isMerchantBlocked(r) && !!why)
    .map(({ r, state, why }) => ({ adID: r.adID, state, reason: why, finishedAt: r.testFinishedAt ?? "" }));
}

/**
 * Test Failed, split into the two variations ops works from.
 *
 *   **V1** — every readiness signal green AND the portal's Onboarding Status Details reports
 *            **Fully Onboarded**. Nothing is outstanding but the test, so the failure is the
 *            whole story and a retest is worth running.
 *   **V2** — everything else: readiness not green, onboarding not complete, or the portal
 *            published no onboarding verdict at all. Retesting these just re-fails.
 *
 * Two deliberate rules:
 *   - **A Fully Onboarded verdict makes the onboarding-derived errors stale**, so V1 is cut
 *     from the RELAXED green gate (`trustFullyOnboarded`). `v1ByIgnoring` reports how many
 *     merchants reach V1 only because of that, so the effect of the rule is always visible
 *     and never has to be taken on trust.
 *   - **Unknown is not Fully Onboarded.** A merchant whose payload carried no rollup verdict
 *     falls to V2 — we cannot assert a completion the portal never claimed.
 *
 * Blocked-on-Merchant rows are out of scope everywhere else and their readiness is never
 * evaluated, so they can only ever be V2 — never counted as ready.
 */
export function computeTestFailedVariations(result: ParsedResult, pi: PiRow[] | null, piBlocked: PiRow[] | null): {
  v1: string[]; v2: string[]; v1ByIgnoring: string[];
  strictGreen: Set<string>; relaxedGreen: Set<string>;
} {
  const { adIdKey } = result;
  const byAd  = new Map([...(pi ?? []), ...(piBlocked ?? [])].map(r => [r.adID, r]));
  const failed = (row: RawRow): boolean => byAd.get(cellVal(row, adIdKey))?.testStatus === "fail";
  const strictGreen  = new Set((pi ? computeGreenReady(result, pi, () => true)       : []).map(r => cellVal(r, adIdKey)));
  const relaxedGreen = new Set((pi ? computeGreenReady(result, pi, () => true, true) : []).map(r => cellVal(r, adIdKey)));

  const v1: string[] = [], v2: string[] = [], v1ByIgnoring: string[] = [];
  // JS-disabled is off V1/V2 here too — the tab's tiles must agree with the sheet.
  const testable = (row: RawRow): boolean => !jsDisabledReason(byAd.get(cellVal(row, adIdKey)), row);
  for (const row of dedupeByAdId(result.inScope.filter(failed).filter(testable), adIdKey)) {
    const adID = cellVal(row, adIdKey);
    if (relaxedGreen.has(adID) && isFullyOnboarded(byAd.get(adID))) {
      v1.push(adID);
      if (!strictGreen.has(adID)) v1ByIgnoring.push(adID);
    } else v2.push(adID);
  }
  for (const row of dedupeByAdId(result.blockedOnMerchant.filter(failed).filter(testable), adIdKey)) v2.push(cellVal(row, adIdKey));
  return { v1, v2, v1ByIgnoring, strictGreen, relaxedGreen };
}

// ── State readiness classification (all merchants — Shopify + WooCommerce) ──────

export type ShippedBucket =
  | "Test Passed"
  | "Test Failed"
  | "Test Not Run — Enrichment Failed"
  | "Test Not Run — Enrichment In Progress"
  | "Test Not Run — Missing Enrichment"
  | "Test Not Run — Enrichment Completed";

export interface StateReadinessRow {
  adID:             string;
  platform:         string;   // Shopify | WooCommerce (inferred from adID host)
  state:            string;   // project Status (Shipped / Merchant Testing / Flighting / …)
  testResult:       string;   // Pass | Fail | Not Run
  testFinishedAt:   string;   // ISO timestamp of the last test run ("" if none)
  testDuration:     string;   // last run duration "Ns" ("" if unknown)
  testSession:      string;   // last run session UUID ("" if none)
  enrichmentVerdict:string;   // Completed | Failed | InProgress | Missing
  bucket:           ShippedBucket;
  testTimeline:     string;   // failure timeline as a multi-line cell ("" unless test failed)
  testNote:         string;   // "" when the verdict is authoritative; otherwise why it is NOT
                              //   (discussion HTTP error / unreadable verdict) — such a row sits
                              //   in a "Not Run" bucket but its real outcome is unknown.
  jsDisabled:       string;   // a FAILED test on a JS-disabled store: why (jsDisabledReason), "" otherwise
}

/** Failure timeline → one multi-line Excel cell (oldest-first). "" when none. */
function formatTimeline(tl?: TimelineEntry[]): string {
  if (!tl || tl.length === 0) return "";
  return tl.map(e => `${e.timestamp} · ${e.user} · ${e.text}`).join("\n");
}

/** Shopify gate — adID hosted on *.myshopify.com (WooCommerce/WordPress excluded). */
const isShopify = isShopifyAdId;

/**
 * Scope: ALL in-scope adIDs (Shopify + WooCommerce), ALL states (Shipped, Merchant
 * Testing, Flighting, …). Each row carries its project `state`. Bucket by the discussion test outcome
 * (live, on PiRow.testStatus); when the test was never run, judge the Enrichment from
 * the LIVE Readiness-tab signal (PiRow.readinessEnrichmentStatus = /api/brands/readiness
 * → enrichmentStage2Status), falling back to the export snapshot only when the live
 * fetch returned nothing. Mapping mirrors the portal Readiness tab EXACTLY:
 *   pass                          → Test Passed
 *   fail                          → Test Failed
 *   not_run + "Completed"         → Test Not Run — Enrichment Completed
 *   not_run + "Failed"/Error      → Test Not Run — Enrichment Failed
 *   not_run + queued/started      → Test Not Run — Enrichment In Progress
 *   not_run + anything else       → Test Not Run — Missing Enrichment
 * Unlike the portal (which collapses queued/started into Missing), In Progress is
 * split out via the onboarding `enrichmentCompletion` step (PiRow.enrichmentStage2Status).
 * Requires a live run (test + readiness come from Phase 2); [] without `pi`.
 */
export function computeStateReadiness(result: ParsedResult, pi: PiRow[] | null): StateReadinessRow[] {
  if (!pi) return [];
  const { inScope, adIdKey, statusKey, e2Key } = result;

  const testByAd = new Map(pi.map(r => [r.adID, r.testStatus ?? "not_run"]));
  const piByAd   = new Map(pi.map(r => [r.adID, r]));

  const out: StateReadinessRow[] = [];
  const seen = new Set<string>();
  for (const row of inScope) {
    const adID = cellVal(row, adIdKey);
    if (!adID || seen.has(adID)) continue;   // all platforms (Shopify + WooCommerce)
    seen.add(adID);

    const state  = cellVal(row, statusKey) || "(none)";
    const test   = testByAd.get(adID) ?? "not_run";
    const pr     = piByAd.get(adID);

    // MERCHANT-SIDE BLOCKED is not fixable on our side and is treated as fully OUT OF
    // SCOPE for readiness — excluded from the State Readiness total, every bucket, the
    // donut and the State Readiness sheet. Tracked only on the dedicated
    // "Client Blocked (Re-OAuth)" / "Merchant-Side Ingestion" sheets + KPI tiles.
    if (isMerchantBlocked(pr)) continue;

    // Enrichment readiness via the shared classifier (live Readiness-tab value,
    // falling back to the export snapshot). Completed / Failed / InProgress / Missing.
    const e2Val = e2Key ? cellVal(row, e2Key) : "";
    const enrV  = enrichmentVerdictFor(pr, e2Val);

    let bucket: ShippedBucket;
    const enrichmentVerdict: string = enrV;
    if (test === "pass")      bucket = "Test Passed";
    else if (test === "fail") bucket = "Test Failed";
    else if (enrV === "Completed")  bucket = "Test Not Run — Enrichment Completed";
    else if (enrV === "Failed")     bucket = "Test Not Run — Enrichment Failed";
    else if (enrV === "InProgress") bucket = "Test Not Run — Enrichment In Progress";
    else                            bucket = "Test Not Run — Missing Enrichment";

    const testResult = test === "pass" ? "Pass" : test === "fail" ? "Fail" : "Not Run";
    out.push({
      adID, platform: platformOf(adID), state, testResult,
      testFinishedAt: pr?.testFinishedAt ?? "",
      testDuration:   pr?.testDurationSec != null ? `${pr.testDurationSec}s` : "",
      testSession:    pr?.testSession ?? "",
      enrichmentVerdict, bucket,
      testTimeline:   formatTimeline(pr?.testTimeline),
      testNote:       pr?.testUnavailable ?? "",
      jsDisabled:     jsDisabledReason(pr, row),
    });
  }
  return out;
}

// ── Green - Test Not Run — the test QUEUE (2026-10-20, ops) ──────────────────
//
// Every readiness signal green (computeGreenReady — the same gate BA Upgrade Ready and Test
// Failed read) and NO test verdict yet: the merchants a test run should be queued for. All
// in-scope states. Ordered as a work queue:
//   1 — Queue now      : verdict is a real "not run", store testable, enrichment agrees on both tabs
//   2 — Confirm first  : the verdict is UNKNOWN (Discussion unreadable / not fetched — it may
//                        have run), or the onboarding tab's enrichment step disagrees
//   3 — Not testable   : portal IsJSEnabled = false — the harness cannot run (Script Email)
// then by band (P1 first), then by enrichment completion, OLDEST first (waiting longest).
// A blank IsJSEnabled is UNKNOWN and is NOT cut (§0) — it stays in tier 1 and says so.

export type GreenNotRunTier = 1 | 2 | 3;
export interface GreenNotRunRow {
  adID: string; platform: string; state: string; pri: string; experience: string;
  tier: GreenNotRunTier; queue: string; why: string;
  greenBasis: string; testStatus: string; jsEnabled: string;
  enrichmentReadiness: string; enrichmentOnboarding: string; agreement: string;
  enrichmentAt: string; onboarding: string;
}

const GNR_QUEUE: Record<GreenNotRunTier, string> = { 1: "1 — Queue now", 2: "2 — Confirm first", 3: "3 — Not testable" };

export function greenTestNotRun(result: ParsedResult, pi: PiRow[] | null): GreenNotRunRow[] {
  if (!pi) return [];
  const { adIdKey, statusKey, e2Key, expKey } = result;
  const piByAd  = new Map(pi.map(r => [r.adID, r]));
  const strict  = new Set(computeGreenReady(result, pi, () => true).map(r => cellVal(r, adIdKey)));
  const relaxed = computeGreenReady(result, pi, () => true, true);
  const out: GreenNotRunRow[] = [];
  for (const row of dedupeByAdId(relaxed, adIdKey)) {
    const adID = cellVal(row, adIdKey);
    const pr   = piByAd.get(adID);
    if (pr?.testStatus === "pass" || pr?.testStatus === "fail") continue;
    // relaxed ⊇ strict; a relaxed-only row is green only because Fully Onboarded made its
    // onboarding errors stale — the same basis Test Failed V1 uses, named on the row.
    const state = cellVal(row, statusKey);
    const enrV  = enrichmentVerdictFor(pr, e2Key ? cellVal(row, e2Key) : "");
    const dis   = enrichmentAgreement(pr, enrV);
    const js    = portalJsFlag(row);
    const unknownVerdict = pr?.testUnavailable
      ? `UNKNOWN — ${pr.testUnavailable}`
      : pr?.testStatus === undefined ? "UNKNOWN — test status not fetched" : "";
    let tier: GreenNotRunTier = 1, why = "";
    if (js === "false")       { tier = 3; why = "Portal IsJSEnabled = false — the harness cannot run; ask the merchant to enable JS (Script Email)"; }
    else if (unknownVerdict)  { tier = 2; why = `${unknownVerdict} — it may already have run; check the Discussion before queueing`; }
    else if (dis)             { tier = 2; why = `Onboarding enrichment ${dis} — a test now may just fail`; }
    else                      { why = js ? "ready — green, never tested" : "ready — green, never tested (IsJSEnabled blank: UNKNOWN, not cut)"; }
    out.push({
      adID, platform: platformOf(adID), state: state || "(none)", pri: priorityTag(state),
      experience: expKey ? cellVal(row, expKey) : "",
      tier, queue: GNR_QUEUE[tier], why,
      greenBasis: strict.has(adID) ? "Strict — every signal green" : "Fully Onboarded — stale onboarding errors ignored",
      testStatus: unknownVerdict || "Not Run",
      jsEnabled: js || "(blank — UNKNOWN)",
      enrichmentReadiness: enrV,
      enrichmentOnboarding: onboardingEnrichmentStatus(pr),
      agreement: dis || "agree",
      enrichmentAt: enrichmentAtFor(pr),
      onboarding: onboardingRollupLabel(pr),
    });
  }
  const band = (r: GreenNotRunRow) => statePriority(r.state).pri ?? 99;
  const at   = (r: GreenNotRunRow) => { const t = Date.parse(r.enrichmentAt); return Number.isNaN(t) ? Infinity : t; };
  return out.sort((a, b) => a.tier - b.tier || band(a) - band(b) || at(a) - at(b) || a.adID.localeCompare(b.adID));
}

const SHIPPED_BUCKETS: ShippedBucket[] = [
  "Test Passed", "Test Failed",
  "Test Not Run — Enrichment Failed",
  "Test Not Run — Enrichment In Progress",
  "Test Not Run — Missing Enrichment", "Test Not Run — Enrichment Completed",
];

/** Per-bucket counts for a set of readiness rows. */
function bucketStats(rows: StateReadinessRow[]) {
  return {
    total:             rows.length,
    testPassed:        rows.filter(r => r.bucket === "Test Passed").length,
    testFailed:        rows.filter(r => r.bucket === "Test Failed").length,
    // Inside Test Failed, NOT beside it: the test never ran on these stores (JS disabled).
    testFailedJsDisabled: rows.filter(r => r.bucket === "Test Failed" && !!r.jsDisabled).length,
    notRunEnrFailed:   rows.filter(r => r.bucket === "Test Not Run — Enrichment Failed").length,
    notRunEnrInProg:   rows.filter(r => r.bucket === "Test Not Run — Enrichment In Progress").length,
    notRunEnrMissing:  rows.filter(r => r.bucket === "Test Not Run — Missing Enrichment").length,
    notRunEnrOk:       rows.filter(r => r.bucket === "Test Not Run — Enrichment Completed").length,
  };
}

/**
 * The test outcome for one population (2026-10-30, ops: "add Test Failed for Merchant Testing
 * and Processing — test not run is not a Test failed"). Same rows and buckets as State
 * Readiness; only the reading is stricter:
 *   failed            — a real failed run; the same merchants the 'Test Failed' sheet lists
 *   failedJsDisabled  — the portal says "fail" but the store has JS off: the test never RAN
 *   notRun            — no tests_finished verdict in a Discussion we read
 *   unknown           — no verdict because the Discussion could not be read: UNKNOWN, never not-run
 */
export function testOutcome(rows: StateReadinessRow[]) {
  const fail = rows.filter(r => r.bucket === "Test Failed");
  const notRun = rows.filter(r => r.testResult === "Not Run");
  return {
    total:            rows.length,
    passed:           rows.filter(r => r.bucket === "Test Passed").length,
    failed:           fail.filter(r => !r.jsDisabled).length,
    failedJsDisabled: fail.filter(r => !!r.jsDisabled).length,
    notRun:           notRun.filter(r => !r.testNote).length,
    unknown:          notRun.filter(r => !!r.testNote).length,
  };
}

/** Distinct states present, ordered with the known lifecycle first. */
function statesInOrder(rows: StateReadinessRow[]): string[] {
  const known = ["Shipped", "Flighting", "Merchant Testing", "Processing"];
  const present = Array.from(new Set(rows.map(r => r.state)));
  const head = known.filter(k => present.some(p => norm(p) === norm(k)));
  const tail = present.filter(p => !known.some(k => norm(k) === norm(p))).sort();
  return [...head.map(k => present.find(p => norm(p) === norm(k))!), ...tail];
}

/** Dashboard/summary payload: aggregate + per-state bucket counts. `all` = every
 *  in-scope merchant; `shippedFlighting` = LIVE merchants only (Shipped + Flighting) —
 *  the actionable scope for test-failed, since a test only runs once a merchant is live. */
function stateReadinessStats(rows: StateReadinessRow[]) {
  const byState: Record<string, ReturnType<typeof bucketStats>> = {};
  for (const st of statesInOrder(rows)) {
    byState[st] = bucketStats(rows.filter(r => r.state === st));
  }
  return {
    all:              bucketStats(rows),
    shippedFlighting: bucketStats(rows.filter(r => stateGroup(r.state) === "shipped_flighting")),
    byState,
  };
}

// ── FOCUS — the columns that answer each sheet's question ────────────────────
//
// 2026-09-22, ops: "each sheet has too many column … sometime bit hard to find the real
// issue". Every column was added because somebody needed it once, and the diagnostic tail
// (Step to Fix · Onboarding … · Verification · Attempt Integrity) rides on ten sheets.
//
// ⚠ NOTHING IS REMOVED. The extra columns are HIDDEN — the data is still in the file, one
// "select all → Unhide" away, and every filter still reads it. Deleting them would delete
// the evidence a verdict rests on, which is the opposite of the rule this workbook is built
// on. The Visual Summary prints how many columns each sheet shows and how many it hides, so
// a hidden column is never a silent one.
//
// A sheet absent from this map keeps ALL its columns: the default is "show everything", so a
// NEW sheet is never quietly trimmed by a list nobody updated.

/** Always visible wherever they appear — the row's identity. */
/** Enrichment Skipped sheet: worst first — a hidden failure, then a blocker, then UNKNOWN, then the benign. */
const SKIP_CHECK_ORDER: EnrichSkipCheckVerdict[] = ["STAGE FAILED", "NO CONFIG", "INDEX BLOCKED", "UNKNOWN", "NOT STARTED", "RUNNING", "COMPLETED"];
const FOCUS_ALWAYS = ["adID", "AdID", "Platform"];

/** Index sheet: the safety verdict the portal means (`safetyShown`), beside the verbatim column. */
const SAFETY_PORTAL_COL = "Safety (Portal)";

/**
 * Sheet → the columns to keep visible, plus the question the sheet answers (printed in the
 * Visual Summary's "WHERE TO LOOK" guide). A name matches a header EXACTLY or as a prefix,
 * so a header carrying a live count ("Scope — out-of-scope sweep ran: …") still matches.
 */
const FOCUS: Record<string, { asks: string; cols: string[] }> = {
  "Index": { asks: "the in-scope roster, every original column",
    cols: ["Status", "Experience", "SafetyCheckStatus", SAFETY_PORTAL_COL, "EnrichmentStage2Status", "IsBrandVoiceEnabled", "IsClientConfigEnabled"] },
  "Not Eligible (Out of Scope)": { asks: "who is out because CosmosMetadata isEligible is not Eligible",
    cols: ["Eligibility", "isEligible", "Status", "Why It Is Out of Scope"] },
  "No Clarity Project": { asks: "who has no Clarity project on the SemantIQ Overview",
    cols: ["Clarity Project", "Band", "Status", "Why"] },
  "EnrichmentStage2 Issues": { asks: "why enrichment has not completed, per merchant",
    cols: ["Not Started — Whose Side?", "Why Blocked", "Status", "EnrichmentStage2", "Rollout %", "Rollout", "Blocker Source", "Enrichment Blocker", "Enrichment Skipped", "Enrichment Tab (Stages)", "Enrichment Failure Reason", "Enrichment Only?", "Other Issues Remaining", "Step to Fix"] },
  "SemantIQ UI Mismatch": { asks: "where the SemantIQ portal shows two contradicting answers for one merchant",
    cols: ["Status", "Check", "Step", "SemantIQ shows", "…but also shows", "Latest Timestamp"] },
  "Enrichment Skipped (Discussion)": { asks: "whose manual enrichment triggers the pipeline threw away — and is the skip hiding an index block or a Stage 2/3 failure",
    cols: ["Status", "Skip Check", "Index Blocked?", "Enrichment Failure Reason", "Enrichment Stage Failure", "Skip Check — Why", "Rollout %", "Skips", "Latest Reason", "Triggers DISCARDED", "Verdict"] },
  "Resolved Since Last Run": { asks: "what the previous run had and this run no longer has — resolved, after a retrigger or not",
    cols: ["Outcome", "Issue", "Detail", "Retriggered Between Runs", "Triggers (ledger + Discussion)", "State Then", "State Now"] },
  "Product_Index_Failures_List": { asks: "whose Product Index failed, and with what error",
    cols: ["Status", "Error_Details", "Step to Fix", "Verification"] },
  "Product Index Unknown": { asks: "whose Product Index verdict could not be read",
    cols: ["Status", "Why_Unknown", "Step to Fix"] },
  "Safety Cleared Not Progressed": { asks: "we cleared their safety block — why have they not moved",
    cols: ["Priority (state band)", "State", "Clearance Verdict", "Days Since Clearance", "Whose side is it on?", "What is still holding it"] },
  "Onboarding Failures": { asks: "which onboarding step to go fix, per merchant",
    cols: ["Step to Fix", "Why It Failed", "Failed (verified)", "Merchant Status", "Verification"] },
  "Failure Rollup": { asks: "which step fails for the most merchants",
    cols: ["Step Name", "Merchants Failing (verified)", "Most Common Error", "Sample adIDs"] },
  "Shipped - Why Not BA": { asks: "a Shipped merchant has not upgraded — what is holding it",
    cols: ["Verdict — why not upgraded to BA", "Blocking Gate", "All Readiness Green", "Step Gaps", "Worst Gap", "Last Test"] },
  "Onboarding Partial / In Progress": { asks: "the portal says onboarding is Partial or In Progress — its message, and where to start unblocking",
    cols: ["Onboarding Status (portal)", "Portal Message (verbatim)", "Merchant Status", "Pri", "Look At First", "Error (verbatim)", "Owner", "Next Action"] },
  "Onboarding Ignored (Complete)": { asks: "errors ignored because the portal says onboarding completed",
    cols: ["Merchant Status", "Portal Verdict", "Ignored Onboarding Errors (named)", "Removed From"] },
  "Verification": { asks: "where the portal disagrees with itself about a failure — FALSE errors, DISPUTED claims, payloads never verified (every verdict is counted on the Summary)",
    cols: ["Step", "Verdict", "Claimed By", "Claim Text", "Attempt Integrity"] },
  "Missing Steps (Action)": { asks: "which missing step may be retriggered, and which the guardrail holds",
    cols: ["Priority (state band)", "State", "Missing Step", "Trigger Now?", "Why", "Auto-Retrigger (guardrail)", "Guardrail Reason"] },
  "Client Blocked (Re-OAuth)": { asks: "who needs the MERCHANT to re-authorize the store",
    cols: ["Status", "Product Index", "Blocker (client re-OAuth required)"] },
  "Error Catalog": { asks: "what distinct things are going wrong, and who owns each",
    cols: ["Verdict", "Blocker Kind", "Cause", "Merchants", "Occurrences", "What To Do", "Error (verbatim sample)"] },
  "Merchant-Side Ingestion": { asks: "the merchant's own worklist — blockers no engineer here can clear, and who to move to Blocked on Merchant",
    cols: ["Scope", "Band", "Status", "Recommended State Change", "Blocker Kind", "Cause", "What The Merchant Must Do", "Cause Determined?", "⚠ Also OURS"] },
  "Store Unavailable (Confirmed)": { asks: "whose storefront a BROWSER confirmed is really down — the move-to-Store-Unavailable worklist",
    cols: ["Platform", "State", "Band", "Move?", "Browser Verdict", "Why the storefront was suspected", "Browser Reason", "Probed At"] },
  // `Not Testable Reason` is no longer among the visible columns: since 2026-09-22 the
  // JS-disabled merchants are off this sheet entirely, so that cell is always blank here.
  // The column itself stays in the file (hidden) — the header is part of the layout.
  "Test Failed": { asks: "whose last test failed, and whether they are even retestable",
    cols: ["State", "Variation", "Blocker Note", "All Readiness Green", "Test Result", "Last Test At", "Testable"] },
  "Test Failed - JS Disabled": { asks: "whose test 'failed' only because the store has JavaScript OFF — never ran, nothing to fix on our side; ask the merchant to enable JS (Script Email)",
    cols: ["Platform", "State", "Experience", "JS Disabled — Source", "Why (verbatim)", "Last Test At"] },
  "Green - Test Not Run": { asks: "every readiness signal green but never tested — the test queue, in order (Queue now → Confirm first → Not testable)",
    cols: ["Queue #", "Pri", "State", "Queue", "Why", "Test Status", "Enrichment Completed At"] },
  // Deliberately NOT trimmed — every column IS the answer there: Readiness · Webhook Issues ·
  // JSON - Review (small already) · Step Matrix (the 15-step grid is the point) ·
  // Summary / Visual Summary (two columns of prose).
};

/** One sheet's header row, as strings. */
function headerRow(ws: XLSX.WorkSheet): string[] {
  const ref = ws["!ref"];
  if (!ref) return [];
  const r = XLSX.utils.decode_range(ref);
  const out: string[] = [];
  for (let c = r.s.c; c <= r.e.c; c++) {
    const cell = ws[XLSX.utils.encode_cell({ r: r.s.r, c })];
    out.push(cell && cell.v != null ? String(cell.v) : "");
  }
  return out;
}

export interface FocusReport { sheet: string; shown: number; total: number; asks: string }

/**
 * Hide every column a sheet does not need to answer its question. Returns what it did, so
 * the Visual Summary can say it in words — a hidden column nobody announces is exactly the
 * "where did that column go" problem this is meant to avoid.
 */
export function focusWorkbook(wb: XLSX.WorkBook, merges: MergeReport[] = []): FocusReport[] {
  const report: FocusReport[] = [];
  // A merged sheet shows the union of its parts' focus columns; a part with no FOCUS
  // entry keeps every one of its columns (same default as an unlisted sheet). A part with
  // ZERO rows shows none of its own (2026-12-07): its columns are blank on every row — e.g.
  // the 15 storefront-probe columns when the probe did not run. Hidden, never deleted, and
  // the guide's `↳ Kind =` line says the part has 0 rows and why.
  const mergedSpec = (m: MergeReport): { asks: string; cols: string[] } => ({
    asks: m.kinds.map(k => `${k.kind}: ${FOCUS[k.kind]?.asks ?? "every column"}`).join(" | "),
    cols: ["Kind", ...m.kinds.filter(k => k.rows > 0).flatMap(k => FOCUS[k.kind]?.cols ?? k.head)],
  });
  for (const name of wb.SheetNames) {
    const ws = wb.Sheets[name];
    if (!ws) continue;
    const m = merges.find(x => x.sheet === name);
    const spec = m ? mergedSpec(m) : FOCUS[name];
    const head = headerRow(ws);
    if (!spec) { report.push({ sheet: name, shown: head.length, total: head.length, asks: "" }); continue; }
    const keep = [...FOCUS_ALWAYS, ...spec.cols];
    const cols = (ws["!cols"] ??= []);
    let shown = 0;
    head.forEach((h, i) => {
      const visible = h !== "" && keep.some(k => h === k || h.startsWith(k));
      cols[i] = { ...(cols[i] ?? {}), hidden: !visible };
      if (visible) shown++;
    });
    report.push({ sheet: name, shown, total: head.length, asks: spec.asks });
  }
  return report;
}

// ── MERGED SHEETS — fewer tabs, nothing lost (2026-10-20, ops) ────────────────
//
// "combine the multiple sheets if that is relative, so we can have less sheets". Related
// sheets are still BUILT exactly as before — every rule that writes them is unchanged — and
// are then folded into one sheet whose first column `Kind` is the old sheet's name, so
// filtering `Kind` gives the old sheet back. Columns are the UNION of the parts' headers in
// first-seen order (a column a part never had is blank on its rows). The merged sheet sits
// where its first part was. A part with ZERO rows has no row here, so the WHERE TO LOOK guide
// prints every Kind with its count, 0 included — "written even when empty" is kept there.

export const MERGED_SHEETS: Record<string, string[]> = {
  "Product Index Issues":    ["Product_Index_Failures_List", "Product Index Unknown"],
  "Onboarding Failures":     ["Onboarding Partial / In Progress", "Onboarding Failures",
                              "Onboarding Ignored (Complete)", "Failure Rollup"],
  "Enrichment Issues":       ["EnrichmentStage2 Issues", "Enrichment Skipped (Discussion)"],
  "Portal Disagreements":    ["Verification", "SemantIQ UI Mismatch"],
  "Merchant-Side Ingestion": ["Merchant-Side Ingestion", "Client Blocked (Re-OAuth)", "Store Unavailable (Confirmed)"],
};

/**
 * Merged sheets that are ONE ROW PER MERCHANT (2026-12-07, ops: "enrichment has some
 * duplicate"). A merchant on several parts — e.g. Missing enrichment AND triggers discarded —
 * printed one row per part. Here those rows fold into one, `Kind` lists every part it came from
 * ("EnrichmentStage2 Issues + Enrichment Skipped (Discussion)"), and every part's columns are on
 * it. Folded ONLY when the shared columns agree (Status, Rollout, Enrichment Tab… come from the
 * same functions); a clash keeps both rows — one part's value never overwrites another's.
 * `readSheetPart` still gives each old sheet back exactly, in its own row order.
 */
// "Onboarding Failures" too (same day): 1,489 merchants were on both `Onboarding Partial / In
// Progress` and `Onboarding Failures`, shared columns agreeing on every one. `Failure Rollup`
// rows carry no adID and are never folded.
export const ONE_ROW_PER_MERCHANT = new Set(["Enrichment Issues", "Onboarding Failures"]);
/** Joins the part names in a folded row's `Kind`. No part name contains it. */
export const KIND_SEP = " + ";

/** Each part's adID order as built — so a folded row reads back in its part's own order. */
const PART_ORDER = new Map<string, Map<string, number>>();

/** Where an old sheet lives now — "" when it was not merged. */
export function mergedSheetOf(oldName: string): string {
  for (const [merged, parts] of Object.entries(MERGED_SHEETS)) if (parts.includes(oldName)) return merged;
  return "";
}

/** kind → its header as built (`original`) and as named in the merged sheet (`merged`). */
const PART_HEADS = new Map<string, { original: string[]; merged: string[] }>();

/**
 * A sentence about ONE part, printed on its `↳ Kind =` line of the WHERE TO LOOK guide —
 * e.g. why an empty Store Unavailable part is empty. It used to ride in a column HEADER,
 * which turned a header into a paragraph and was hidden along with the column.
 */
const KIND_NOTES = new WeakMap<XLSX.WorkBook, Map<string, string>>();
function noteKind(wb: XLSX.WorkBook, kind: string, note: string): void {
  const m = KIND_NOTES.get(wb) ?? new Map<string, string>();
  KIND_NOTES.set(wb, m);
  m.set(kind, note);
}

export interface MergeReport {
  sheet: string; kinds: { kind: string; rows: number; head: string[]; note?: string }[];
  /** Rows folded into another part's row of the same merchant (ONE_ROW_PER_MERCHANT). */
  folded: number;
}

/** Part sheets are appended under a short placeholder (`~N`) — an old name can exceed
 *  Excel's 31-char limit once prefixed, and a merged sheet may reuse a part's name. */
const STAGED = new WeakMap<XLSX.WorkBook, Map<string, string>>();
function stageSheet(wb: XLSX.WorkBook, ws: XLSX.WorkSheet, oldName: string): void {
  const m = STAGED.get(wb) ?? new Map<string, string>();
  STAGED.set(wb, m);
  const ph = `~${m.size + 1}`;
  m.set(oldName, ph);
  XLSX.utils.book_append_sheet(wb, ws, ph);
}

/**
 * Fold each MERGED_SHEETS group into one sheet. Missing parts (a sheet only an index run
 * writes) are simply absent from the group's Kind list.
 */
export function mergeWorkbookSheets(wb: XLSX.WorkBook, renames: Record<string, string> = {}): MergeReport[] {
  const report: MergeReport[] = [];
  const staged = STAGED.get(wb) ?? new Map<string, string>();
  const ph = (p: string) => staged.get(p) ?? "";
  for (const [merged, parts] of Object.entries(MERGED_SHEETS)) {
    const present = parts.filter(p => ph(p) && wb.Sheets[ph(p)]);
    if (!present.length) continue;
    const header: string[] = ["Kind"];
    const widths = new Map<string, XLSX.ColInfo>();
    const blocks: { kind: string; head: string[]; rows: unknown[][] }[] = [];
    for (const p of present) {
      const ws  = wb.Sheets[ph(p)];
      const aoa = XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, defval: "", raw: true });
      const original = (aoa[0] ?? []).map(h => String(h ?? ""));
      const head = original.map(s => renames[s] ?? s);
      PART_HEADS.set(p, { original, merged: head });
      head.forEach((h, i) => {
        if (!h) return;
        if (!header.includes(h)) header.push(h);
        if (!widths.has(h) && ws["!cols"]?.[i]) widths.set(h, { wch: ws["!cols"][i].wch });
      });
      blocks.push({ kind: p, head, rows: aoa.slice(1).filter(r => r.some(v => v !== "" && v != null)) });
    }
    // adID and Platform right after Kind — the row's identity, as on every other sheet.
    const lead = ["Kind", "adID", "Platform"].filter(h => header.includes(h));
    const cols = [...lead, ...header.filter(h => !lead.includes(h))];
    const at = new Map(cols.map((h, i) => [h, i]));
    const ai = at.get("adID");
    let out: unknown[][] = [cols];
    for (const b of blocks) {
      const order = new Map<string, number>();
      for (const r of b.rows) {
        const line: unknown[] = new Array(cols.length).fill("");
        line[0] = b.kind;
        b.head.forEach((h, i) => { if (h && at.has(h)) line[at.get(h)!] = r[i]; });
        out.push(line);
        if (ai !== undefined) { const ad = String(line[ai] ?? ""); if (!order.has(ad)) order.set(ad, order.size); }
      }
      PART_ORDER.set(b.kind, order);
    }
    let folded = 0;
    if (ONE_ROW_PER_MERCHANT.has(merged) && ai !== undefined) {
      const blank = (v: unknown) => v === "" || v == null;
      const hostOf = new Map<string, unknown[]>();
      const keep: unknown[][] = [cols];
      for (const line of out.slice(1)) {
        const ad = String(line[ai] ?? "");
        const host = ad ? hostOf.get(ad) : undefined;
        const fits = !!host
          && !String(host[0]).split(KIND_SEP).includes(String(line[0]))    // never fold a part into itself
          && line.every((v, i) => i === 0 || blank(v) || blank(host[i]) || host[i] === v);
        if (fits) {
          line.forEach((v, i) => { if (i > 0 && !blank(v)) host![i] = v; });
          host![0] = `${host![0]}${KIND_SEP}${line[0]}`;
          folded++;
          continue;
        }
        if (ad && !host) hostOf.set(ad, line);
        keep.push(line);
      }
      out = keep;
    }
    const ws = XLSX.utils.aoa_to_sheet(out as (string | number)[][]);
    ws["!cols"] = cols.map(h => h === "Kind" ? { wch: 30 } : widths.get(h) ?? { wch: 18 });
    addAutoFilter(ws);
    // Drop the staged parts; the merged sheet takes the first part's position.
    const gone = new Set(present.map(ph));
    const pos  = wb.SheetNames.findIndex(n => gone.has(n));   // earliest part
    for (const p of present) { delete wb.Sheets[ph(p)]; staged.delete(p); }
    wb.SheetNames = wb.SheetNames.filter(n => !gone.has(n));
    wb.Sheets[merged] = ws;
    wb.SheetNames.splice(Math.min(pos, wb.SheetNames.length), 0, merged);
    const notes = KIND_NOTES.get(wb);
    report.push({ sheet: merged, kinds: blocks.map(b => ({ kind: b.kind, rows: b.rows.length, head: b.head,
      ...(notes?.has(b.kind) ? { note: notes.get(b.kind)! } : {}) })), folded });
  }
  return report;
}

/**
 * An old sheet read back out of its merged sheet: the rows of that Kind, with only the
 * columns that carry data for them (plus adID). For tests and callers that still think in
 * old sheet names. Not merged ⇒ the sheet itself.
 */
export function readSheetPart(wb: XLSX.WorkBook, oldName: string): (string | number)[][] {
  const merged = mergedSheetOf(oldName);
  const ws = wb.Sheets[merged || oldName];
  if (!ws) return [];
  const aoa = XLSX.utils.sheet_to_json<(string | number)[]>(ws, { header: 1, defval: "" });
  if (!merged) return aoa;
  const [head, ...rows] = aoa;
  // A folded row (ONE_ROW_PER_MERCHANT) names every part it carries.
  const mine = rows.filter(r => String(r[0]).split(KIND_SEP).includes(oldName));
  // Back into the part's own row order — a folded row sits where its FIRST part had it. Only
  // for folding sheets: elsewhere a merchant may own several rows and the order is untouched.
  const order = ONE_ROW_PER_MERCHANT.has(merged) ? PART_ORDER.get(oldName) : undefined;
  const adAt = head.findIndex(h => String(h) === "adID");
  if (order && adAt >= 0) {
    const pos = (r: (string | number)[]) => order.get(String(r[adAt] ?? "")) ?? Number.MAX_SAFE_INTEGER;
    mine.sort((a, b) => pos(a) - pos(b));
  }
  // The part's own header, as it was built — recorded at merge time (in-process).
  const own = PART_HEADS.get(oldName);
  if (!own) return [head.slice(1), ...mine.map(r => r.slice(1))];
  const at = new Map(head.map((h, i) => [String(h), i]));
  return [own.original, ...mine.map(r => own.merged.map(h => (at.has(h) ? r[at.get(h)!] : "")))];
}

/** `readSheetPart` as a worksheet; the sheet itself when the name was not merged. */
export function partSheet(wb: XLSX.WorkBook, name: string): XLSX.WorkSheet {
  return mergedSheetOf(name) ? XLSX.utils.aoa_to_sheet(readSheetPart(wb, name)) : wb.Sheets[name];
}

/** Exported for the unit tests — the workbook is where a column misalignment shows up. */
// ── Step Matrix — ONE ROW PER MERCHANT, ONE COLUMN PER STEP ───────────────────
// The list-building sheet. Every step is its own column carrying one short, uniform
// value, so a single AutoFilter dropdown ("Product Ingestion = Failed") gives the exact
// adID list to copy out. The row-per-gap "Step Gaps" sheet keeps the error text; this
// one deliberately carries none, because a wall of prose is what makes a sheet hard to
// filter and paste from. ONE builder, read by the full export and the retrigger-only
// export (2026-10-16), so the two grids cannot drift; the CALLER picks the population.
//
// Cell values are a CLOSED SET, so each is one dropdown entry:
//   Success · Success (N/A) · Failed · Skipped · MISSING · (no status) · n/a (Shopify only)
//   · n/a (content agent)
const MX_NA = "n/a (Shopify only)";
const MX_NA_CONTENT = "n/a (content agent)";
function matrixCell(r: PiRow, e: typeof EXPECTED_STEPS[number], isShopify: boolean, isContent = false): string {
  if (e.shopifyOnly && !isShopify) return MX_NA;      // absent by design, not a gap
  if (e.commerceOnly && isContent) return MX_NA_CONTENT;   // 2-step content pipeline
  const s = (r.allSteps ?? []).find(x => stepMatches(e, x.stepName, x.stepName));
  if (!s) return "MISSING";
  const st = (s.status || "").trim();
  if (/fail|error/i.test(st))  return "Failed";
  if (isSkippedStatus(st))     return "Skipped";
  if (!st)                     return "(no status)";
  // The user's "N/A" — the portal shows a blank Time Elapsed. Split from a plain
  // Success so it can be filtered on its own without dragging in healthy rows.
  return s.elapsedSec == null ? "Success (N/A)" : "Success";
}

/** The Step Matrix rows (header first, worst first), BEFORE `withPlatformCol`. */
function stepMatrixAoa(
  merchants: PiRow[], stateOf: (adID: string) => string,
  gapByAd: Map<string, StepGap[] | undefined>, fleetWideSet: Set<string>,
): (string | number)[][] {
  const nOf = (g: StepGap[] | undefined, k: StepGap["kind"]) => (g ?? []).filter(x => x.kind === k).length;
  // `Portal Missing Steps` is a DIFFERENT source from the MISSING cells beside it: it is
  // the portal's own `onboardingOverallStatus.missingSteps` rollup, while a MISSING cell
  // means the step has no row in the step table vs EXPECTED_STEPS. They can disagree, and
  // that disagreement is worth seeing.
  const head: (string | number)[] = [
    "adID", "State", "Failed", "Missing", "Skipped", "N/A", "Total Gaps", "Portal Missing Steps",
    // The "anything missing EXCEPT enrichment?" answer for EVERY state (2026-09-22, ops). Same
    // two exclusions: enrichment (Missing before Live is by design) and a step MISSING for the
    // whole run (a stale expectation — see fleetWideMissingSteps).
    "Missing excl. Enrichment", "Missing excl. Enrichment (named)",
    ...EXPECTED_STEPS.map(e => e.label),
  ];
  const body = merchants.map(r => {
    const g = gapByAd.get(r.adID);
    const isShopify = /shopify/i.test(platformOf(r.adID));
    const isContent = /^\s*content\s*$/i.test(agentKindOf(r.adID)) || /wordpress/i.test(platformOf(r.adID));
    const real = missingStepsExcludingEnrichment(g, fleetWideSet) ?? [];
    return [
      r.adID, stateOf(r.adID),
      nOf(g, "failed"), nOf(g, "missing"), nOf(g, "skipped"),
      nOf(g, "na_timing") + nOf(g, "no_status"), (g ?? []).length,
      (r.missingRequired ?? []).join(", "),
      real.length, real.map(x => x.step).join(" · "),
      ...EXPECTED_STEPS.map(e => matrixCell(r, e, isShopify, isContent)),
    ] as (string | number)[];
  });
  // Worst first, so the merchants worth copying are already at the top before any filter.
  // A missing step that is NOT enrichment and NOT fleet-wide first — it is the only MISSING
  // on this grid that is neither by design nor a stale expectation. Then failed, missing,
  // total gaps, adID.
  body.sort((a, b) =>
    (Number(b[8]) > 0 ? 1 : 0) - (Number(a[8]) > 0 ? 1 : 0) ||
    Number(b[2]) - Number(a[2]) || Number(b[3]) - Number(a[3]) ||
    Number(b[6]) - Number(a[6]) || String(a[0]).localeCompare(String(b[0])));
  return [head, ...body];
}

function appendStepMatrixSheet(wb: XLSX.WorkBook, aoa: (string | number)[][]): void {
  const ws = XLSX.utils.aoa_to_sheet(withPlatformCol(aoa));
  ws["!cols"] = [{ wch: 42 }, { wch: 12 }, { wch: 18 }, { wch: 9 }, { wch: 9 }, { wch: 9 },
                 { wch: 9 }, { wch: 11 }, { wch: 40 }, { wch: 22 }, { wch: 46 },
                 ...EXPECTED_STEPS.map(() => ({ wch: 20 }))];
  // Freeze the adID + count block so the step columns stay identifiable while scrolling
  // right through 15 of them. 11 columns precede them after withPlatformCol inserts Platform.
  ws["!freeze"] = { xSplit: 11, ySplit: 1 };
  ws["!panes"]  = [{ state: "frozen", xSplit: 11, ySplit: 1, topLeftCell: "L2", activePane: "bottomRight" }];
  addAutoFilter(ws);
  XLSX.utils.book_append_sheet(wb, ws, "Step Matrix");
}

// ── Onboarding Partial / In Progress (2026-10-20, ops) ───────────────────────
// "easily check if onboarding message appeared as partial onboarding, so I can investigate
// how to unblock them — only Partial or In Progress". `onboardingProgress()` is the rule;
// Fully Onboarded and UNKNOWN (no rollup verdict) are not listed. A merchant with NO failed
// step is listed too — a partial onboarding with nothing failed is exactly the hard one.
// One row per merchant: the portal's message verbatim, then where to start, earliest failure
// first (later ones are cascades). ONE builder, read by the full export and the
// retrigger-only (Waitlisted) export. `stateOf` returns undefined for a merchant that is not
// in this population — it is not listed. The CALLER picks the population.
function onboardingProgressAoa(pis: PiRow[], stateOf: (adID: string) => string | undefined):
    { aoa: (string | number)[][]; partial: number; inProgress: number } {
  const ppAoa: (string | number)[][] = [[
    "adID", "Onboarding Status (portal)", "Portal Message (verbatim)", "Merchant Status", "Pri",
    "Look At First", "Error (verbatim)", "Owner (hint — confirm before escalating)", "Next Action",
    "Failed Steps", "Missing Steps", "Skipped Steps", "Onboarding Start Time", "Onboarding Tab (all steps)",
  ]];
  const pp = pis
    .map(r => ({ r, kind: onboardingProgress(r) }))
    .filter((x): x is { r: PiRow; kind: "Partial" | "In Progress" } => !!x.kind && stateOf(x.r.adID) !== undefined)
    .sort((a, b) =>
      (statePriority(stateOf(a.r.adID) ?? "").pri ?? 99) - (statePriority(stateOf(b.r.adID) ?? "").pri ?? 99)
      || a.kind.localeCompare(b.kind) || a.r.adID.localeCompare(b.r.adID));
  for (const { r, kind } of pp) {
    const first = primaryFailedStep(r);
    const miss  = r.missingRequired ?? [];
    const err   = (first?.errorMessage ?? "").replace(/\s+/g, " ").trim();
    const look  = first ? `FAILED: ${first.stepName}` : miss.length ? `MISSING: ${miss[0]}` : "No failed or missing step — read the message";
    const cls   = first ? classifyBlocker(first.stepName, err) : undefined;
    const state = stateOf(r.adID) ?? "";
    ppAoa.push([
      r.adID, kind, r.onboardingStatusDetail || "(no message text — portal flag only)", state, priorityTag(state),
      look, err || (first ? first.status : ""),
      cls?.owner ?? "", cls?.action ?? (miss.length ? "Step never ran — see Missing Steps (Action) for whether it may be retriggered" : ""),
      (r.failedSteps ?? []).map(stepTabLine).join("\n"),
      miss.join("\n"),
      (r.skippedSteps ?? []).map(stepTabLine).join("\n"),
      fmtPortalTs(r.onboardingStartAt) || "N/A",
      onboardingTabView(r),
    ]);
  }
  return { aoa: withPlatformCol(ppAoa),
           partial: pp.filter(x => x.kind === "Partial").length,
           inProgress: pp.filter(x => x.kind === "In Progress").length };
}
const ONB_PROGRESS_WIDTHS: XLSX.ColInfo[] = [{ wch: 42 }, { wch: 12 }, { wch: 14 }, { wch: 80 }, { wch: 16 }, { wch: 6 }, { wch: 36 }, { wch: 80 },
                       { wch: 30 }, { wch: 50 }, { wch: 60 }, { wch: 40 }, { wch: 40 }, { wch: 22 }, { wch: 90 }];

// ── Readiness + Safety Check for the retrigger-only export (2026-10-22, ops) ─────
// "track the readiness to see which steps failed … another sheet for safety check — I need
// to retrigger the Safety Check: Not Run specifically". One row per in-scope merchant on each.
//
// Safety reads `safetyRunState()` — THE rule the Merchant Fixer's write path reads. A live
// pull records whether readiness was READ (`ReadinessRead`); with no such column (an uploaded
// file) a non-blank cell counts as read and a literal "Not Run" is the portal's null.
// Blank + unread is UNKNOWN: never Not Run, never a retrigger (§0).

/** A row's own column, matched case/space-insensitively — "" when absent. */
function rawCol(row: RawRow | undefined, name: string): string | undefined {
  if (!row) return undefined;
  const want = name.replace(/[\s_]/g, "").toLowerCase();
  const k = Object.keys(row).find(h => h.replace(/[\s_]/g, "").toLowerCase() === want);
  return k === undefined ? undefined : String(row[k] ?? "").trim();
}

export interface RetriggerReadiness {
  readinessAoa: (string | number)[][];
  total: number; notGreen: number; bySignal: string;
  safetyNotRun: number; safetyUnknown: number; safetyRan: number; safetyVerdicts: string;
}

export function retriggerReadiness(result: ParsedResult, pi: PiRow[] | null, now = Date.now()): RetriggerReadiness {
  const { adIdKey, statusKey, expKey, safetyKey, e2Key, bvKey, ccKey, cosmosKey } = result;
  const piByAd = new Map((pi ?? []).map(r => [r.adID, r]));
  const hist   = retriggerHistory(now);
  // The portal's ATS override outranks the raw column — the chip reads "Cleared".
  const atsCleared = (r: RawRow) => !!cosmosKey && safetyOverrideOf(cellVal(r, cosmosKey)).state === "found";
  const rows   = dedupeByAdId(result.inScope, adIdKey);
  const expOf  = (r: RawRow) => expKey ? (cellVal(r, expKey) || "(blank)") : "UNKNOWN — no Experience column";

  const readOf = (r: RawRow): boolean => {
    const flag = rawCol(r, "ReadinessRead");
    if (flag === "Yes") return true;
    if (flag === "No")  return false;
    // No flag (uploaded file / older pull): a value in the cell proves something was read.
    return !!(safetyKey && cellVal(r, safetyKey));
  };
  const safetyStatus = (r: RawRow) => {
    const v = safetyKey ? cellVal(r, safetyKey) : "";
    return /^not ?run$/i.test(v) ? "" : v;
  };

  type Sig = { name: string; value: string; green: boolean | null };   // null = UNKNOWN
  const signals = (r: RawRow, pr: PiRow | undefined): Sig[] => {
    const read = readOf(r);
    const sr   = safetyRunState(safetyStatus(r), read);
    const st   = safetyStatus(r);
    const enr  = enrichmentVerdictFor(pr, e2Key ? cellVal(r, e2Key) : "");
    const flag = (key: string, label: string): Sig => !key
      ? { name: label, value: "UNKNOWN — no column", green: null }
      : !read
      ? { name: label, value: "UNKNOWN — readiness not read", green: null }
      : !isEmpty(cellVal(r, key)) ? { name: label, value: "Enabled", green: true } : { name: label, value: "Missing", green: false };
    return [
      atsCleared(r) ? { name: "Safety", green: true, value: safetyShown(st, cellVal(r, cosmosKey)) }
      : { name: "Safety", green: sr === "unknown" ? null : sr === "ran" ? /^safe$/i.test(st) : false,
        value: sr === "unknown" ? "UNKNOWN — readiness not read" : sr === "not_run" ? "Not Run" : st },
      { name: "Enrichment Stage 2", value: enr, green: enr === "Completed" },
      flag(bvKey, "Brand Voice"),
      flag(ccKey, "Client Config"),
      pr ? { name: "Product Index", value: pr.statusLabel || pr.verdict, green: pr.verdict === "pass" }
         : { name: "Product Index", value: "UNKNOWN — not indexed", green: null },
      !pr ? { name: "Webhooks", value: "UNKNOWN — not indexed", green: null }
        : pr.webhookVerdict === "na" ? { name: "Webhooks", value: "N/A (non-Shopify)", green: true }
        : { name: "Webhooks", value: pr.webhookVerdict === "registered" ? "Registered" : pr.webhookVerdict === "missing" ? "Missing" : pr.webhookSkipped ? "UNKNOWN — NOT CHECKED (skipped)" : "UNKNOWN",
            green: pr.webhookVerdict === "registered" ? true : pr.webhookVerdict === "missing" ? false : null },
    ];
  };

  const rHead = ["adID", "Platform", "Experience", "State", "Not Green", "Signals Not Green",
                 "Safety", "Enrichment Stage 2", "Brand Voice", "Client Config", "Product Index", "Webhooks",
                 "Onboarding Failed Steps (earliest first)", "Onboarding Missing Steps",
                 // Safety Check folded in (2026-12-02): YES only for a real Not Run (safetyRunState).
                 "Safety Retrigger?", "Safety — Why", "Safety Checked At", "Readiness Read", "Last Safety Retrigger (hub ledger)", "Times"];
  const rBody: { bad: number; unk: number; line: (string | number)[] }[] = [];
  const sigCount = new Map<string, number>();
  let notRun = 0, unknown = 0, ran = 0;
  const verdicts = new Map<string, number>();

  for (const r of rows) {
    const adID = cellVal(r, adIdKey);
    const pr   = piByAd.get(adID);
    const sg   = signals(r, pr);
    const bad  = sg.filter(s => s.green === false);
    const unk  = sg.filter(s => s.green === null);
    for (const s of bad) sigCount.set(s.name, (sigCount.get(s.name) ?? 0) + 1);
    const failed = [...(pr?.failedSteps ?? [])];
    const first  = primaryFailedStep(pr);
    if (first) failed.sort((a, b) => (a === first ? -1 : b === first ? 1 : 0));
    const v = (n: string) => sg.find(s => s.name === n)!.value;
    const read = readOf(r);
    const st   = safetyStatus(r);
    const sr   = safetyRunState(st, read);
    const h    = hist.forAction(adID, "safety");
    if (sr === "not_run") notRun++; else if (sr === "unknown") unknown++; else { ran++; verdicts.set(st, (verdicts.get(st) ?? 0) + 1); }
    rBody.push({ bad: bad.length, unk: unk.length, line: [
      adID, platformOf(adID), expOf(r), cellVal(r, statusKey),
      bad.length + (unk.length ? ` (+${unk.length} UNKNOWN)` : ""),
      [...bad.map(s => `${s.name}: ${s.value}`), ...unk.map(s => `${s.name}: UNKNOWN`)].join(" · ") || "all green",
      v("Safety"), v("Enrichment Stage 2"), v("Brand Voice"), v("Client Config"), v("Product Index"), v("Webhooks"),
      pr ? failed.map(s => `${s.stepName}${s.errorMessage ? ` — ${s.errorMessage.replace(/\s+/g, " ").slice(0, 160)}` : ""}`).join("\n") : "UNKNOWN — not indexed",
      pr ? (pr.missingRequired ?? []).join(", ") : "UNKNOWN — not indexed",
      sr === "not_run" ? "YES — Not Run" : sr === "unknown" ? "NO — UNKNOWN" : "NO — check ran",
      sr === "not_run"
        ? (h.last ? `Not Run, though the hub retriggered it ${h.hoursAgo}h ago — the fixer's cooldown decides if it fires again` : "Safety Check: Not Run — the check has never been evaluated")
        : sr === "unknown" ? "Readiness was not read on this pull — Not Run cannot be told from a failed read, so it is never retriggered"
        : `Already evaluated (${st}) — re-running it is not the gap`,
      fmtPortalTs(rawCol(r, "SafetyCheckAt") ?? "") || rawCol(r, "SafetyCheckAt") || "",
      rawCol(r, "ReadinessRead") || (read ? "Yes (value present)" : "UNKNOWN"),
      h.last ? fmtPortalTs(h.last) || h.last : "(no record)", h.count,
    ]});
  }
  rBody.sort((a, b) => b.bad - a.bad || b.unk - a.unk || String(a.line[0]).localeCompare(String(b.line[0])));
  return {
    readinessAoa: [rHead, ...rBody.map(x => x.line)],
    total: rows.length, notGreen: rBody.filter(x => x.bad > 0).length,
    bySignal: [...sigCount].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(" · ") || "—",
    safetyNotRun: notRun, safetyUnknown: unknown, safetyRan: ran,
    safetyVerdicts: [...verdicts].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(" · ") || "—",
  };
}

// ── Real Unsafe (2026-10-23, ops) ───────────────────────────────────────────────
//
// The SemantIQ brands export prints `SafetyCheckStatus = Unsafe` for merchants the portal
// shows as "Safety Check: Cleared (ATS override)" — the override lives in
// `CosmosMetadata.safetyOverride` and the export never applies it. The REAL unsafe list is
// the merchants still Unsafe with NO override, OUTSIDE Blocked on Safety (the ones that
// escaped the state they belong in). `realUnsafeKind()` (product-index.ts) is THE rule;
// this function is its one caller over a dataset, read by the sheet, the MCP tab tile,
// `GET /mcp/real-unsafe` and the day-over-day snapshot.
//
// It scans `allRows` — EVERY state of the pull, in scope or not: an Unsafe merchant sitting
// in Waitlisted or Processing is exactly what the list is for, and the safety gate is what
// would otherwise have hidden it.

export interface RealUnsafeRow {
  adID: string; platform: string; experience: string; state: string; band: string;
  kind: RealUnsafeKind; safetyStatus: string; safetyCheckAt: string; portalShows: string;
  eligibility: string; override: SafetyOverride;
  /** Discussion check for a status repair: "Read — no repair" · "UNREAD — …" · "not checked". */
  discussion: string;
  /** The repair comment (user · at · text) when found, else "". */
  repair: string;
}
export interface RealUnsafeReport {
  rows: RealUnsafeRow[];
  real: RealUnsafeRow[]; cleared: RealUnsafeRow[]; unknown: RealUnsafeRow[];
  /** Cleared by a Discussion status repair out of Blocked on Safety (`safetyRepairOf`). */
  repaired: RealUnsafeRow[];
  /** Readiness Unsafe but CosmosMetadata status = Onboarded — SAFE; any state, Blocked on Safety included. */
  cosmosOnboarded: RealUnsafeRow[];
  /** Unsafe merchants already IN Blocked on Safety — counted, not listed. */
  inBlockedOnSafety: number;
  /** No SafetyCheckStatus column at all ⇒ the whole answer is UNKNOWN. */
  noSafetyColumn: boolean;
  noCosmosColumn: boolean;
  byState: { state: string; real: number; cleared: number; unknown: number; repaired: number }[];
}

const RU_RANK: Record<RealUnsafeKind, number> = { real_unsafe: 0, override_unknown: 1, cosmos_onboarded: 2, ats_cleared: 3, repair_cleared: 4 };
export const RU_KIND_LABEL: Record<RealUnsafeKind, string> = {
  real_unsafe:      "REAL UNSAFE — no ATS override",
  override_unknown: "UNKNOWN — override unreadable (CosmosMetadata)",
  ats_cleared:      "Cleared (ATS override) — export says Unsafe",
  repair_cleared:   "Cleared by status repair (Discussion) — export says Unsafe",
  cosmos_onboarded: "SAFE — Cosmos status Onboarded, readiness says Unsafe",
};

export function realUnsafeRows(result: ParsedResult): RealUnsafeReport {
  const { adIdKey, statusKey, expKey, safetyKey, cosmosKey } = result;
  const rows: RealUnsafeRow[] = [];
  let inBlockedOnSafety = 0;
  const empty = { real: [], cleared: [], unknown: [], repaired: [], cosmosOnboarded: [], inBlockedOnSafety: 0, byState: [] };
  if (!safetyKey) return { rows, ...empty, noSafetyColumn: true, noCosmosColumn: !cosmosKey };
  for (const r of dedupeByAdId(result.allRows, adIdKey)) {
    const st = cellVal(r, statusKey), sf = cellVal(r, safetyKey);
    const cosmos = cosmosKey ? cellVal(r, cosmosKey) : undefined;
    const repRead = rawCol(r, "SafetyRepairRead");
    const repair  = rawCol(r, "SafetyRepair") ?? "";
    const kind = realUnsafeKind(st, sf, cosmos, !!repair);
    // Unsafe in Blocked on Safety: where they belong — counted, not listed. Unless Cosmos says
    // Onboarded (`cosmos_onboarded`): then the SemantIQ state is stale and the row is listed.
    if (!kind) { if (/^unsafe$/i.test(sf.trim()) && /^blocked\s*on\s*safety$/i.test(st.trim())) inBlockedOnSafety++; continue; }
    const discussion = repair ? "Read — status repair found"
      : repRead === "Yes" ? "Read — no status repair"
      : repRead === "No"  ? "UNREAD — status repair NOT checked"
      : "not checked (no Discussion read for this dataset)";
    const ov = safetyOverrideOf(cosmos);
    const adID = cellVal(r, adIdKey);
    rows.push({
      adID, platform: platformOf(adID),
      experience: expKey ? (cellVal(r, expKey) || "(blank)") : "UNKNOWN — no Experience column",
      state: st, band: priorityTag(st), kind, safetyStatus: sf,
      safetyCheckAt: rawCol(r, "SafetyCheckAt") ?? "",
      portalShows: portalSafetyLabel(sf, ov),
      eligibility: cosmosKey ? eligibilityBucket(extractCosmosEligibility(cellVal(r, cosmosKey))) : "Unknown",
      override: ov, discussion, repair,
    });
  }
  rows.sort((a, b) => RU_RANK[a.kind] - RU_RANK[b.kind]
    || (statePriority(a.state).pri ?? 99) - (statePriority(b.state).pri ?? 99) || a.adID.localeCompare(b.adID));
  const by = new Map<string, { state: string; real: number; cleared: number; unknown: number; repaired: number }>();
  for (const x of rows) {
    const e = by.get(x.state) ?? { state: x.state || "(blank)", real: 0, cleared: 0, unknown: 0, repaired: 0 };
    if (x.kind === "real_unsafe") e.real++; else if (x.kind === "ats_cleared") e.cleared++;
    else if (x.kind === "repair_cleared" || x.kind === "cosmos_onboarded") e.repaired++; else e.unknown++;
    by.set(x.state, e);
  }
  return {
    rows,
    real:    rows.filter(x => x.kind === "real_unsafe"),
    cleared: rows.filter(x => x.kind === "ats_cleared"),
    unknown: rows.filter(x => x.kind === "override_unknown"),
    repaired: rows.filter(x => x.kind === "repair_cleared"),
    cosmosOnboarded: rows.filter(x => x.kind === "cosmos_onboarded"),
    inBlockedOnSafety, noSafetyColumn: false, noCosmosColumn: !cosmosKey,
    byState: [...by.values()].sort((a, b) => (statePriority(a.state).pri ?? 99) - (statePriority(b.state).pri ?? 99)),
  };
}

/** The `Real Unsafe` sheet — written even when EMPTY, its header says which empty it is. */
function appendRealUnsafeSheet(wb: XLSX.WorkBook, rep: RealUnsafeReport, delta?: { baselineDay: string | null; newIds: string[] | null }): void {
  const isNew = new Set(delta?.newIds ?? []);
  const note = rep.noSafetyColumn
    ? "UNKNOWN — this dataset has no SafetyCheckStatus column; nobody can be called unsafe or safe from it."
    : `${rep.real.length} REAL unsafe (Unsafe, no ATS override, NOT in Blocked on Safety) · ${rep.unknown.length} override UNKNOWN · `
      + `${rep.cleared.length} export-Unsafe but portal-Cleared (ATS override) · ${rep.repaired.length} cleared by status repair (Discussion) · ${rep.cosmosOnboarded.length} SAFE by Cosmos status Onboarded · `
      + `${rep.inBlockedOnSafety} Unsafe already in Blocked on Safety (not listed)`
      + (rep.real.some(x => x.discussion.startsWith("UNREAD")) ? ` · ⚠ ${rep.real.filter(x => x.discussion.startsWith("UNREAD")).length} real with Discussion UNREAD` : "")
      + (rep.noCosmosColumn ? " · ⚠ no CosmosMetadata column — every override is UNKNOWN" : "");
  const since = !delta ? "" : delta.baselineDay ? `vs ${delta.baselineDay}` : "no baseline — UNKNOWN";
  const head = ["adID", "Platform", "Experience", "State", "Pri", "Kind", "New since last day?",
                "SafetyCheckStatus (export)", "Portal shows", "Safety Checked At", "Eligibility",
                "Override by", "Override at", "Override reasonCode", "Override reason", "Override ID",
                "Discussion (status repair)", "Status repair comment"];
  const ws = XLSX.utils.aoa_to_sheet([
    [`REAL UNSAFE — ${note}`],
    ["Rule: CosmosMetadata.safetyOverride (an object) = the portal's 'Cleared (ATS override)', and it outranks SafetyCheckStatus. CosmosMetadata status = Onboarded ⇒ SAFE (listed even in Blocked on Safety — the state is stale). A Discussion status repair out of Blocked on Safety ⇒ cleared. Scanned: EVERY state of this pull."],
    head,
    ...rep.rows.map(x => [
      x.adID, x.platform, x.experience, x.state, x.band, RU_KIND_LABEL[x.kind],
      x.kind !== "real_unsafe" ? "" : !delta ? "" : delta.baselineDay ? (isNew.has(x.adID) ? "NEW" : "carried") : "UNKNOWN",
      x.safetyStatus, x.portalShows, fmtPortalTs(x.safetyCheckAt) || x.safetyCheckAt, x.eligibility,
      x.override.by, fmtPortalTs(x.override.at) || x.override.at, x.override.reasonCode, x.override.reason, x.override.overrideId,
      x.discussion, x.repair,
    ]),
  ]);
  if (since) XLSX.utils.sheet_add_aoa(ws, [[`Day-over-day: ${since}`]], { origin: { r: 1, c: 6 } });
  ws["!cols"] = [{ wch: 42 }, { wch: 12 }, { wch: 12 }, { wch: 16 }, { wch: 8 }, { wch: 44 }, { wch: 16 },
                 { wch: 18 }, { wch: 28 }, { wch: 22 }, { wch: 14 }, { wch: 30 }, { wch: 22 }, { wch: 26 }, { wch: 70 }, { wch: 40 },
                 { wch: 30 }, { wch: 90 }];
  if (ws["!ref"]) {
    const rg = XLSX.utils.decode_range(ws["!ref"]);
    ws["!autofilter"] = { ref: XLSX.utils.encode_range({ s: { r: 2, c: 0 }, e: rg.e }) };
  }
  XLSX.utils.book_append_sheet(wb, ws, "Real Unsafe");
}

/**
 * Not Eligible · Safe · Cosmos Onboarded (2026-11-04, ops) — merchants whose CosmosMetadata
 * `isEligible` is NOT Eligible although they are Safe and Cosmos `status` already reads
 * Onboarded / Onboarding: the eligibility flag looks stale. Scans EVERY state of the pull
 * (Waitlisted has no eligibility gate, so `notEligible` alone would miss it) — a deliberate
 * carve-out lister like `Not Eligible (Out of Scope)`. Safe = SafetyCheckStatus Safe, or
 * Unsafe with an ATS override found (the portal's own verdict, §7e); an unreadable override
 * is never Safe. Listed: Not Eligible, then In Progress. Eligibility Unknown is COUNTED,
 * never listed — UNKNOWN is not "not eligible".
 */
export interface NotEligibleSafeRow {
  adID: string; platform: string; experience: string; state: string; band: string;
  eligibility: EligibilityBucket; isEligibleRaw: string; cosmosStatus: string; safety: string; portalShows: string;
}
export interface NotEligibleSafeReport {
  rows: NotEligibleSafeRow[];
  /** Safe + Cosmos Onboarded/Onboarding, but isEligible could not be read — counted, not listed. */
  eligibilityUnknown: number;
  noCosmosColumn: boolean;
  noSafetyColumn: boolean;
}
const NES_COSMOS_RE = /^onboard(ed|ing)$/i;
export function notEligibleSafeOnboardedRows(result: ParsedResult): NotEligibleSafeReport {
  const { adIdKey, statusKey, expKey, safetyKey, cosmosKey } = result;
  const rows: NotEligibleSafeRow[] = [];
  let eligibilityUnknown = 0;
  if (!cosmosKey || !safetyKey) return { rows, eligibilityUnknown, noCosmosColumn: !cosmosKey, noSafetyColumn: !safetyKey };
  for (const r of dedupeByAdId(result.allRows, adIdKey)) {
    const cosmos = cellVal(r, cosmosKey);
    const cosmosStatus = extractCosmosStatus(cosmos).trim();
    if (!NES_COSMOS_RE.test(cosmosStatus)) continue;
    const sf = cellVal(r, safetyKey).trim();
    const ov = safetyOverrideOf(cosmos);
    const safe = /^safe$/i.test(sf) || (/^unsafe$/i.test(sf) && ov.state === "found");
    if (!safe) continue;
    const raw = extractCosmosEligibility(cosmos);
    const bucket = eligibilityBucket(raw);
    if (bucket === "Eligible") continue;
    if (bucket === "Unknown") { eligibilityUnknown++; continue; }
    const adID = cellVal(r, adIdKey), st = cellVal(r, statusKey);
    rows.push({
      adID, platform: platformOf(adID),
      experience: expKey ? (cellVal(r, expKey) || "(blank)") : "UNKNOWN — no Experience column",
      state: st, band: priorityTag(st), eligibility: bucket, isEligibleRaw: raw,
      cosmosStatus, safety: sf, portalShows: portalSafetyLabel(sf, ov),
    });
  }
  const ORDER: Partial<Record<EligibilityBucket, number>> = { "Not Eligible": 0, "In Progress": 1, "Other": 2 };
  rows.sort((a, b) => (ORDER[a.eligibility] ?? 9) - (ORDER[b.eligibility] ?? 9)
    || (statePriority(a.state).pri ?? 99) - (statePriority(b.state).pri ?? 99) || a.adID.localeCompare(b.adID));
  return { rows, eligibilityUnknown, noCosmosColumn: false, noSafetyColumn: false };
}

/** The `Not Eligible - Safe Onboarded` sheet — written even when EMPTY; its header says which empty. */
function appendNotEligibleSafeSheet(wb: XLSX.WorkBook, rep: NotEligibleSafeReport): void {
  const n = (b: EligibilityBucket) => rep.rows.filter(x => x.eligibility === b).length;
  const note = rep.noCosmosColumn ? "UNKNOWN — this dataset has no CosmosMetadata column; neither eligibility nor Cosmos status can be read."
    : rep.noSafetyColumn ? "UNKNOWN — this dataset has no SafetyCheckStatus column; nobody can be called Safe from it."
    : `${n("Not Eligible")} Not Eligible · ${n("In Progress")} In Progress · ${n("Other")} Other — all Safe with Cosmos status Onboarded/Onboarding`
      + ` · ${rep.eligibilityUnknown} with isEligible UNREADABLE (counted, not listed)`;
  const ws = XLSX.utils.aoa_to_sheet([
    [`NOT ELIGIBLE · SAFE · COSMOS ONBOARDED — ${note}`],
    ["Rule: isEligible ≠ Eligible AND Safe (SafetyCheckStatus Safe, or Unsafe cleared by ATS override) AND CosmosMetadata status Onboarded/Onboarding — the eligibility flag looks stale. Scanned: EVERY state of this pull."],
    ["adID", "Platform", "Experience", "State", "Pri", "Eligibility", "isEligible (CosmosMetadata, verbatim)",
     "Cosmos Status", "SafetyCheckStatus (export)", "Portal shows"],
    ...rep.rows.map(x => [x.adID, x.platform, x.experience, x.state, x.band, x.eligibility, x.isEligibleRaw,
                          x.cosmosStatus, x.safety, x.portalShows]),
  ]);
  ws["!cols"] = [{ wch: 42 }, { wch: 12 }, { wch: 12 }, { wch: 16 }, { wch: 8 }, { wch: 13 }, { wch: 16 },
                 { wch: 14 }, { wch: 18 }, { wch: 28 }];
  if (ws["!ref"]) {
    const rg = XLSX.utils.decode_range(ws["!ref"]);
    ws["!autofilter"] = { ref: XLSX.utils.encode_range({ s: { r: 2, c: 0 }, e: rg.e }) };
  }
  XLSX.utils.book_append_sheet(wb, ws, "Not Eligible - Safe Onboarded");
}

/**
 * NEW / GONE real-unsafe against the last earlier snapshot of THIS population. No baseline —
 * a population that keeps none, a split MCP merge run (partial roster), a split run with
 * parts still missing — is UNKNOWN (nulls), never 0.
 */
export function realUnsafeDeltaOf(result: ParsedResult, rep: RealUnsafeReport): {
  baselineDay: string | null; newIds: string[] | null; goneIds: string[] | null;
} {
  const none = { baselineDay: null, newIds: null, goneIds: null };
  if (!result.baselineEligible || result.rosterMerge || rep.noSafetyColumn) return none;
  const ps = partStatus();
  if (ps.dataset && result === lastParsed && ps.notLoaded.length + ps.incomplete.length + ps.running.length > 0) return none;
  return withSnapshotNs(result.snapshotNs, () => unsafeDelta(rep.real.map(x => x.adID)));
}

/** Summary lines for the Real Unsafe count — shared by both workbooks. */
function realUnsafeSummaryAoa(rep: RealUnsafeReport, delta: { baselineDay: string | null; newIds: string[] | null; goneIds: string[] | null }): (string | number)[][] {
  if (rep.noSafetyColumn) return [["REAL UNSAFE ('Real Unsafe')", "UNKNOWN", "no SafetyCheckStatus column in this dataset"]];
  const d = (v: string[] | null) => v === null ? "UNKNOWN" : v.length;
  return [
    ["REAL UNSAFE ('Real Unsafe') — Unsafe, no ATS override, outside Blocked on Safety", rep.real.length,
      rep.byState.filter(s => s.real).map(s => `${s.state} ${s.real}`).join(" · ") || "—"],
    [`  ↳ NEW since ${delta.baselineDay ?? "last day"}`, d(delta.newIds), delta.baselineDay ? "" : "no earlier snapshot for THIS population — UNKNOWN, not 0"],
    [`  ↳ GONE since ${delta.baselineDay ?? "last day"}`, d(delta.goneIds), "cleared, overridden, moved to Blocked on Safety, or left the pull"],
    ["  ↳ override UNKNOWN (CosmosMetadata unreadable)", rep.unknown.length, "never counted as real unsafe — confirm on the portal"],
    ["Export says Unsafe, portal says Cleared (ATS override)", rep.cleared.length, "the brands export does not apply CosmosMetadata.safetyOverride — these are NOT unsafe"],
    ["Export says Unsafe, cleared by status repair (Discussion)", rep.repaired.length, "moved out of Blocked on Safety by a status repair — these are NOT unsafe"],
    ["Readiness says Unsafe, Cosmos status Onboarded — SAFE", rep.cosmosOnboarded.length,
      `${rep.cosmosOnboarded.filter(x => /^blocked\s*on\s*safety$/i.test(x.state.trim())).length} of them still in Blocked on Safety — SemantIQ state is stale`],
    ["Unsafe already in Blocked on Safety", rep.inBlockedOnSafety, "where they belong — counted, not listed"],
  ];
}

// ── Block Reverted (2026-10-27, ops) ──────────────────────────────────────────
//
// A merchant moved INTO Blocked on Safety / Blocked on Merchant whose last block was ENDED
// by automation (`blockRevertOf`, e.g. tests_finished_notification_processor → Merchant
// Testing). Ops re-reviews them and gets the rollout changed — by ROLLOUT_OWNER_SHOPIFY for
// Shopify only, so Platform and the owner ride on every row. Scans EVERY state of the pull
// (a carve-out lister, like Real Unsafe). The Discussion comes from the index run's PiRow,
// else from the live pull's Real Unsafe read; a merchant with neither is UNKNOWN and counted.
//
// 2026-10-28, ops: ONLY Merchant-Side Ingestion merchants — `isMerchantBlocked` over the
// index run ∪ the opt-in out-of-scope probe, the same population that sheet lists. A
// merchant with no PiRow in either has no ingestion verdict: UNKNOWN, counted, never listed.

export interface BlockRevertRow {
  adID: string; platform: string; owner: string; experience: string; state: string; band: string;
  revert: BlockRevert; rolloutPct: number | null | undefined; rollout: string;
  safetyStatus: string; source: string; merchantSide: string;
}
export interface BlockRevertReport {
  rows: BlockRevertRow[];
  /** Ended blocks a PERSON unblocked — a decision, counted not listed. */
  humanUnblocked: number;
  /** Merchants whose Discussion was read / was NOT (UNKNOWN). */
  read: number; notRead: number;
  /** Off the Merchant-Side Ingestion population: indexed, no merchant-side blocker. */
  notMerchantSide: number;
  /** No PiRow (index run nor out-of-scope probe) — ingestion verdict UNKNOWN, not listed. */
  ingestUnknown: number;
  /** The window (2026-10-29, ops): only reverts in the last `windowHours` before the run. */
  windowHours: number; since: string;
  /** Reverted before the window — counted, not listed. */
  olderThanWindow: number;
  /** No / unparseable revert timestamp — age UNKNOWN, never "outside the window". */
  revertedAtUnknown: number;
}

/** Block Reverted lists only reverts this recent (2026-10-29, ops: "last 24 hours only"). */
export const BLOCK_REVERT_WINDOW_HOURS = 24;

export function blockRevertRows(result: ParsedResult, pi: PiRow[] | null, piOutOfScope: PiRow[] | null = null,
                                 now = Date.now()): BlockRevertReport {
  const { adIdKey, statusKey, expKey, safetyKey, cosmosKey } = result;
  const since = now - BLOCK_REVERT_WINDOW_HOURS * 3_600_000;
  let olderThanWindow = 0, revertedAtUnknown = 0;
  const piByAd = new Map((pi ?? []).map(r => [r.adID, r]));
  const msiByAd = new Map([...(piOutOfScope ?? []), ...(pi ?? [])].map(r => [r.adID, r]));
  const rows: BlockRevertRow[] = [];
  let humanUnblocked = 0, read = 0, notRead = 0, notMerchantSide = 0, ingestUnknown = 0;
  for (const r of dedupeByAdId(result.allRows, adIdKey)) {
    const adID = cellVal(r, adIdKey);
    const mr = msiByAd.get(adID);
    if (!mr) { ingestUnknown++; continue; }
    if (!isMerchantBlocked(mr)) { notMerchantSide++; continue; }
    const pr = piByAd.get(adID) ?? mr;
    let rev: BlockRevert | null; let holder: { rollout?: RolloutEvent[] }; let source: string;
    const raw = rawCol(r, "DiscBlockRevert");
    if (pr && pr.blockRevert !== undefined) { rev = pr.blockRevert; holder = pr; source = "index run"; }
    else if (raw) {
      try { rev = JSON.parse(raw); holder = { rollout: JSON.parse(rawCol(r, "DiscRollout") || "[]") }; source = "Real Unsafe read"; }
      catch { notRead++; continue; }
    } else { notRead++; continue; }
    read++;
    if (!rev) continue;
    const at = Date.parse(rev.unblockedAt || "");
    if (!Number.isFinite(at)) { revertedAtUnknown++; continue; }
    if (at < since) { olderThanWindow++; continue; }
    if (rev.automated === false) { humanUnblocked++; continue; }
    const platform = platformOf(adID);
    const st = cellVal(r, statusKey);
    rows.push({
      adID, platform, owner: rolloutOwner(platform),
      experience: expKey ? (cellVal(r, expKey) || "(blank)") : "UNKNOWN — no Experience column",
      state: st, band: priorityTag(st), revert: rev,
      rolloutPct: rolloutPercent(holder as PiRow), rollout: rolloutLabel(holder as PiRow),
      safetyStatus: safetyKey ? safetyShown(cellVal(r, safetyKey), cosmosKey ? cellVal(r, cosmosKey) : "") : "", source,
      merchantSide: merchantIngestBlocker(mr)?.label ?? (isClientBlocked(mr) ? "Client Blocked (Re-OAuth)" : ""),
    });
  }
  const safetyFirst = (s: string) => /safety/i.test(s) ? 0 : 1;
  rows.sort((a, b) => safetyFirst(a.revert.blockState) - safetyFirst(b.revert.blockState)
    || (/^shopify$/i.test(a.platform) ? 0 : 1) - (/^shopify$/i.test(b.platform) ? 0 : 1)
    || Date.parse(b.revert.unblockedAt || "0") - Date.parse(a.revert.unblockedAt || "0"));
  return { rows, humanUnblocked, read, notRead, notMerchantSide, ingestUnknown,
    windowHours: BLOCK_REVERT_WINDOW_HOURS, since: new Date(since).toISOString(), olderThanWindow, revertedAtUnknown };
}

/** The `Block Reverted` sheet — written even when EMPTY, its header says how much was read. */
function appendBlockRevertSheet(wb: XLSX.WorkBook, rep: BlockRevertReport): void {
  const shop = rep.rows.filter(x => /^shopify$/i.test(x.platform)).length;
  const head = ["adID", "Platform", "Rollout owner", "Experience", "Current State", "Pri",
    "Merchant-side blocker", "Was blocked in", "Blocked at", "Blocked by", "Block reason", "Came from",
    "Reverted at", "Reverted by", "Revert trigger", "Reverted to",
    "Rollout %", "Rollout", "SafetyCheckStatus (now)", "Source"];
  const ws = XLSX.utils.aoa_to_sheet([
    [`BLOCK REVERTED — Merchant-Side Ingestion merchants only · reverted in the last ${rep.windowHours}h (since ${fmtPortalTs(rep.since) || rep.since}) · `
      + `${rep.rows.length} merchant(s) whose last Blocked on Safety / Merchant was ENDED by automation · `
      + `${shop} Shopify (rollout → ${ROLLOUT_OWNER_SHOPIFY}) · ${rep.rows.length - shop} non-Shopify (NOT ${ROLLOUT_OWNER_SHOPIFY} — owner UNKNOWN) · `
      + `${rep.humanUnblocked} unblocked by a person (counted, not listed)`],
    [`Scope: ${rep.notMerchantSide} indexed merchant(s) with no merchant-side blocker skipped · ${rep.ingestUnknown} with no index row — ingestion UNKNOWN, not listed · `
      + `${rep.olderThanWindow} reverted before the window (not listed) · ${rep.revertedAtUnknown} with no revert time — age UNKNOWN, not listed · `
      + `Discussion read for ${rep.read} merchant-side merchant(s); ${rep.notRead} NOT read — UNKNOWN, not "never reverted". Review each, then get the rollout changed.`],
    head,
    ...rep.rows.map(x => [
      x.adID, x.platform, x.owner, x.experience, x.state, x.band,
      x.merchantSide, x.revert.blockState, fmtPortalTs(x.revert.blockedAt) || x.revert.blockedAt, x.revert.blockedBy || "(not stated)",
      x.revert.reason || "none stated", x.revert.fromState,
      fmtPortalTs(x.revert.unblockedAt) || x.revert.unblockedAt,
      x.revert.unblockedBy || "UNKNOWN — no user stated", x.revert.unblockVia, x.revert.toState,
      x.rolloutPct === undefined ? "" : x.rolloutPct === null ? "" : x.rolloutPct, x.rollout,
      x.safetyStatus, x.source,
    ]),
  ]);
  ws["!cols"] = [{ wch: 42 }, { wch: 12 }, { wch: 36 }, { wch: 10 }, { wch: 16 }, { wch: 6 },
    { wch: 28 }, { wch: 18 }, { wch: 20 }, { wch: 18 }, { wch: 30 }, { wch: 16 },
    { wch: 20 }, { wch: 34 }, { wch: 22 }, { wch: 16 }, { wch: 9 }, { wch: 44 }, { wch: 14 }, { wch: 16 }];
  if (ws["!ref"]) {
    const rg = XLSX.utils.decode_range(ws["!ref"]);
    ws["!autofilter"] = { ref: XLSX.utils.encode_range({ s: { r: 2, c: 0 }, e: rg.e }) };
  }
  XLSX.utils.book_append_sheet(wb, ws, "Block Reverted");
}

/** Summary lines for Block Reverted — shared by both workbooks. */
function blockRevertSummaryAoa(rep: BlockRevertReport): (string | number)[][] {
  const n = (re: RegExp) => rep.rows.filter(x => re.test(x.revert.blockState)).length;
  const shop = rep.rows.filter(x => /^shopify$/i.test(x.platform)).length;
  return [
    [`BLOCK REVERTED ('Block Reverted') — Merchant-Side Ingestion only, last block ended by automation in the last ${rep.windowHours}h`, rep.rows.length,
      `Blocked on Safety ${n(/safety/i)} · Blocked on Merchant ${n(/merchant/i)} — review, then change the rollout`],
    [`  ↳ Shopify — rollout via ${ROLLOUT_OWNER_SHOPIFY}`, shop, ""],
    [`  ↳ non-Shopify — NOT ${ROLLOUT_OWNER_SHOPIFY} (Shopify only)`, rep.rows.length - shop, "rollout owner UNKNOWN"],
    ["  ↳ unblocked by a person (not listed)", rep.humanUnblocked, "a decision, not a revert"],
    ["  ↳ Discussion NOT read", rep.notRead, "UNKNOWN — never counted as not reverted"],
    ["  ↳ skipped — no merchant-side blocker", rep.notMerchantSide, "not on Merchant-Side Ingestion"],
    ["  ↳ skipped — not indexed (ingestion UNKNOWN)", rep.ingestUnknown, "no index row — never read as not merchant-side"],
    [`  ↳ skipped — reverted before the last ${rep.windowHours}h`, rep.olderThanWindow, `window starts ${fmtPortalTs(rep.since) || rep.since}`],
    ["  ↳ skipped — no revert time (age UNKNOWN)", rep.revertedAtUnknown, "never read as outside the window"],
  ];
}

const ONB_HEADERS = [
  "Step to Fix",                      // leftmost of the block on purpose — the answer
  "Onboarding Overall Time (no enrichment)",
  "Onboarding Start Time",
  "Onboarding Complete?",
  "Failed / Skipped Steps (Onboarding tab)",
  // ── Double verification — on EVERY sheet, because a false error is misleading
  // wherever it is read, not only on the sheet that happens to list steps.
  "Verification",                     // filter: "1 FALSE" / "1 disputed" / "Not verified"
  "False Errors (verified stale)",    // WHICH reported errors are not real, and why
  "Attempt Integrity",                // "" when the payload describes one clean run
];
const ONB_WIDTHS  = [{ wch: 64 }, { wch: 30 }, { wch: 26 }, { wch: 34 }, { wch: 70 },
                     { wch: 30 }, { wch: 70 }, { wch: 70 }];
const onbCells = (pr: PiRow | undefined): (string | number)[] => [
  stepToFix(pr),
  onboardingOverallLabel(pr),
  fmtPortalTs(pr?.onboardingStartAt) || "N/A",
  pr?.allSteps?.length ? (pr.onboardingComplete ? "Complete" : "Incomplete — awaiting completion of all steps") : "",
  notOkSteps(pr).map(stepTabLine).join("\n"),
  verificationVerdict(pr),
  falseErrorSteps(pr).map(s => `${s.stepName} (step reads ${s.status || "?"}) — ${(s.errorMessage || "").replace(/\s+/g, " ").trim().slice(0, 180)}`).join("\n"),
  attemptNote(pr),
];

/** What the Summary reconciles against — the in-scope rows only; `probed: null` = sweep not run. */
export interface MerchantIngestStats {
  total: number; undetermined: number; alsoClientBlocked: number;
  alsoOurs: number; oursAds: string[]; byKind: [string, number][];
  outOfScopeRows: number; probed: number | null;
}

/**
 * THE `Merchant-Side Ingestion` sheet — one builder for the full export and the
 * retrigger-only (Waitlisted) workbook (2026-11-05, ops: "the Waitlisted run needs the
 * merchant issue too"), so the two can never classify one merchant two ways (§5).
 * `foundIn` / `scopeHeader` let a population that has no out-of-scope sweep say so in
 * its own words; everything else — verdict, Recommended State Change, columns — is shared.
 */
export function merchantSideIngestionSheet(o: {
  pi: PiRow[]; piOutOfScope: PiRow[] | null; stateOf: (adID: string) => string; hasExpKey: boolean;
  foundIn?: string; scopeHeader?: string;
}): { ws: XLSX.WorkSheet; stats: MerchantIngestStats } {
  const { pi, piOutOfScope } = o;
  const miHead = ["adID", "Scope", "Band", "Status",
                  // 2026-09-22, ops: "if issue is from Merchant side, then i need to moving
                  // to Blocked on Merchant". The verdict is already on this row — this
                  // column just says what to DO with it, and never says "move" on a cause
                  // the portal did not determine.
                  "Recommended State Change",
                  "Blocker Kind", "Cause", "What The Merchant Must Do",
                  "Cause Determined?", "Storefront Host", "Evidence (portal)",
                  "Ingestion Steps Affected", "Product Index", "Also on Client Blocked?",
                  // The same step also carried a failure that is OURS. The merchant-side
                  // cause still blocks the ingest and still decides — but this merchant is
                  // excluded from every work sheet now, so our failure would leave with
                  // them if it were not named here. Filter this column to get it back.
                  "⚠ Also OURS (not the merchant's)",
                  "Blocker (verbatim)", "All Ingestion Errors (verbatim)", ...ONB_HEADERS];
  /**
   * The `Recommended State Change` cell for a merchant still in a worked band.
   *
   * Precedence: a browser verdict beats the portal's wording, because the wording is a
   * hint and the browser is the finding (§7B). Everything else falls back to the
   * determined/undetermined rule that was here before the probe existed — including
   * when the probe DID NOT RUN, which is UNKNOWN and must change no verdict.
   */
  function sfCell(adID: string, determined: boolean): string {
    const p = storefrontProbes?.get(adID);
    if (p?.verdict === "INACCESSIBLE")
      return `MOVE to Store Unavailable — browser CONFIRMED down ${p.probedAt.slice(0, 10)}: ${p.reason}`;
    if (p?.verdict === "ACCESSIBLE")
      return "Do NOT move — the browser found the storefront UP; the portal's blocker is not a dead store";
    if (p?.verdict === "REVIEW")
      return `Confirm by hand — the browser could not decide (${p.reason})`;
    return determined
      ? "MOVE to Blocked on Merchant — the merchant must act; nothing here is ours to fix"
      : "Confirm first — the portal names no single cause; investigate, then move";
  }

  const miRows: { sort: string; cells: (string | number)[] }[] = [];
  const miByKind = new Map<string, number>();
  let miUndetermined = 0;
  let miAlsoClientBlocked = 0;
  let miAlsoOurs = 0;
  let miOutOfScopeRows = 0;
  const miOursAds: string[] = [];
  // In-scope first (they are the standing worklist), then the opt-in out-of-scope sweep.
  const miSource: { row: PiRow; inScope: boolean }[] = [
    ...pi.map(row => ({ row, inScope: true })),
    ...(piOutOfScope ?? []).map(row => ({ row, inScope: false })),
  ];
  for (const { row: r, inScope: rowInScope } of miSource) {
    const mb = merchantIngestBlocker(r);
    if (!mb) continue;
    const state = o.stateOf(r.adID);
    const band  = statePriority(state);
    if (rowInScope) {
      // Only the in-scope population feeds the stats the Summary reconciles against.
      miByKind.set(mb.label, (miByKind.get(mb.label) ?? 0) + 1);
      if (!mb.determined) miUndetermined++;
    } else {
      miOutOfScopeRows++;
    }
    const alsoCb = isClientBlocked(r);
    if (alsoCb && rowInScope) miAlsoClientBlocked++;
    if (mb.oursAlso && rowInScope) { miAlsoOurs++; miOursAds.push(`${r.adID} (${mb.oursAlso})`); }
    miRows.push({
      // in scope first, then determined causes (actionable today), then grouped by kind
      sort: `${rowInScope ? "0" : "1"}|${mb.determined ? "0" : "1"}|${mb.kind}|${r.adID}`,
      cells: [
        r.adID,
        // ⚠ EVERY row on this sheet is blocked, so NONE of them is in scope — a blocker
        // outranks the state, Shipped included (2026-09-21, ops). This column says which
        // population the row was FOUND in; it never says the merchant is workable.
        rowInScope
          ? (o.foundIn ?? "Out of scope — blocked (found in the main scan)")
          : "Out of scope — state/eligibility carve-out (opt-in probe) — merchant side still theirs to fix",
        band.pri === null ? (state ? "Unknown band" : "Unknown — no Status in the extract") : `P${band.pri}`,
        state || "unknown — no Status in the extract",
        // Only a DETERMINED merchant-side cause on a merchant still being worked is a
        // move. An undetermined one (non-JSON page · empty catalogue) is a conversation
        // first: moving a merchant to Blocked on Merchant off a guess parks them.
        norm(state) === "blockedonmerchant" ? "Already Blocked on Merchant"
          : !state ? "UNKNOWN — no Status in the extract; check the portal before moving"
          : band.pri === null ? `No — state "${state}" is not a band this tool knows`
          : ![1, 2, 3].includes(band.pri) ? `No — already out of the working scope (${band.label})`
          // A BROWSER-CONFIRMED dead storefront is the one case where the destination is
          // Store Unavailable rather than Blocked on Merchant — the merchant has nothing
          // left to act on. It outranks the lines below because it is the stronger
          // evidence: the portal's wording was the hint, the browser is the finding.
          // ACCESSIBLE is just as decisive in the other direction — the shop is UP, so
          // whatever the portal said, this is not a store-gone case.
          : sfCell(r.adID, mb.determined),
        mb.kind,
        mb.label,
        mb.action,
        // Two flavours of NO, and they are not the same investigation: the portal named
        // nothing at all (non-JSON page), or it named TWO causes and chose neither
        // (zero products — an empty sales channel, or credentials that cannot see it).
        mb.determined ? "Yes"
          : mb.kind === "no_products"
            ? "NO — the portal names TWO causes and chooses neither (no ACTIVE products on the app's sales channel · credentials that do not reach them); check our app's scopes before mailing"
            : "NO — the portal names no cause; investigate before mailing the merchant",
        mb.host || "(not named in the error)",
        mb.evidence || "(none reported)",
        mb.steps.join(" · "),
        r.statusLabel,
        alsoCb ? "Yes — also on Client Blocked (Re-OAuth)" : "No",
        mb.oursAlso || "",
        mb.reason,
        mb.allReasons,
        ...onbCells(r),
      ],
    });
  }
  miRows.sort((a, b) => a.sort.localeCompare(b.sort));
  // Written even when EMPTY, so "no rows" reads as *no merchant-side blocker was found*
  // rather than *the classifier never ran*.
  //
  // The sweep's own state goes in the Scope COLUMN HEADER, not a footer row: this sheet
  // carries an autofilter over its whole range, so a note row would sort and filter with
  // the data. A header is always visible, is never mistaken for a merchant, and keeps
  // "the sweep did not run" (UNKNOWN) off the face of a sheet that would otherwise read
  // as "no carved-out merchant has a blocker".
  miHead[1] = o.scopeHeader ?? (piOutOfScope === null
    ? "Scope — ⚠ OUT-OF-SCOPE SWEEP NOT RUN (UNKNOWN, not zero): tick “also probe out-of-scope” before the index run"
    : `Scope — out-of-scope sweep ran: ${(piOutOfScope ?? []).length} carved-out MCP merchant(s) probed, ${miOutOfScopeRows} with a blocker`
      + (o.hasExpKey ? "" : " · ⚠ no Experience column, so MCP membership is UNVERIFIED"));
  const miAoa: (string | number)[][] = [miHead, ...miRows.map(r => r.cells)];
  const wsMi = XLSX.utils.aoa_to_sheet(withPlatformCol(miAoa));
  wsMi["!cols"] = [{ wch: 42 }, { wch: 46 }, { wch: 13 }, { wch: 12 }, { wch: 30 }, { wch: 66 }, { wch: 18 }, { wch: 20 }, { wch: 46 }, { wch: 76 },
                   { wch: 30 }, { wch: 30 }, { wch: 46 }, { wch: 40 }, { wch: 22 }, { wch: 34 },
                   { wch: 34 }, { wch: 100 }, { wch: 100 }, ...ONB_WIDTHS];
  addAutoFilter(wsMi);
  return { ws: wsMi, stats: {
    total: miRows.length,
    undetermined: miUndetermined,
    alsoClientBlocked: miAlsoClientBlocked,
    alsoOurs: miAlsoOurs,
    oursAds: miOursAds,
    byKind: [...miByKind.entries()].sort((a, b) => b[1] - a[1]),
    outOfScopeRows: miOutOfScopeRows,
    probed: piOutOfScope === null ? null : (piOutOfScope ?? []).length,
  } };
}

// ── Bug Fixing Worklist (bug-fixing.ts, 2026-11-12, ops) ─────────
// One action per merchant. Every input is read through the classifier the rest of the
// export already uses; `bugFixAction` only chooses between their answers.
export function bugFixVerdicts(result: ParsedResult, pi: PiRow[] | null, msRows: MissingStepRow[], rowByAd: Map<string, RawRow>):
    { adID: string; pr: PiRow | undefined; v: BugFixVerdict; inp: BugFixInput }[] {
  const { e2Key } = result;
  const piByAd = new Map((pi ?? []).map(r => [r.adID, r]));
  const green = new Set(computeGreenReady(result, pi ?? [], () => true, true).map(r => cellVal(r, result.adIdKey)));
  const bvBad = new Set(result.brandVoiceMissing.map(r => cellVal(r, result.adIdKey)));
  const ccBad = new Set(result.clientConfigMissing.map(r => cellVal(r, result.adIdKey)));
  const fleetWide = fleetWideRollupMissing([...(pi ?? [])].filter(r => rowByAd.has(r.adID)));
  const ledger = loadLedger();
  const ledgerByAd = new Map<string, LedgerEntry[]>();
  for (const e of ledger) { const k = e.adID?.toLowerCase(); if (k) (ledgerByAd.get(k) ?? ledgerByAd.set(k, []).get(k)!).push(e); }
  const msByAd = new Map<string, MissingStepRow[]>();
  for (const m of msRows) (msByAd.get(m.adID) ?? msByAd.set(m.adID, []).get(m.adID)!).push(m);

  return [...rowByAd.keys()].map(adID => {
    const pr = piByAd.get(adID);
    const row = rowByAd.get(adID);
    const read = !!pr && pr.verdict !== "unknown" && pr.verdict !== "fetch_error";
    const mb = merchantIngestBlocker(pr);
    const fo = isFullyOnboarded(pr);
    const failed = fo ? undefined : verifiedFailedSteps(pr).find(s => s.verified !== "stale");
    const enr = enrichmentVerdictFor(pr, e2Key && row ? cellVal(row, e2Key) : "");
    // Newest fix: the hub ledger or a Discussion manual trigger, whichever is later.
    const fixes = [
      ...(ledgerByAd.get(adID.toLowerCase()) ?? []).map(e => ({ at: e.ts, what: `${e.action} (hub ledger)` })),
      ...(pr?.manualTriggers ?? []).map(m => ({ at: m.at, what: `${m.step || "step not named"} (Discussion${m.user ? `, ${m.user}` : ""})` })),
    ].filter(f => Number.isFinite(Date.parse(f.at))).sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
    const notGreen = [
      !pr ? "not indexed" : pr.verdict !== "pass" && !fo ? `Product Index ${pr.verdict}` : "",
      !fo && (pr?.failedSteps?.length ?? 0) ? `${pr!.failedSteps!.length} failed step(s)` : "",
      !fo && (pr?.missingRequired?.length ?? 0) ? `missing: ${pr!.missingRequired!.join(", ")}` : "",
      enr !== "Completed" ? `Enrichment ${enr}` : "",
      bvBad.has(adID) ? "BrandVoice not enabled" : "",
      ccBad.has(adID) ? "ClientConfig not enabled" : "",
    ].filter(Boolean).join(" · ");
    const inp: BugFixInput = {
      read, discussionRead: pr?.discussionRead === true,
      ...(mb ? { merchantSide: { label: mb.label, determined: mb.determined, action: mb.action } } : {}),
      jsDisabled: jsDisabledReason(pr, row),
      ...(failed ? { failedStep: { name: failed.stepName, error: (failed.errorMessage || "").replace(/\s+/g, " ").trim().slice(0, 300) } } : {}),
      missing: (msByAd.get(adID) ?? [])
        .filter(m => !m.expected && !fleetWide.has(m.step))
        .map(m => ({ step: m.step, stepKey: m.stepKey, fire: m.autoEligible, guard: m.guard, why: m.guardWhy })),
      enrichment: enr,
      test: { status: pr?.testStatus, finishedAt: pr?.testFinishedAt ?? "", unavailable: pr?.testUnavailable ?? "" },
      lastFixAt: fixes[0]?.at ?? "", lastFixWhat: fixes[0]?.what ?? "",
      enteredAt: pr?.bugFixStay ? pr.bugFixStay.enteredAt : undefined,
      green: green.has(adID), notGreen,
    };
    return { adID, pr, v: bugFixAction(inp), inp };
  }).sort((a, b) => BUG_FIX_ORDER.indexOf(a.v.action) - BUG_FIX_ORDER.indexOf(b.v.action) || a.adID.localeCompare(b.adID));
}

function appendBugFixingSheets(wb: XLSX.WorkBook, wsSum: XLSX.WorkSheet, result: ParsedResult, pi: PiRow[] | null,
                               msRows: MissingStepRow[], rowByAd: Map<string, RawRow>): void {
  const rows = bugFixVerdicts(result, pi, msRows, rowByAd);
  const ts = (s: string) => fmtPortalTs(s) || s || "";
  const days = (s: string | undefined) => s && Number.isFinite(Date.parse(s)) ? Math.floor((Date.now() - Date.parse(s)) / 86_400_000) : "UNKNOWN";
  const aoa: (string | number)[][] = [[
    "adID", "Action", "Why", "Target (step / signal)", "Test Result", "Test Finished", "Test vs Last Fix", "Last Fix",
    "In Bug Fixing Since", "Days in Bug Fixing", "Moved In By", "Moved By Automation?", "From State", "Via / Reason",
    "Readiness Green (Fully Onboarded trusted)", "Not Green Because", "Enrichment", "Missing Steps (real)", "Merchant-Side Blocker",
    "JS Disabled", "Test Timeline (verbatim)",
  ]];
  for (const { adID, pr, v, inp } of rows) {
    const st = pr?.bugFixStay;
    const tr = inp.test;
    aoa.push([
      adID, v.action, v.why, v.target,
      tr.unavailable ? `UNKNOWN — ${tr.unavailable}` : tr.status ?? "UNKNOWN — not read",
      ts(tr.finishedAt), v.freshness,
      inp.lastFixAt ? `${ts(inp.lastFixAt)} — ${inp.lastFixWhat}` : (pr?.manualTriggers === undefined ? "UNKNOWN — Discussion not read" : "none on record"),
      st === undefined ? "UNKNOWN — Discussion not read" : st === null ? "no transition on record" : ts(st.enteredAt),
      st ? days(st.enteredAt) : "UNKNOWN",
      st ? st.by || "(not stated)" : "",
      st ? (st.automated === null ? "UNKNOWN" : st.automated ? "Yes" : "No — a person") : "",
      st ? st.fromState : "", st ? [st.via, st.reason].filter(Boolean).join(" — ") : "",
      inp.green ? "Yes" : "No", inp.notGreen, inp.enrichment,
      inp.missing.map(m => `${m.step}: ${m.guard}`).join("\n"),
      inp.merchantSide ? `${inp.merchantSide.label}${inp.merchantSide.determined ? "" : " (UNDETERMINED)"}` : "",
      inp.jsDisabled, tr.status === "fail" ? formatTimeline(pr?.testTimeline) : "",
    ]);
  }
  const ws = XLSX.utils.aoa_to_sheet(withPlatformCol(aoa));
  ws["!cols"] = [{ wch: 42 }, { wch: 12 }, { wch: 28 }, { wch: 90 }, { wch: 26 }, { wch: 12 }, { wch: 20 }, { wch: 12 }, { wch: 50 },
                 { wch: 20 }, { wch: 10 }, { wch: 26 }, { wch: 12 }, { wch: 18 }, { wch: 40 }, { wch: 12 }, { wch: 60 }, { wch: 12 },
                 { wch: 50 }, { wch: 40 }, { wch: 40 }, { wch: 90 }];
  addAutoFilter(ws);
  XLSX.utils.book_append_sheet(wb, ws, "Bug Fixing Worklist");

  // The "Test Runner Queue" sheet and GET /mcp/bugfix-queue were retired with the Test Runner
  // tab (2026-12-02, archive/). RE-RUN TEST / FIX TEST still read on the worklist above.

  const by = new Map<string, number>();
  for (const r of rows) by.set(r.v.action, (by.get(r.v.action) ?? 0) + 1);
  XLSX.utils.sheet_add_aoa(wsSum, [
    [],
    ["BUG FIXING WORKLIST ('Bug Fixing Worklist') — one action per merchant", rows.length, "first match wins: UNKNOWN → merchant-side → JS disabled → failed step → missing step → enrichment → test"],
    ...BUG_FIX_ORDER.filter(a => by.has(a)).map(a => [`  ${a}`, by.get(a)!, ""] as (string | number)[]),
  ], { origin: -1 });
}

// ── Resolved Since Last Run (issue-tracker.ts, 2026-11-11, ops) ─────────────────────
// Every issue the PREVIOUS run of this dataset had, and what became of it — plus what is
// NEW. "Retriggered" = the hub ledger or the Discussion, between the two runs. Written even
// when there is nothing to compare, and then says why (§0).
export function resolvedSinceLastRunSheet(wb: XLSX.WorkBook, result: ParsedResult, adIdKey: string): void {
  const d = result.issueDiff;
  const rsAoa: (string | number)[][] = [];
  if (!d) {
    rsAoa.push(["adID", "Note"], ["", result.issueDiffNote ?? "Not compared — not a live run (an uploaded workbook keeps no run history)."]);
  } else {
    rsAoa.push([
      adIdKey, "Outcome", "Issue", "Detail", "Retriggered Between Runs", "Triggers (ledger + Discussion)",
      "State Then", "State Now", "What It Means",
    ]);
    // A blank Triggers cell said nothing (2026-12-07: 1,674 of 1,674 blank, and it read as a
    // broken matcher). It names the window it searched, or why no retrigger can apply.
    const win = `${fmtPortalTs(d.prevTs) || d.prevTs} → ${fmtPortalTs(d.curTs) || d.curTs}`;
    for (const r of d.rows) {
      const trig = r.triggers
        || (r.cat === "Test" ? "n/a — the portal test is re-run by hand, never retriggered"
          : `none between the two runs (${win})`);
      rsAoa.push([r.adID, r.outcome, r.cat, r.detail, r.retriggered, trig, r.stateBefore, r.stateNow, r.meaning]);
    }
  }
  const ws = XLSX.utils.aoa_to_sheet(withPlatformCol(rsAoa));
  ws["!cols"] = [{ wch: 42 }, { wch: 18 }, { wch: 14 }, { wch: 22 }, { wch: 50 }, { wch: 20 }, { wch: 60 }, { wch: 18 }, { wch: 18 }, { wch: 70 }];
  addAutoFilter(ws);
  XLSX.utils.book_append_sheet(wb, ws, "Resolved Since Last Run");
}

/**
 * The RETRIGGER-ONLY workbook (LiveDataset.retriggerOnly). Four sheets, nothing else:
 *   Summary            — population, counts, the guardrail's arithmetic (fire + held = rows)
 *   Retrigger Now      — the steps `stepRetriggerDecision` CLEARS: MISSING + never triggered
 *   Held by Guardrail  — every other missing step, by its named refusal (written even empty)
 *   Not Indexed        — in-scope merchants with no PiRow: UNKNOWN, never "no missing steps"
 * (+ Step Matrix — the full export's grid, same builder, this population.)
 * Rows come from `missingStepRows` — the SAME function and the same gate the Merchant
 * Fixer's write path reads — so this list cannot promise a write the fixer refuses.
 */
// ── Pending Worklist (2026-11-18, ops) ──────────────────────────────────────────
//
// One row per Pending Analysis merchant (MCP + non-MCP): the portal state beside Cosmos `status`, the
// onboarding errors (verified, earliest first), and the guardrail's verdict on every missing
// step. It CHOOSES between existing readings and re-derives none: missing steps and their
// retrigger verdicts are the SAME `msRows` the Retrigger Now / Held sheets print, so the
// worklist can never promise a retrigger the fixer refuses. No PiRow ⇒ UNKNOWN, never clean.

export const PENDING_WORKLIST_WIDTHS = [42, 12, 12, 18, 18, 34, 30, 14, 60, 80, 10, 26, 50, 50, 70, 50, 70];
const PENDING_ACTION_ORDER = ["UNKNOWN", "MERCHANT-SIDE", "FIX STEP", "RETRIGGER", "HUMAN", "CHECK STATE", "NO ISSUE"] as const;
type PendingAction = typeof PENDING_ACTION_ORDER[number];

/** Portal state vs Cosmos `status`, in words. Blank Cosmos is UNKNOWN, never a match. */
export function stateVsCosmos(state: string, cosmos: string): string {
  const n = (s: string) => s.replace(/[\s_-]+/g, "").toLowerCase();
  if (!cosmos.trim()) return "UNKNOWN — no Cosmos status";
  if (n(cosmos) === n(state)) return "SAME";
  if (/^onboarded$/i.test(cosmos.trim())) return `DIFFERENT — Cosmos says Onboarded: the SemantIQ state looks stale`;
  return `DIFFERENT — Cosmos says ${cosmos.trim()}`;
}

export function pendingWorklistAoa(
  result: ParsedResult, pi: PiRow[] | null, msRows: MissingStepRow[], rowByAd: Map<string, RawRow>,
): { aoa: (string | number)[][]; summary: (string | number)[][] } {
  const { statusKey, cosmosKey, expKey } = result;
  const piByAd = new Map((pi ?? []).map(r => [r.adID, r]));
  const msByAd = new Map<string, MissingStepRow[]>();
  for (const m of msRows) msByAd.set(m.adID, [...(msByAd.get(m.adID) ?? []), m]);

  const rows = result.inScopeAdIds.map(a => {
    const raw    = rowByAd.get(a) ?? {};
    const state  = cellVal(raw, statusKey);
    const cosmos = cosmosKey ? extractCosmosStatus(cellVal(raw, cosmosKey)).trim() : "";
    const vs     = cosmosKey ? stateVsCosmos(state, cosmos) : "UNKNOWN — no CosmosMetadata column";
    const pr     = piByAd.get(a);
    const ms     = msByAd.get(a) ?? [];
    const fire   = ms.filter(m => m.autoEligible);
    const held   = ms.filter(m => !m.autoEligible);
    const real   = verifiedFailedSteps(pr);
    const mb     = isMerchantBlocked(pr) ? merchantBlockedReason(pr) || "merchant-side" : "";
    const U = "UNKNOWN — not indexed";

    let action: PendingAction, next: string;
    if (!pr) { action = "UNKNOWN"; next = "Step table not read — re-run the pull; never read as 'no issue'"; }
    else if (mb) { action = "MERCHANT-SIDE"; next = `Theirs to fix: ${mb}`; }
    else if (real.length && !isFullyOnboarded(pr)) { action = "FIX STEP"; next = stepToFix(pr); }
    else if (fire.length) { action = "RETRIGGER"; next = `Retrigger ${fire.map(m => m.step).join(", ")} — Merchant Fixer → 'Pending Analysis' with P5 ticked`; }
    else if (held.length) { action = "HUMAN"; next = `Missing but held: ${held.map(m => `${m.step} (${m.guard.replace(/^No — /, "")})`).join("; ")}`; }
    else if (vs.startsWith("DIFFERENT")) { action = "CHECK STATE"; next = vs; }
    else { action = "NO ISSUE"; next = "No onboarding error or missing step found — check why it sits in Pending Analysis"; }

    return { action, line: [
      a, platformOf(a), expKey ? (cellVal(raw, expKey) || "(blank)") : "UNKNOWN — no Experience column",
      state || "(blank)", cosmos || "(blank)", vs,
      pr ? onboardingRollupLabel(pr) || "UNKNOWN — no verdict" : U,
      pr ? onboardingProgress(pr) ?? "" : U,
      pr ? stepToFix(pr) || (real.length ? "" : "none failed") : U,
      pr ? real.map(stepTabLine).join("\n") : U,
      pr ? falseErrorSteps(pr).length : U,
      pr ? verificationVerdict(pr) : U,
      pr ? (ms.map(m => m.step).join("\n") || "none") : U,
      pr ? (fire.map(m => `${m.step} → ${m.stepKey}`).join("\n") || "—") : U,
      pr ? (held.map(m => `${m.step} — ${m.guard}: ${m.guardWhy}`).join("\n") || "—") : U,
      pr ? (mb || "No") : U,
      `${action}: ${next}`,
    ] as (string | number)[] };
  }).sort((x, y) => PENDING_ACTION_ORDER.indexOf(x.action) - PENDING_ACTION_ORDER.indexOf(y.action)
                 || String(x.line[0]).localeCompare(String(y.line[0])));

  const aoa: (string | number)[][] = [[
    "adID", "Platform", "Experience", "Portal State", "Cosmos Status", "State vs Cosmos",
    "Onboarding (portal verdict)", "Partial / In Progress", "Step to Fix (earliest verified failure)",
    "Failed Steps (verified, verbatim)", "False Errors (excluded)", "Verification",
    "Missing Steps", "Retrigger Now (guardrail allows)", "Held by Guardrail (why)",
    "Merchant-side Blocker", "Next Action",
  ], ...rows.map(r => r.line)];

  const tally = (f: (l: (string | number)[]) => string) =>
    [...rows.reduce((m, r) => m.set(f(r.line), (m.get(f(r.line)) ?? 0) + 1), new Map<string, number>())]
      .sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(" · ") || "—";
  const summary: (string | number)[][] = [
    ["PENDING WORKLIST ('Pending Worklist') — merchants", rows.length, pi ? "one row per merchant, worst action first" : "⚠ NO INDEX RUN — every onboarding / step column is UNKNOWN"],
    ...PENDING_ACTION_ORDER.map(a => [`  ↳ ${a}`, rows.filter(r => r.action === a).length, ""] as (string | number)[]),
    ["BY EXPERIENCE", "", tally(l => String(l[2]))],
    ["COSMOS STATUS", "", tally(l => String(l[4]))],
    ["  ↳ portal state ≠ Cosmos", rows.filter(r => String(r.line[5]).startsWith("DIFFERENT")).length, "filter 'State vs Cosmos' = DIFFERENT…"],
    ["  ↳ Cosmos status UNKNOWN", rows.filter(r => String(r.line[5]).startsWith("UNKNOWN")).length, "blank / unreadable — never counted as a match"],
  ];
  return { aoa, summary };
}

export function buildRetriggerOnlyExcel(result: ParsedResult, pi: PiRow[] | null): Buffer {
  const { adIdKey, statusKey, expKey, safetyKey, cosmosKey } = result;
  const pris   = msPrioritiesOf(result);
  const mfSegName = result.retriggerOnly?.workbook === "bugfix" ? "Bug Fixing · MCP"
    : result.retriggerOnly?.workbook === "pending" ? "Pending Analysis" : "Waitlisted";
  const msRows = missingStepRows(result, pi, retriggerHistory(), guardConfig().stepCooldownHours, pris);
  const fire   = msRows.filter(m => m.autoEligible);
  const held   = msRows.filter(m => !m.autoEligible);
  const rowByAd = new Map<string, RawRow>();
  for (const r of result.inScope) { const a = cellVal(r, adIdKey); if (a && !rowByAd.has(a)) rowByAd.set(a, r); }
  const piByAd = new Map((pi ?? []).map(r => [r.adID, r]));
  // Reported, never a gate — the guardrail is platform-, experience- and safety-blind.
  const expOf    = (a: string) => expKey ? (cellVal(rowByAd.get(a) ?? {}, expKey) || "(blank)") : "UNKNOWN — no Experience column";
  const safetyOf = (a: string) => { const r = rowByAd.get(a) ?? {}; return safetyKey ? (safetyShown(cellVal(r, safetyKey), cosmosKey ? cellVal(r, cosmosKey) : "") || "Not Run") : ""; };
  const eligOf   = (a: string) => cosmosKey ? eligibilityBucket(extractCosmosEligibility(cellVal(rowByAd.get(a) ?? {}, cosmosKey))) : "Unknown";
  const mbOf     = (a: string) => { const pr = piByAd.get(a); return isMerchantBlocked(pr) ? merchantBlockedReason(pr) || "merchant-side" : ""; };

  // Step Matrix inputs — every indexed merchant of this population (see the sheet below).
  // 2026-11-05, ops: "the not-eligible rule applies on MCP and Merchant Testing / Processing
  // as well" — so the grid takes THE eligibility rule (§2: only `Eligible`), exactly as the
  // full export's Step Matrix does: Not Eligible · In Progress · Unknown · Other are off it.
  // Cut, never dropped: counted per bucket on the Summary. The retrigger sheets are
  // untouched — eligibility is still not a gate on the write path.
  const mxIndexed   = [...(pi ?? [])].filter(r => rowByAd.has(r.adID));
  const mxNotElig   = mxIndexed.filter(r => eligOf(r.adID) !== "Eligible");
  const mxMerchants = mxIndexed.filter(r => eligOf(r.adID) === "Eligible").sort((a, b) => a.adID.localeCompare(b.adID));
  const mxGapByAd   = new Map(mxMerchants.map(r => [r.adID, stepGaps(r, platformOf(r.adID), agentKindOf(r.adID))] as const));
  const mxFleetWide = fleetWideMissingSteps([...mxGapByAd.values()]);

  const wb = XLSX.utils.book_new();
  const notIndexed = result.inScopeAdIds.filter(a => !piByAd.has(a));
  const merchants  = (rs: MissingStepRow[]) => new Set(rs.map(m => m.adID)).size;
  const byExp = (rs: MissingStepRow[]) => [...rs.reduce((m, r) => m.set(expOf(r.adID), (m.get(expOf(r.adID)) ?? 0) + 1), new Map<string, number>())]
    .map(([k, n]) => `${k} ${n}`).join(" · ") || "—";
  const heldCodes = [...new Set(held.map(m => m.guard))].sort();
  const sumAoa: (string | number)[][] = [
    ["RETRIGGER-ONLY RUN", result.datasetLabel || "", ""],
    ["Population", result.population || "unstated", ""],
    ["Guardrail asked about", `${pris.map(p => "P" + p).join(", ")} · MISSING steps only · never-triggered only`, ""],
    [],
    ["", "Count", "Note"],
    ["Merchants pulled", result.allRows.length, ""],
    ["WordPress / Wix EXCLUDED (not read, on no sheet)", (result.platformExcluded?.length ?? 0), excludedBreakdown(result.platformExcluded ?? [])],
    ["  ↳ in scope (state matched)", result.inScope.length, `by experience: ${[...result.inScope.reduce((m, r) => { const e = expKey ? cellVal(r, expKey) || "(blank)" : "UNKNOWN"; return m.set(e, (m.get(e) ?? 0) + 1); }, new Map<string, number>())].map(([k, n]) => `${k} ${n}`).join(" · ")}`],
    ["  ↳ other state (re-filtered out)", result.outOfScope.length, ""],
    ["Indexed (step table read)", pi ? pi.length : "NOT RUN", pi ? "" : "No index run — every count below is UNKNOWN, not zero"],
    ["NOT indexed — UNKNOWN", pi ? notIndexed.length : "—", "'Not Indexed' sheet — never read as 'no missing steps'"],
    [],
    ["Missing-step rows", pi ? msRows.length : "UNKNOWN", `${merchants(msRows)} merchant(s)`],
    ["  ✔ Retrigger Now (missing + never triggered)", pi ? fire.length : "UNKNOWN", `${merchants(fire)} merchant(s) · ${byExp(fire)}`],
    ...heldCodes.map(c => [`  ✖ Held — ${c.replace(/^No — /, "")}`, held.filter(m => m.guard === c).length, ""] as (string | number)[]),
    [],
    ["Step Matrix — merchants", pi ? mxMerchants.length : "UNKNOWN", "one row per indexed merchant, one column per expected step"],
    ["  ↳ not Eligible — off the Step Matrix (still on Retrigger Now / Held)", pi ? mxNotElig.length : "—",
      pi ? [...mxNotElig.reduce((m, r) => m.set(eligOf(r.adID), (m.get(eligOf(r.adID)) ?? 0) + 1), new Map<string, number>())]
             .map(([k, n]) => `${k} ${n}`).join(" · ") || "none" : "only isEligible = Eligible is on the grid — the full export's rule"],
    ...mxFleetWide.map(f => [`  ↳ MISSING fleet-wide: ${f.step}`, `${f.missing} of ${f.scanned} (${Math.round(f.pct * 100)}%)`,
      "Excluded from 'Missing excl. Enrichment' only — derived from THIS population, so on Waitlisted it may be a step that simply has not run yet"] as (string | number)[]),
    [],
    ["Write path", `Merchant Fixer → segment '${mfSegName}' with P5 ticked — the same gate re-decides each step before it POSTs`, ""],
    ["Not gated (reported as columns)", "Experience · Platform · Safety · Eligibility · merchant-side blocker", ""],
  ];
  const ru = realUnsafeRows(result);
  const ruDelta = realUnsafeDeltaOf(result, ru);
  sumAoa.push([], ...realUnsafeSummaryAoa(ru, ruDelta));
  const wsSum = XLSX.utils.aoa_to_sheet(sumAoa);
  wsSum["!cols"] = [{ wch: 48 }, { wch: 60 }, { wch: 80 }];
  XLSX.utils.book_append_sheet(wb, wsSum, "Summary");
  if (result.retriggerOnly?.workbook === "bugfix") appendBugFixingSheets(wb, wsSum, result, pi, msRows, rowByAd);
  if (result.retriggerOnly?.workbook === "pending") {
    const pw = pendingWorklistAoa(result, pi, msRows, rowByAd);
    const ws = XLSX.utils.aoa_to_sheet(pw.aoa);
    ws["!cols"] = PENDING_WORKLIST_WIDTHS.map(wch => ({ wch }));
    addAutoFilter(ws);
    XLSX.utils.book_append_sheet(wb, ws, "Pending Worklist");
    XLSX.utils.sheet_add_aoa(wsSum, [[], ...pw.summary], { origin: -1 });
  }

  const head = ["adID", "Platform", "Experience", "State", "Pri", "Missing Step", "Step Key (retrigger API)",
                "Auto-Retrigger (guardrail)", "Guardrail Reason", "Last Triggered", "Triggered (times)", "Trigger Source",
                "Trigger DISCARDED (Discussion)", "Safety", "Eligibility", "Merchant-side blocker"];
  const line = (m: MissingStepRow): (string | number)[] => { const c = msTriggerCells(m); return [
    m.adID, platformOf(m.adID), expOf(m.adID), m.state, m.pri, m.step, m.stepKey || "(not retriggerable)",
    m.guard, m.guardWhy, c.last, m.triggerCount, c.source,
    c.discarded, safetyOf(m.adID), eligOf(m.adID), mbOf(m.adID),
  ]; };
  const widths = [{ wch: 42 }, { wch: 12 }, { wch: 12 }, { wch: 14 }, { wch: 6 }, { wch: 34 }, { wch: 28 },
                  { wch: 34 }, { wch: 90 }, { wch: 22 }, { wch: 10 }, { wch: 26 }, { wch: 60 }, { wch: 16 }, { wch: 14 }, { wch: 50 }];
  for (const [name, rs] of [["Retrigger Now", fire], ["Held by Guardrail", held]] as const) {
    const ws = XLSX.utils.aoa_to_sheet([head, ...rs.map(line)]);
    ws["!cols"] = widths;
    addAutoFilter(ws);
    XLSX.utils.book_append_sheet(wb, ws, name);
  }

  // Step Matrix (2026-10-16, ops) — the same builder as the full export, over every indexed
  // merchant of THIS population. Merchant-side blocked rows are KEPT (unlike the full export):
  // the retrigger list above keeps them too, and the grid must show the steps of every row it
  // lists. Fleet-wide MISSING is derived over this population, per run, as everywhere else.
  appendStepMatrixSheet(wb, stepMatrixAoa(mxMerchants, a => cellVal(rowByAd.get(a) ?? {}, statusKey), mxGapByAd,
    new Set(mxFleetWide.map(f => f.step))));

  // ── Onboarding Partial / In Progress (2026-10-22, ops: "Waitlisted has a lot of errors —
  // track what the Onboarding tab says, Partially Onboarded or In Progress"). Same builder
  // as the full export; merchant-side rows KEPT, as everywhere on this workbook.
  const op = onboardingProgressAoa([...(pi ?? [])], a => rowByAd.has(a) ? cellVal(rowByAd.get(a)!, statusKey) : undefined);
  {
    const ws = XLSX.utils.aoa_to_sheet(op.aoa);
    ws["!cols"] = ONB_PROGRESS_WIDTHS;
    addAutoFilter(ws);
    XLSX.utils.book_append_sheet(wb, ws, "Onboarding Partial-In Progress");
  }

  // ── Merchant-Side Ingestion + ProductIngestion Errors (2026-11-05, ops: "for the
  // Waitlisted run I want to see the ProductIngestion error, to see if it is blocked by
  // merchant"). The sheet is the full export's builder; the error list is every ingestion
  // error with its owner, so "not the merchant's" is answered too. No index run ⇒ both
  // headers say NOT RUN — an empty sheet is never "nobody is blocked".
  const stateOfAd = (a: string) => cellVal(rowByAd.get(a) ?? {}, statusKey);
  const msi = merchantSideIngestionSheet({
    pi: [...(pi ?? [])], piOutOfScope: [], stateOf: stateOfAd, hasExpKey: !!expKey,
    foundIn: `Found in this pull (${result.datasetLabel || "retrigger-only run"}) — merchant side, theirs to fix`,
    scopeHeader: pi ? `Scope — this pull only (${result.population || "population unstated"}); no out-of-scope sweep on a retrigger-only run`
                    : "Scope — ⚠ NO INDEX RUN: ingestion UNKNOWN for every merchant, not zero",
  });
  addAutoFilter(msi.ws);
  XLSX.utils.book_append_sheet(wb, msi.ws, "Merchant-Side Ingestion");

  const ING_ORDER: Record<string, number> = { REVIEW: 0, JSON: 1, Merchant: 2, Ours: 3 };
  const ie = ingestionErrorRows([...(pi ?? [])].filter(r => rowByAd.has(r.adID)))
    .sort((a, b) => ING_ORDER[a.cls.verdict] - ING_ORDER[b.cls.verdict] || a.adID.localeCompare(b.adID) || a.step.localeCompare(b.step));
  {
    const ws = XLSX.utils.aoa_to_sheet([
      ["adID", "Platform", "Experience", "State",
       pi ? "Owner (REVIEW → JSON → Merchant → Ours) — confirm before escalating" : "Owner — ⚠ NO INDEX RUN: UNKNOWN, not zero",
       "Merchant-Side Blocked?", "Step", "Step Status", "Verification", "Cause", "What To Do", "Cause Determined?", "Error (verbatim)"],
      ...ie.map(x => {
        const mb = merchantIngestBlocker(piByAd.get(x.adID));
        return [x.adID, platformOf(x.adID), expOf(x.adID), stateOfAd(x.adID), x.cls.verdict,
          mb ? `YES — ${mb.label}` : "No — no merchant-side rule matched any ingestion error",
          x.step, x.stepStatus, x.verified, x.cls.label, x.cls.action,
          x.cls.determined ? "Yes" : "NO — investigate first", x.error];
      }),
    ]);
    ws["!cols"] = [{ wch: 42 }, { wch: 12 }, { wch: 12 }, { wch: 14 }, { wch: 14 }, { wch: 50 }, { wch: 30 }, { wch: 14 },
                   { wch: 30 }, { wch: 50 }, { wch: 70 }, { wch: 22 }, { wch: 100 }];
    addAutoFilter(ws);
    XLSX.utils.book_append_sheet(wb, ws, "ProductIngestion Errors");
  }
  const ieBy = (v: string) => new Set(ie.filter(x => x.cls.verdict === v).map(x => x.adID)).size;

  // ── Readiness (+ the Safety Check columns, folded in 2026-12-02) ────────────────
  const rd = retriggerReadiness(result, pi);
  {
    const ws = XLSX.utils.aoa_to_sheet(rd.readinessAoa);
    ws["!cols"] = [{ wch: 42 }, { wch: 12 }, { wch: 12 }, { wch: 14 }, { wch: 10 }, { wch: 60 }, { wch: 22 }, { wch: 18 },
                   { wch: 14 }, { wch: 14 }, { wch: 30 }, { wch: 16 }, { wch: 70 }, { wch: 50 },
                   { wch: 16 }, { wch: 70 }, { wch: 22 }, { wch: 16 }, { wch: 22 }, { wch: 8 }];
    addAutoFilter(ws);
    XLSX.utils.book_append_sheet(wb, ws, "Readiness");
  }
  appendRealUnsafeSheet(wb, ru, ruDelta);
  appendNotEligibleSafeSheet(wb, notEligibleSafeOnboardedRows(result));
  const br = blockRevertRows(result, pi);
  appendBlockRevertSheet(wb, br);
  XLSX.utils.sheet_add_aoa(wsSum, [
    [],
    ...blockRevertSummaryAoa(br),
    [],
    ["MERCHANT-SIDE INGESTION ('Merchant-Side Ingestion') — merchants", pi ? msi.stats.total : "UNKNOWN", pi ? msi.stats.byKind.map(([k, n]) => `${k} ${n}`).join(" · ") || "none matched" : "no index run"],
    ["  ↳ cause UNDETERMINED (confirm before moving)", pi ? msi.stats.undetermined : "—", ""],
    ["  ↳ ⚠ also carries an error that is OURS", pi ? msi.stats.alsoOurs : "—", "filter '⚠ Also OURS' on that sheet"],
    ["INGESTION ERRORS ('ProductIngestion Errors') — rows", pi ? ie.length : "UNKNOWN", pi ? `${new Set(ie.map(x => x.adID)).size} merchant(s) · one row per merchant × ingestion step` : "no index run"],
    ...(["Merchant", "Ours", "JSON", "REVIEW"] as const).map(v => [`  ↳ ${v} — merchants`, pi ? ieBy(v) : "—",
      v === "REVIEW" ? "no rule matches this wording — nobody has decided whose it is" : v === "JSON" ? "parser trace — unattributed by design" : ""] as (string | number)[]),
    [],
    ["ONBOARDING TAB — Partial / In Progress ('Onboarding Partial-In Progress')", pi ? op.partial + op.inProgress : "UNKNOWN", "only the portal's own not-finished verdict — Fully Onboarded / no verdict are not listed"],
    ["  ↳ Partial", pi ? op.partial : "—", ""],
    ["  ↳ In Progress", pi ? op.inProgress : "—", ""],
    [],
    ["READINESS ('Readiness') — merchants with ≥1 signal not green", rd.notGreen, `of ${rd.total} · ${rd.bySignal}`],
    ["SAFETY CHECK ('Readiness', columns 'Safety Retrigger?' …)", rd.total, ""],
    ["  ✔ Not Run — RETRIGGER (filter Safety Retrigger? = YES)", rd.safetyNotRun, `Merchant Fixer → segment '${mfSegName}' · tick ONLY Safety · 'Not Run only' ON · P5 ticked. The fixer re-reads readiness before each write`],
    ["  ? UNKNOWN — readiness not read (never retriggered)", rd.safetyUnknown, "re-run the pull; an unread payload is never treated as Not Run"],
    ["  ✖ Check already ran (any verdict)", rd.safetyRan, rd.safetyVerdicts],
  ], { origin: -1 });

  const wsNi = XLSX.utils.aoa_to_sheet([
    ["adID", "Platform", "Experience", "State", "Why it is here"],
    ...notIndexed.map(a => [a, platformOf(a), expOf(a), cellVal(rowByAd.get(a) ?? {}, statusKey),
      pi ? "No step table read — missing steps UNKNOWN" : "No index run yet — missing steps UNKNOWN"]),
  ]);
  wsNi["!cols"] = [{ wch: 42 }, { wch: 12 }, { wch: 12 }, { wch: 14 }, { wch: 50 }];
  addAutoFilter(wsNi);
  XLSX.utils.book_append_sheet(wb, wsNi, "Not Indexed");
  resolvedSinceLastRunSheet(wb, result, result.adIdKey);

  return writeXlsx(wb);
}

export async function buildOutputExcel(result: ParsedResult, pi: PiRow[] | null, piBlocked: PiRow[] | null = null, piOutOfScope: PiRow[] | null = null): Promise<Buffer> {
  // A retrigger-only run exports ONLY the missing-step retrigger list (2026-10-15, ops).
  if (result.retriggerOnly) return buildRetriggerOnlyExcel(result, pi);
  const {
    headers, inScope, outOfScope, notEligible,
    brandVoiceMissing, clientConfigMissing,
    adIdKey, statusKey, cosmosKey, safetyKey, e2Key, bvKey, ccKey,
    date,
  } = result;

  // Merchant creation date (from CosmosMetadata.createdAt) — for new-merchant filtering.
  const createdOf = (row: RawRow): string =>
    cosmosKey ? ymd(extractCosmosCreatedAt(cellVal(row, cosmosKey))) : "";

  // Enrichment issues — single readiness-based source (live preferred). InProgress
  // (Queued/InProgress) is split out of Missing.
  const enr = enrichmentIssueRows(result, pi);
  // Split Failed/InProgress/Missing by state set — enrichment is not applied to
  // non-shipped merchants (Shipped+Flighting vs Merchant Testing vs Other).
  const enrGroups = enrichmentByGroup(enr, result.statusKey);

  // MERCHANT-SIDE BLOCKED is treated as fully out of scope — the actionable in-scope
  // denominator for every rate/readiness metric excludes them. Widened 2026-08-31 from the
  // credential case alone to every merchant-side ingest blocker.
  // (enr.merchantBlocked is [] until the index run supplies `pi`, so pre-run = full set.)
  const merchantBlockedN  = enr.merchantBlocked.length;
  const actionableInScope = Math.max(0, inScope.length - merchantBlockedN);

  // Shipped + all readiness green (requires live run; [] without pi).
  const baReady = computeBaUpgradeReady(result, pi);
  // Shipped/Flighting + all readiness green but last test FAILED (requires live run),
  // split into the actionable retest list vs. the not-testable (JS disabled) and
  // onboarding-enrichment-disagreement carve-outs. Still the basis for every count in
  // Summary / Visual Summary / the hub tiles — the sheet below is wider than this.
  const { retest: greenTestFailed, notTestable: notTestableRows, enrMismatch: enrMismatchRows } = computeGreenTestFailedSplit(result, pi);

  // ── Onboarding tab columns, shared by every per-merchant sheet ─────────────────
  // The portal's Onboarding tab is the authority on step state, so every sheet that
  // describes a merchant's problem carries the SAME four values in the SAME wording —
  // no sheet paraphrases the tab in its own dialect. Blank/N-A only when there is no
  // live index run (no PiRow) or the payload reported nothing.
  // The full 13-line tab dump is the largest cell in the workbook, so it is NOT repeated
  // on every sheet: secondary sheets get the LITE block (the header values + just the
  // failed/skipped lines), and the full dump appears only where you actually work a
  // merchant — the Test Failed sheet — with the whole tab one sheet away as "Onboarding
  // Steps". Same helpers either way, so the wording can never diverge.
  const onbFor = (adID: string): (string | number)[] => onbCells(piByAd.get(adID));
  // Test Failed only — the lite block plus the whole tab in one Wrap-Text cell.
  const ONB_HEADERS_FULL = [...ONB_HEADERS, "Onboarding Tab (all steps)"];
  const ONB_WIDTHS_FULL  = [...ONB_WIDTHS, { wch: 90 }];
  const onbCellsFull = (pr: PiRow | undefined): (string | number)[] => [...onbCells(pr), onboardingTabView(pr)];

  // ── Test Failed sheet inputs ───────────────────────────────────────────────────
  // EVERY failed test in ANY state, plus the out-of-scope Blocked-on-Merchant merchants
  // (queried by the index run for this sheet alone — see launchIndexRun). `tfPiByAd`
  // merges both PiRow sets so one row renderer serves both; nothing else reads it.
  const tfPiByAd = new Map([...(pi ?? []), ...(piBlocked ?? [])].map(r => [r.adID, r]));
  const failedTest = (row: RawRow): boolean =>
    tfPiByAd.get(cellVal(row, adIdKey))?.testStatus === "fail";
  // MERCHANT-SIDE BLOCKED never reaches this sheet (2026-08-31). A store whose catalog
  // cannot ingest until the merchant acts is not a retest candidate in ANY state, and it
  // was the loudest population here — the credential rows were already called out by name.
  // ⚠ This DOES move the sheet away from the portal's raw Test Failed count. The excluded
  // number is named in the Summary and the run log, so the portal figure is still
  // reconcilable: portal ≈ sheet + merchantBlockedTestFailed.
  const tfMerchantBlocked = (row: RawRow): boolean =>
    isMerchantBlocked(tfPiByAd.get(cellVal(row, adIdKey)));
  // JS DISABLED never reaches this sheet either (2026-09-22, ops). The harness cannot run
  // on a storefront with JavaScript disabled, so the portal's "fail" is not a regression —
  // it is a test that never happened, and it was sitting at the top of a sheet people work
  // from. It used to be carried with `Testable = No — JS disabled`; a column nobody filters
  // is not a carve-out.
  //
  // ⚠ Only a KNOWN-disabled store is cut: `isNotTestable` needs the failure timeline to SAY
  // so (NOT_TESTABLE_RE). A merchant whose timeline was never read is UNKNOWN and STAYS on
  // the sheet — unknown is never rendered as "not testable".
  //
  // Removed, never dropped: counted in the Summary and the run log, and every one of them
  // is still on "Readiness" with its test result, so nothing is invisible.
  const tfNotTestable = (row: RawRow): boolean =>
    !!jsDisabledReason(tfPiByAd.get(cellVal(row, adIdKey)), row);
  const testFailedAllInScope = dedupeByAdId(result.inScope.filter(failedTest), adIdKey);
  const testFailedAllBlocked = dedupeByAdId(result.blockedOnMerchant.filter(failedTest), adIdKey);
  const testFailedInScope = testFailedAllInScope.filter(r => !tfMerchantBlocked(r) && !tfNotTestable(r));
  const testFailedBlocked = testFailedAllBlocked.filter(r => !tfMerchantBlocked(r) && !tfNotTestable(r));
  const testFailedMerchantBlockedN =
    testFailedAllInScope.filter(tfMerchantBlocked).length +
    testFailedAllBlocked.filter(tfMerchantBlocked).length;
  // Counted on its own: a JS-disabled store is a different conversation from a merchant-side
  // ingest block, and summing the two would hide both.
  const testFailedJsDisabled = [...testFailedAllInScope, ...testFailedAllBlocked]
    .filter(r => !tfMerchantBlocked(r) && tfNotTestable(r));
  const testFailedJsDisabledN = testFailedJsDisabled.length;
  // Green on EVERY readiness signal, regardless of state — the "All Readiness Green"
  // column. computeGreenReady's own state filter is bypassed (`() => true`) because this
  // sheet spans states it was never scoped to.
  const greenAdIds = new Set(
    (pi ? computeGreenReady(result, pi, () => true) : []).map(r => cellVal(r, adIdKey)),
  );
  // Filled by the "Shipped - Why Not BA" sheet below (index-run only) so the Summary can
  // report the cross-tab without recomputing it from a second, drift-prone copy.
  let shippedWhyStats: { total: number; greenClean: number; greenGaps: number; notGreen: number; notIndexed: number } | null = null;
  // Client-blocked merchants removed from the step-table sheets (Step Gaps · Step Matrix ·
  // Merchant Testing - Onb Errors). Recorded so the Summary can say how many left, rather
  // than the sheets quietly shrinking.
  let stepSheetExcluded: { clientBlocked: number; adIDs: string[] } = { clientBlocked: 0, adIDs: [] };
  // Filled by the "Enrichment Skipped (Discussion)" sheet so the Summary reports the discarded
  // retriggers rather than leaving them on one sheet nobody has a reason to open.
  let e2OnlyStats: { only: number; other: number; unknown: number } | null = null;
  let onbProgressStats: { partial: number; inProgress: number } | null = null;
  let enrichSkipStats: { merchants: number; noOp: number; discarded: number; discardedMerchants: number;
                         byCheck: Record<EnrichSkipCheckVerdict, number> } | null = null;
  // Enrichment-tab stage failures over the WHOLE indexed, non-merchant-blocked population — a
  // stale stage needs no skip to exist (2026-11-23, ops: "how many share 2kz47j-xk's pattern").
  let enrichTabStats: { read: number; unread: number; noConfig: number; failed: number; stale: number;
                        staleSkipped: number; byStage: [string, number][]; staleByReason: [string, number][] } | null = null;
  // Filled by "Enrichment Not Started" — per side, for the Summary.
  let enrichStallOffSheet: string[] = [];
  let enrichStallStats: { total: number; index: number; enrichment: number; unknown: number; expected: number;
                          aecMissing: number; inSummary: number; merchantBlocked: number } | null = null;
  // Filled by "SemantIQ UI Mismatch" — reported in the Summary per check.
  let uiMismatchStats: { scanned: number; unread: number; merchants: number; byCheck: [UiMismatchCheck, number][] } | null = null;
  // Merchants taken off the onboarding-failure surfaces because the portal reports
  // `isCompletedSuccessfully: true`. Filled by those sheets, reconciled in the Summary.
  const onbCompleteIgnored: { onboardingFailures: string[]; merchantTesting: string[] } = { onboardingFailures: [], merchantTesting: [] };
  // Filled by the "Merchant-Side Ingestion" sheet (index-run only) so the Summary and the
  // run log report the same numbers the sheet does. `null` means the sheet was not built
  // — no index run — which is NOT the same as "zero merchant-side blockers".
  let jsonReviewStats: {
    rows: number; merchants: number; byField: [string, number][];
  } | null = null;
  let errorCatalogStats: {
    total: number; review: number; merchant: number; ours: number; reviewTop: string[];
  } | null = null;
  // Filled by the Step Gaps / Merchant Testing sheets so the Summary reports exactly what
  // those sheets show. `fleetWide` = steps MISSING for (almost) the whole run: a stale
  // expectation, reported with its share, never silently dropped.
  let gapShapeStats: {
    fleetWide: { step: string; missing: number; scanned: number; pct: number }[];
    /** Per STATE — Processing and Shipped are tracked exactly like Merchant Testing. */
    byState: { state: string; scanned: number; withRealMissing: number; byStep: [string, number][] }[];
  } | null = null;
  let merchantIngestStats: {
    total: number; undetermined: number; alsoClientBlocked: number;
    alsoOurs: number; oursAds: string[]; byKind: [string, number][];
    // The opt-in out-of-scope sweep. `probed: null` = it did not run (UNKNOWN).
    outOfScopeRows: number; probed: number | null;
  } | null = null;
  // ── Missing steps + enrichment failures (Processing / Merchant Testing work) ───
  // The retrigger ledger is read ONCE per export — every missing-step row asks it whether
  // that step was already fired, and when.
  const trHistory   = retriggerHistory();
  const stepCooldown = guardConfig().stepCooldownHours;
  // The guardrail columns are evaluated against the DEFAULT priority scope (P1-P3). The
  // sheet still carries every row — a P4/P5 merchant is listed with its data and its band,
  // it is simply never marked auto-fireable. Removed, never dropped.
  const msPriorities = msPrioritiesOf(result);
  const msRows      = missingStepRows(result, pi, trHistory, stepCooldown, msPriorities);
  const enrFailedRows = enrichmentFailedRows(result, pi);
  // Safety blocks ruled a FALSE POSITIVE whose merchant never reached Merchant Testing or
  // Shipped. Scanned over ALL rows — these merchants are out of scope everywhere else.
  const clearedRows        = safetyClearedNotProgressed(result, pi, piBlocked);
  const clearedOutsideN    = safetyClearedNotProgressed(result, pi, piBlocked, "outside").length;
  const clearanceNoVerdict = safetyClearanceRequestedNoVerdict(pi);
  const msActionable = msRows.filter(m => m.action.startsWith("Yes"));
  const msExpected   = msRows.filter(m => m.expected);

  // The two variations — one shared rule (see computeTestFailedVariations), so the sheets,
  // the Summary and the run log can never be cut from different definitions.
  const tfVar = computeTestFailedVariations(result, pi, piBlocked);
  // Same green gate, but trusting the portal's "Fully Onboarded" rollup over the stale
  // onboarding errors it still carries. The strict column stays on the sheet beside it so
  // the two readings sit side by side and neither is quietly substituted for the other.
  const greenRelaxedAdIds = tfVar.relaxedGreen;
  const tfV1Set = new Set(tfVar.v1);
  const tfVariation = (adID: string, blockedScope: boolean): 1 | 2 =>
    !blockedScope && tfV1Set.has(adID) ? 1 : 2;

  /** The variation with its reason — a bare "2" would not say what to fix. */
  const tfVariationLabel = (adID: string, blockedScope: boolean): string => {
    if (blockedScope) return "2 — out of scope (Blocked on Merchant), readiness never evaluated";
    const pr = tfPiByAd.get(adID);
    if (tfVariation(adID, blockedScope) === 1) return "1 — Green + Fully Onboarded";
    const why = [
      greenRelaxedAdIds.has(adID) ? "" : "readiness not green",
      // UNKNOWN and "no" stay apart: one needs a portal check, the other needs onboarding work.
      pr?.onboardingFully === true ? ""
        : pr?.onboardingFully === false ? "onboarding not complete (portal rollup)"
        : "onboarding status unknown (portal published no rollup verdict)",
    ].filter(Boolean).join(" · ");
    return `2 — ${why || "not green"}`;
  };

  const tfV1Count      = tfVar.v1.length;
  const tfV2Count      = tfVar.v2.length;
  /** Merchants that reach V1 ONLY because stale onboarding errors were ignored. */
  const tfV1ByIgnoring = tfVar.v1ByIgnoring.length;

  // Shopify state/test/enrichment readiness, all in-scope states (requires live run).
  const stateRows = computeStateReadiness(result, pi);
  const greenNotRun = greenTestNotRun(result, pi);

  const wb = XLSX.utils.book_new();

  // ── The merchant-side carve-out, in ONE place ──────────────────────────────────
  // Every sheet below filters through these. Defined here rather than per-sheet because
  // the first cut applied it sheet-by-sheet and missed six of them — the excluded
  // merchants were off the work sheets but still on Index, Readiness,
  // Product_Index_Failures_List, Onboarding Failures, Failure Rollup and Verification.
  //
  // `pi` is null before an index run, so nothing is excluded then: the carve-out needs the
  // onboarding payload to know who is blocked, and guessing would be worse than showing.
  const mbByAd = new Map((pi ?? []).map(r => [r.adID, isMerchantBlocked(r)]));
  /** Is this adID merchant-side blocked (and therefore off every work surface)? */
  const mbAd  = (adID: string): boolean => mbByAd.get(adID) === true;
  /** Same question, given the PiRow the sheet is already holding. */
  const mbRow = (r: PiRow): boolean => mbAd(r.adID);
  const notMb = (row: RawRow): boolean => !mbAd(cellVal(row, adIdKey));

  // Clarity project link per merchant — computed ONCE and read by both the "No Clarity
  // Project" sheet and the Summary, so the two cannot disagree. `mbAd` is passed so a
  // merchant-side blocked row says so instead of reading as in-scope work.
  const clarityGaps = clarityProjectGaps(result, mbAd);

  // Sheet 1 — Index (all in-scope rows, all original columns, minus the carve-out)
  // The verbatim SafetyCheckStatus stays (every original column); `Safety (Portal)` beside it
  // is what SemantIQ means — an ATS override reads Cleared whatever the automated verdict.
  const sfAt = safetyKey ? headers.indexOf(safetyKey) : -1;
  const idxHeaders = sfAt >= 0 ? [...headers.slice(0, sfAt + 1), SAFETY_PORTAL_COL, ...headers.slice(sfAt + 1)] : headers;
  const idxRows = inScope.filter(notMb).map(r => sfAt < 0 ? r
    : { ...r, [SAFETY_PORTAL_COL]: safetyShown(cellVal(r, safetyKey), cosmosKey ? cellVal(r, cosmosKey) : "") || "Not Run" });
  buildSheet(wb, "Index", idxHeaders, idxRows, adIdKey);

  // Sheet 1a — Not Eligible (Out of Scope) — main-scope merchants whose CosmosMetadata
  // `isEligible` is anything but "Eligible" (2026-09-11, per ops). They are on NO other sheet.
  // Worst-first by bucket; the raw value is carried verbatim so a new spelling is visible, not
  // guessed. Written even when EMPTY — "no rows" must read as "every merchant is Eligible".
  {
    const ORDER: Record<EligibilityBucket, number> = { "Not Eligible": 0, "In Progress": 1, "Unknown": 2, "Other": 3, "Eligible": 9 };
    const ne = dedupeByAdId(notEligible, adIdKey)
      .map(row => {
        const raw = cosmosKey ? extractCosmosEligibility(cellVal(row, cosmosKey)) : "";
        return { row, raw, bucket: eligibilityBucket(raw) };
      })
      .sort((a, b) => ORDER[a.bucket] - ORDER[b.bucket] || cellVal(a.row, adIdKey).localeCompare(cellVal(b.row, adIdKey)));
    const neAoa: (string | number)[][] = [[
      "adID", "Eligibility", "isEligible (CosmosMetadata, verbatim)", "Status", "Cosmos Status",
      "SafetyCheckStatus", "Created", "Why It Is Out of Scope",
    ]];
    for (const x of ne) {
      neAoa.push([
        cellVal(x.row, adIdKey),
        x.bucket,
        x.raw || (cosmosKey ? "(key absent or unreadable)" : "(no CosmosMetadata column)"),
        cellVal(x.row, statusKey),
        cosmosKey ? extractCosmosStatus(cellVal(x.row, cosmosKey)) : "",
        safetyKey ? safetyShown(cellVal(x.row, safetyKey), cosmosKey ? cellVal(x.row, cosmosKey) : "") : "",
        createdOf(x.row),
        x.bucket === "Unknown" ? "isEligible could not be read — UNKNOWN is never treated as Eligible"
          : x.bucket === "Other" ? `isEligible is "${x.raw}" — a value nobody has classified; only "Eligible" is in scope`
          : `isEligible is "${x.raw}" — only "Eligible" is in scope`,
      ]);
    }
    const wsNe = XLSX.utils.aoa_to_sheet(withPlatformCol(neAoa));
    wsNe["!cols"] = [{ wch: 42 }, { wch: 12 }, { wch: 14 }, { wch: 30 }, { wch: 18 }, { wch: 14 }, { wch: 18 }, { wch: 12 }, { wch: 80 }];
    addAutoFilter(wsNe);
    XLSX.utils.book_append_sheet(wb, wsNe, "Not Eligible (Out of Scope)");
  }

  // Sheet 1a-ii — No Clarity Project — merchants the SemantIQ Overview shows without a
  // Clarity project (2026-09-22, ops). Read off CosmosMetadata.clarityProjectId, the same
  // field team-map resolves per adID, so the whole fleet is covered with no extra request.
  //
  // EVERY state is scanned and the scope rides in a COLUMN: a merchant with no project has
  // none whatever list we keep them on. Nothing here excludes anybody — no other count moves.
  // MISSING and UNKNOWN are separate verdicts and are never summed into one "gap" number.
  {
    const cg = clarityGaps;
    const cgAoa: (string | number)[][] = [[
      "adID",
      // The population goes in the COLUMN HEADER (same reason as Merchant-Side Ingestion's
      // Scope header): an autofilter would sort a footer note in with the data, and "no
      // rows" must never be readable as "the check did not run".
      cg.hasCosmosColumn
        ? `Clarity Project — ${cg.scanned} merchant(s) scanned: ${cg.linked} linked · ${cg.missing} MISSING · ${cg.unknown} UNKNOWN` +
          ` · ${cg.carvedOut} gap(s) on carved-out merchants COUNTED here, NOT listed (out of main scope, not eligible, or merchant-side blocked)`
        : "Clarity Project — ⚠ NO CosmosMetadata COLUMN: every row is UNKNOWN, nothing here is a finding",
      "Clarity Project ID", "Band", "Status", "isEligible", "Created",
      "Why", "CosmosMetadata (clipped)",
    ]];
    for (const r of cg.rows) {
      cgAoa.push([
        r.adID, r.state, r.projectId || "(none)",
        r.band, r.status, r.eligibility, r.created, r.reason, r.cosmosRaw,
      ]);
    }
    const wsCg = XLSX.utils.aoa_to_sheet(withPlatformCol(cgAoa));
    wsCg["!cols"] = [{ wch: 42 }, { wch: 14 }, { wch: 12 }, { wch: 30 }, { wch: 34 }, { wch: 12 }, { wch: 22 },
                     { wch: 16 }, { wch: 22 }, { wch: 92 }, { wch: 60 }];
    addAutoFilter(wsCg);
    XLSX.utils.book_append_sheet(wb, wsCg, "No Clarity Project");
  }

  // Sheet 1b — Readiness — one row per in-scope brand, every export-derived
  // readiness signal in one place. Product Index is NOT here: it is not in the
  // export and is scraped live from the debug browser (see Product_Index_* sheets).
  const bvMissingSet = new Set(brandVoiceMissing.map(r => cellVal(r, adIdKey)));
  const ccMissingSet = new Set(clientConfigMissing.map(r => cellVal(r, adIdKey)));
  const piByAd       = new Map((pi ?? []).map(r => [r.adID, r]));
  // The test outcome rides here since 2026-12-02 — "State Readiness" was the same merchants
  // (computeStateReadiness: in scope, merchant-side blocked out) with the test columns, so it
  // was folded in. No index run ⇒ the test columns read UNKNOWN, never "Not Run".
  const srByAd = new Map(stateRows.map(r => [r.adID, r]));
  const readyCols = ["adID", "Platform", "Status", "Merchant Created", "SafetyCheck", "EnrichmentStage2", "BrandVoice", "ClientConfig", "Webhooks", "Next Step",
                     "Test Result", "Test Bucket", "JS Disabled", "Last Test At", "Duration", "Session", "Test Status Note", "Test Timeline"];
  const readySeen = new Set<string>();
  const readyAoa: (string | number)[][] = [readyCols];
  for (const row of inScope) {
    const adID = cellVal(row, adIdKey);
    if (!adID || readySeen.has(adID)) continue;
    if (mbAd(adID)) continue;             // merchant-side blocked — off every work sheet
    readySeen.add(adID);
    const piRow     = piByAd.get(adID);
    const e2v       = enrichmentVerdictFor(piRow, e2Key ? cellVal(row, e2Key) : "");
    const bvMissing = bvMissingSet.has(adID);
    const ccMissing = ccMissingSet.has(adID);
    readyAoa.push([
      adID,
      platformOf(adID),
      cellVal(row, statusKey),
      createdOf(row),
      safetyKey ? safetyShown(cellVal(row, safetyKey), cosmosKey ? cellVal(row, cosmosKey) : "") : "",
      e2v,
      bvMissing ? "Missing" : "Enabled",
      ccMissing ? "Missing" : "Enabled",
      webhookLabel(piRow),
      nextStep({ e2: e2v, bvMissing, ccMissing, pi: piRow }),
      ...((sr) => sr
        ? [sr.testResult, sr.bucket, sr.jsDisabled, sr.testFinishedAt, sr.testDuration, sr.testSession, sr.testNote, sr.testTimeline]
        : [pi ? "UNKNOWN — not indexed" : "UNKNOWN — no index run", "", "", "", "", "", "", ""])(srByAd.get(adID)),
    ]);
  }
  const wsReady = XLSX.utils.aoa_to_sheet(readyAoa);
  wsReady["!cols"] = [{ wch: 42 }, { wch: 12 }, { wch: 18 }, { wch: 16 }, { wch: 16 }, { wch: 16 }, { wch: 12 }, { wch: 12 }, { wch: 12 }, { wch: 42 },
                      { wch: 12 }, { wch: 36 }, { wch: 44 }, { wch: 22 }, { wch: 10 }, { wch: 18 }, { wch: 36 }, { wch: 80 }];
  addAutoFilter(wsReady);
  XLSX.utils.book_append_sheet(wb, wsReady, "Readiness");

  // Sheet 2 — EnrichmentStage2 Issues — Failed + In Progress + Missing per the live
  // Readiness-tab verdict, GROUPED by state set (Shipped+Flighting / Merchant Testing /
  // Other) since enrichment is not applied to non-shipped merchants. The "State Group"
  // column is filterable; rows are ordered by group then verdict.
  // "Enrichment Blocker" surfaces WHY enrichment is not Completed: an upstream
  // ProductIngestion failure (e.g. "WooCommerce credentials not found for advertiser
  // <adID>") = a real blocker; or "Not shipped — rollout 0%" for Missing on a
  // non-shipped merchant, which is EXPECTED (enrichment only triggers once shipped; the
  // merchant owns their rollout %). Missing enrichment is only actionable for Shipped +
  // Flighting.
  //
  // ⚠ "Enrichment Blocker" IS NEVER BLANK (fixed 2026-08-22). It used to scan only steps
  // whose name matched /ingest/, so a merchant blocked on productIndexCreation, milvus*,
  // enrichmentTriggerIndex, shopPoliciesConfig or "Advertiser eligibility check" — or on a
  // step that is MISSING rather than failed — got an empty cell and read as "no known
  // cause". Every failed step is scanned now, missing steps are reported, and the two
  // genuinely-unknown cases (never indexed · Discussion unreadable) say so in words.
  // Filter "Blocker Source" to split the populations.
  //
  // Absorbed the "Enrichment Failed" sheet (2026-08-24): its only columns this sheet did
  // not already carry were the Onboarding-tab cross-check and the step timings, which are
  // now here. Filter `EnrichmentStage2 = Failed` to get that sheet back, in any state.
  // "Rollout %" = the newest APPLIED rollout from the Discussion (100 = ready for enrichment,
  // 0 = not live); blank when nothing was applied or the Discussion was not read — the
  // "Rollout" cell beside it says which, so blank is never read as 0.
  const rolloutPctCell = (pr: PiRow | undefined): string | number => rolloutPercent(pr) ?? "";
  // "Enrichment Not Started — index or enrichment?" rides here since 2026-12-02: every merchant
  // that sheet listed (1,487 on 2 Dec) was already a row here (1,496). enrichmentStallOf() names
  // the side exactly as before; a merchant that is not a not-started case reads "—".
  const stallOf = (r: RawRow) => {
    const pr = piByAd.get(cellVal(r, adIdKey));
    return enrichmentStallOf(pr, enrichmentVerdictFor(pr, e2Key ? cellVal(r, e2Key) : ""), cellVal(r, statusKey));
  };
  const e2Header = [adIdKey, statusKey, "State Group", "EnrichmentStage2", "Not Started — Whose Side?", "Why Blocked", "Rollout %", "Rollout",
                    "Blocker Source", "Enrichment Blocker", "Enrichment Skipped", "Enrichment Tab (Stages)", "Enrichment Failure Reason", "Enrichment Only?", "Other Issues Remaining",
                    "Enrichment (Onboarding)", "Enrichment Source Agreement", "Enrichment Step Timing",
                    "Enrichment Total Time (secs)", "Merchant Created",
                    "AdvertiserEnrichmentConfig", "'Already in Summary' Skips", "Product Index (steps)", "Enrichment Steps", "Evidence (verbatim)",
                    ...ONB_HEADERS];
  // "Is enrichment the ONLY issue, and what else remains?" Fleet-wide missing steps are a
  // stale expectation, not this merchant's issue — derived over the whole in-scope fleet, never
  // this sheet's rows: a real gap shared by everyone listed here would read as fleet-wide.
  const e2Rows = [...enr.failed, ...enr.inProgress, ...enr.missing];
  const e2GapOf = (ad: string) => stepGaps(piByAd.get(ad), platformOf(ad), agentKindOf(ad));
  const e2FleetWide = new Set(fleetWideMissingSteps(
    result.inScope.map(r => cellVal(r, adIdKey)).filter(a => !mbAd(a)).map(e2GapOf)).map(f => f.step));
  const e2BvBad = new Set(result.brandVoiceMissing.map(r => cellVal(r, adIdKey)));
  const e2CcBad = new Set(result.clientConfigMissing.map(r => cellVal(r, adIdKey)));
  const e2OnlyCheck = (r: RawRow) => {
    const ad = cellVal(r, adIdKey);
    const pr = piByAd.get(ad);
    return enrichmentOnlyCheck(pr, e2GapOf(ad), e2FleetWide, {
      brandVoiceMissing: e2BvBad.has(ad), clientConfigMissing: e2CcBad.has(ad),
      // A JS-disabled "fail" never RAN, so it is not a failed test.
      testFailed: pr?.testStatus === "fail" && !jsDisabledReason(pr, r),
    });
  };
  const e2Row = (r: RawRow, verdict: string) => {
    const ad = cellVal(r, adIdKey);
    const g  = stateGroup(cellVal(r, statusKey));
    const pr = piByAd.get(ad);
    const onb = onboardingEnrichmentStatus(pr);
    const only = e2OnlyCheck(r);
    const st = stallOf(r);
    return [ad, cellVal(r, statusKey), STATE_GROUP_LABELS[g], verdict,
            st ? st.side : "—", st ? st.why : "",
            rolloutPctCell(pr), rolloutLabel(pr),
            blockerSource(pr, g, verdict), enrichmentBlockerFor(pr, g, verdict),
            enrichmentSkipLabel(pr, cellVal(r, statusKey)), enrichmentTabLabel(pr), enrichmentFailureReasonCell(pr),
            only.verdict, only.issues.join("\n") || "None found",
            onb,
            // The two enrichment surfaces can disagree; where they do, say so on the row.
            verdict === "Completed" && onboardingEnrichmentVerdict(pr) !== "Completed"
              ? `disagree (Readiness=Completed · Onboarding=${onb})` : "agree",
            enrichmentTimingLabel(pr), enrichmentDurationSec(pr) ?? "N/A",
            createdOf(r),
            st ? st.aec : "", st ? st.inSummarySkips : "", st ? st.index : "", st ? st.enrichSteps : "", st ? st.evidence : "",
            ...onbFor(ad)];
  };
  const E2_GROUP_ORDER: StateGroup[] = STATE_GROUP_ORDER;
  const e2Aoa: (string | number)[][] = [e2Header];
  for (const g of E2_GROUP_ORDER) {
    const inG = (r: RawRow) => stateGroup(cellVal(r, statusKey)) === g;
    for (const r of enr.failed.filter(inG))     e2Aoa.push(e2Row(r, "Failed"));
    for (const r of enr.inProgress.filter(inG)) e2Aoa.push(e2Row(r, "In Progress"));
    for (const r of enr.missing.filter(inG))    e2Aoa.push(e2Row(r, "Missing"));
  }
  const wsE2 = XLSX.utils.aoa_to_sheet(withPlatformCol(e2Aoa));
  e2OnlyStats = e2Rows.reduce((s, r) => {
    const v = e2OnlyCheck(r).verdict;
    if (v.startsWith("UNKNOWN")) s.unknown++;
    else if (v.startsWith("Enrichment only")) s.only++;
    else s.other++;
    return s;
  }, { only: 0, other: 0, unknown: 0 });
  wsE2["!cols"] = [{ wch: 42 }, { wch: 14 }, { wch: 18 }, { wch: 16 }, { wch: 16 }, { wch: 14 }, { wch: 90 }, { wch: 10 }, { wch: 48 }, { wch: 26 }, { wch: 90 }, { wch: 70 }, { wch: 80 }, { wch: 60 },
                   { wch: 30 }, { wch: 70 }, { wch: 24 }, { wch: 44 }, { wch: 64 }, { wch: 26 }, { wch: 16 },
                   { wch: 22 }, { wch: 10 }, { wch: 60 }, { wch: 60 }, { wch: 80 }, ...ONB_WIDTHS];
  addAutoFilter(wsE2);
  stageSheet(wb, wsE2, "EnrichmentStage2 Issues");

  // ── Enrichment Skipped (Discussion) ───────────────────────────────────────────
  // The pipeline answers a trigger it will not run with "Enrichment was skipped (reason: …)",
  // posted by `enrichment_skipped_notification_processor`. Until 2026-09-15 that reason was
  // printed in ONE place — the Enrichment Blocker cell — where it was invisible twice over:
  //   · a merchant whose readiness reads Completed has no row on EnrichmentStage2 Issues at
  //     all (174 merchants with `already_triggered` on the 2026-09-15 fleet), and
  //   · a failed or MISSING step outranks the skip reason in that cell.
  // So a human retriggered the same merchant over and over — 27 of 31 triggers discarded on
  // the worst one — while every sheet still said "trigger it". This sheet is keyed by the
  // MERCHANT, not by the enrichment verdict, so the signal cannot be masked again.
  // Written even when EMPTY: "no rows" must read as "no trigger was ever discarded".
  {
    const statusOfAd = new Map(inScope.map(r => [cellVal(r, adIdKey), cellVal(r, statusKey)]));
    const rows = (pi ?? [])
      .filter(r => !mbRow(r))
      .map(r => ({ r, skips: r.enrichSkips ?? [], discarded: discardedTriggers(r) }))
      // not_live-only merchants with nothing discarded are the expected case — the Enrichment
      // Blocker's by-design branch already says so, and 1,000+ rows of it would bury the rest.
      .filter(x => x.discarded.length > 0 || x.skips.some(s => isNoOpSkipReason(s.reason)))
      // 2026-11-23 (ops): is the skip hiding an INDEX block or a Stage 2/3 failure? `enrichSkipCheck`
      // answers from the onboarding payload + the Enrichment tab; worst first.
      .map(x => ({ ...x, chk: enrichSkipCheck(x.r) }))
      .sort((a, b) => SKIP_CHECK_ORDER.indexOf(a.chk.verdict) - SKIP_CHECK_ORDER.indexOf(b.chk.verdict)
        || b.discarded.length - a.discarded.length || b.skips.length - a.skips.length || a.r.adID.localeCompare(b.r.adID));
    const esAoa: (string | number)[][] = [[
      "adID", "Status", "Skip Check", "Index Blocked?", "Enrichment Stage Failure", "Skip Check — Why",
      "Enrichment Tab (Stages)", "Enrichment Failure Reason", "Enrichment (Readiness)", "Rollout %", "Rollout", "Skips", "Latest Skip", "Latest Reason",
      "Reasons (all, counted)", "Manual Triggers", "Triggers DISCARDED", "Latest Discarded Trigger",
      "Verdict", "Latest Skip (verbatim)",
    ]];
    for (const { r, skips, discarded, chk } of rows) {
      const byReason = [...skips.reduce((m, s) => m.set(s.reason, (m.get(s.reason) ?? 0) + 1), new Map<string, number>())]
        .sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ×${n}`).join(" · ");
      const latest = skips[0];
      const d0 = discarded[0];
      const noOp = skips.some(s => isNoOpSkipReason(s.reason));
      esAoa.push([
        r.adID,
        statusOfAd.get(r.adID) ?? "",
        chk.verdict, chk.indexBlocked, chk.stageFailure || "none", chk.why,
        enrichmentTabLabel(r), enrichmentFailureReasonCell(r),
        r.readinessEnrichmentStatus || "(not read)",
        rolloutPctCell(r), rolloutLabel(r),
        skips.length,
        latest ? fmtPortalTs(latest.ts) || latest.ts : "",
        latest ? latest.reason : "",
        byReason,
        (r.manualTriggers ?? []).length,
        discarded.length,
        d0 ? `${fmtPortalTs(d0.at) || d0.at}${d0.user ? ` by ${d0.user}` : ""}${d0.step ? ` · step ${d0.step}` : ""} → skipped (${d0.reason})` : "",
        noOp
          ? "RETRIGGER IS A NO-OP — the pipeline already holds this enrichment; firing it again is discarded, not queued. Work the underlying step instead."
          : "Triggered while not live — enrichment does not run until the merchant ships (rollout is theirs to set).",
        latest ? latest.text.replace(/\s+/g, " ").trim() : "",
      ]);
    }
    const wsEs = XLSX.utils.aoa_to_sheet(withPlatformCol(esAoa));
    wsEs["!cols"] = [{ wch: 42 }, { wch: 12 }, { wch: 18 }, { wch: 14 }, { wch: 50 }, { wch: 40 }, { wch: 80 }, { wch: 80 }, { wch: 60 },
                     { wch: 18 }, { wch: 20 }, { wch: 10 }, { wch: 48 }, { wch: 8 }, { wch: 22 }, { wch: 20 },
                     { wch: 40 }, { wch: 16 }, { wch: 18 }, { wch: 60 }, { wch: 90 }, { wch: 70 }];
    addAutoFilter(wsEs);
    stageSheet(wb, wsEs, "Enrichment Skipped (Discussion)");
    {
      const pop = (pi ?? []).filter(r => !mbRow(r));
      const failedRows = pop.filter(r => enrichStageFailures(r.enrichTab).length > 0);
      const staleRows  = pop.filter(r => enrichStaleFailures(r).length > 0);
      const count = (xs: string[]) => [...xs.reduce((m, k) => m.set(k, (m.get(k) ?? 0) + 1), new Map<string, number>())].sort((a, b) => b[1] - a[1]);
      enrichTabStats = {
        read: pop.filter(r => r.enrichTab !== undefined).length,
        unread: pop.filter(r => r.enrichTab === undefined).length,
        noConfig: pop.filter(r => r.enrichTab === null).length,
        failed: failedRows.length, stale: staleRows.length,
        staleSkipped: staleRows.filter(r => (r.enrichSkips ?? []).length > 0).length,
        byStage: count(failedRows.flatMap(r => enrichStageFailures(r.enrichTab).map(s => s.name))),
        staleByReason: count(staleRows.flatMap(r => enrichStaleFailures(r).map(s => `${s.name}: ${s.reason || "(no reason given)"}`))),
      };
    }
    const byCheck = Object.fromEntries(SKIP_CHECK_ORDER.map(v => [v, rows.filter(x => x.chk.verdict === v).length])) as Record<EnrichSkipCheckVerdict, number>;
    enrichSkipStats = {
      merchants: rows.length,
      noOp:      rows.filter(x => x.skips.some(s => isNoOpSkipReason(s.reason))).length,
      discarded: rows.reduce((n, x) => n + x.discarded.length, 0),
      discardedMerchants: rows.filter(x => x.discarded.length > 0).length,
      byCheck,
    };
  }

  // ── Enrichment Not Started — index or enrichment? (2026-11-10, ops) ──────────────
  // Readiness not green AND (Not Started · AdvertiserEnrichmentConfig MISSING · "already in
  // summary"). Both sides' evidence on one row; `enrichmentStallOf()` names the side. Its own
  // sheet, never merged. Merchant-side blocked rows are counted, not listed (§2).
  {
    const SIDE_ORDER = ["INDEX", "ENRICHMENT", "UNKNOWN", "EXPECTED"];
    const seen = new Set<string>();
    let mbSkipped = 0;
    const rows: { r: RawRow; pr: PiRow | undefined; st: EnrichmentStall }[] = [];
    for (const r of inScope) {
      const ad = cellVal(r, adIdKey);
      if (!ad || seen.has(ad)) continue;
      seen.add(ad);
      const pr = piByAd.get(ad);
      const st = enrichmentStallOf(pr, enrichmentVerdictFor(pr, e2Key ? cellVal(r, e2Key) : ""), cellVal(r, statusKey));
      if (!st) continue;
      if (mbAd(ad)) { mbSkipped++; continue; }
      rows.push({ r, pr, st });
    }
    rows.sort((a, b) =>
      SIDE_ORDER.indexOf(a.st.side) - SIDE_ORDER.indexOf(b.st.side)
      || STATE_GROUP_ORDER.indexOf(stateGroup(cellVal(a.r, statusKey))) - STATE_GROUP_ORDER.indexOf(stateGroup(cellVal(b.r, statusKey)))
      || cellVal(a.r, adIdKey).localeCompare(cellVal(b.r, adIdKey)));
    const enAoa: (string | number)[][] = [[
      adIdKey, statusKey, "Whose Side?", "Why Blocked", "AdvertiserEnrichmentConfig", "Enrichment (Readiness)",
      "Enrichment (Onboarding)", "'Already in Summary' Skips", "Enrichment Skipped", "Enrichment Tab (Stages)", "Enrichment Failure Reason", "Product Index (steps)",
      "Enrichment Steps", "Rollout %", "Rollout", "Evidence (verbatim)", "Enrichment Blocker", "Merchant Created",
    ]];
    for (const { r, pr, st } of rows) {
      const g = stateGroup(cellVal(r, statusKey));
      const v = enrichmentVerdictFor(pr, e2Key ? cellVal(r, e2Key) : "");
      enAoa.push([
        cellVal(r, adIdKey), cellVal(r, statusKey), st.side, st.why, st.aec,
        pr?.readinessEnrichmentStatus === undefined ? `UNKNOWN — not read (export: ${e2Key ? cellVal(r, e2Key) || "blank" : "no column"})` : (pr.readinessEnrichmentStatus || "null"),
        onboardingEnrichmentStatus(pr), st.inSummarySkips, enrichmentSkipLabel(pr, cellVal(r, statusKey)), enrichmentTabLabel(pr), enrichmentFailureReasonCell(pr),
        st.index, st.enrichSteps, rolloutPctCell(pr), rolloutLabel(pr), st.evidence,
        enrichmentBlockerFor(pr, g, v), createdOf(r),
      ]);
    }
    // REMOVED 2026-12-02 — the "Enrichment Not Started" sheet. Its columns ride on the
    // "EnrichmentStage2 Issues" part of "Enrichment Issues" (filter "Not Started — Whose Side?").
    // `enAoa` is kept only to count a not-started merchant that is NOT on that part — which
    // would otherwise vanish; the Summary prints the number (0 expected).
    void enAoa;
    const onE2 = new Set(e2Rows.map(r => cellVal(r, adIdKey)));
    enrichStallOffSheet = rows.filter(x => !onE2.has(cellVal(x.r, adIdKey))).map(x => cellVal(x.r, adIdKey));
    const by = (s: string) => rows.filter(x => x.st.side === s).length;
    enrichStallStats = {
      total: rows.length, index: by("INDEX"), enrichment: by("ENRICHMENT"), unknown: by("UNKNOWN"), expected: by("EXPECTED"),
      aecMissing: rows.filter(x => x.st.aec === "MISSING").length,
      inSummary: rows.filter(x => x.st.inSummarySkips > 0).length,
      merchantBlocked: mbSkipped,
    };
  }

  resolvedSinceLastRunSheet(wb, result, adIdKey);

  // ── SemantIQ UI Mismatch ──────────────────────────────────────────────────────
  // The portal contradicting ITSELF for one merchant (2026-10-12) — anchor: nei9t7-pf,
  // "Enrichment Pipeline: Success" on the Onboarding tab while Readiness and the rollup say
  // "Enrichment Stage 2 status: NotStarted". One row per (merchant, check); `uiMismatches()`
  // is the only definition. A report about the PORTAL — no count elsewhere moves. Written
  // even when EMPTY; merchants whose payload was never analysed are counted, never "clean".
  {
    const statusOfAd = new Map(inScope.map(r => [cellVal(r, adIdKey), cellVal(r, statusKey)]));
    const scanned = (pi ?? []).filter(r => !mbRow(r) && statusOfAd.has(r.adID));
    const found = scanned.map(r => ({ r, mm: uiMismatches(r) }));
    const unread = found.filter(x => x.mm === undefined).length;
    const umAoa: (string | number)[][] = [[
      "adID", "Status", "Band", "Check", "Step", "SemantIQ shows", "…but also shows", "Latest Timestamp", "Detail",
    ]];
    const rows = found.flatMap(({ r, mm }) => (mm ?? []).map(m => ({ r, m })))
      .sort((x, y) => UI_MISMATCH_ORDER.indexOf(x.m.check) - UI_MISMATCH_ORDER.indexOf(y.m.check)
                   || statePriority(statusOfAd.get(x.r.adID) ?? "").key.localeCompare(statePriority(statusOfAd.get(y.r.adID) ?? "").key)
                   || x.r.adID.localeCompare(y.r.adID));
    for (const { r, m } of rows) {
      const st = statusOfAd.get(r.adID) ?? "";
      umAoa.push([r.adID, st, statePriority(st).label, UI_MISMATCH_LABEL[m.check], m.step, m.shows, m.butShows,
                  m.at ? fmtPortalTs(m.at) || m.at : "", m.detail]);
    }
    const wsUm = XLSX.utils.aoa_to_sheet(withPlatformCol(umAoa));
    wsUm["!cols"] = [{ wch: 42 }, { wch: 16 }, { wch: 14 }, { wch: 8 }, { wch: 52 }, { wch: 26 }, { wch: 60 }, { wch: 70 }, { wch: 18 }, { wch: 80 }];
    addAutoFilter(wsUm);
    stageSheet(wb, wsUm, "SemantIQ UI Mismatch");
    uiMismatchStats = {
      scanned: scanned.length, unread,
      merchants: new Set(rows.map(x => x.r.adID)).size,
      byCheck: UI_MISMATCH_ORDER.map(c => [c, rows.filter(x => x.m.check === c).length] as [UiMismatchCheck, number]),
    };
  }

  // REMOVED 2026-08-24 — "BrandVoice Missing" and "ClientConfig Missing". Each was three
  // columns (adID · Status · the flag) and every row is reproducible on the Readiness
  // sheet by filtering `BrandVoice = Missing` / `ClientConfig = Missing`, which carries
  // strictly more (Platform · Merchant Created · SafetyCheck · EnrichmentStage2 ·
  // Webhooks · Next Step). No hub GUI element referenced either sheet — the KPI tiles are
  // fed by stats and download the whole workbook. `brandVoiceMissing` / `clientConfigMissing`
  // are still computed: they drive the counts and the BA-upgrade gates.

  // Sheet 5 — Product_Index_Failures_List — productIndexCreation failures only
  // (Readiness tab; Fetch Pending / Error excluded — not an index-step failure)
  const piList = (pi ?? []).filter(r => r.verdict === "failed" && !mbRow(r));
  const piAoa = [
    ["adID", "Status", "Error_Details", ...ONB_HEADERS],
    ...piList.map(r => [r.adID, r.statusLabel, r.errorDetails, ...onbCells(r)]),
  ];
  const wsPi = XLSX.utils.aoa_to_sheet(withPlatformCol(piAoa));
  wsPi["!cols"] = [{ wch: 42 }, { wch: 12 }, { wch: 22 }, { wch: 90 }, ...ONB_WIDTHS];
  addAutoFilter(wsPi);
  stageSheet(wb, wsPi, "Product_Index_Failures_List");

  // Sheet 5b — Product Index Unknown — portal-indeterminate adIDs (neither a
  // rollup failure/missing nor a confirmed pass). Error_Details = the raw signals
  // explaining WHY it is unknown, so these can be investigated rather than hidden.
  const piUnknown = (pi ?? []).filter(r => r.verdict === "unknown");
  const piuAoa = [
    ["adID", "Status", "Why_Unknown", ...ONB_HEADERS],
    ...piUnknown.map(r => [r.adID, r.statusLabel, r.errorDetails, ...onbCells(r)]),
  ];
  const wsPiu = XLSX.utils.aoa_to_sheet(withPlatformCol(piuAoa));
  wsPiu["!cols"] = [{ wch: 42 }, { wch: 12 }, { wch: 22 }, { wch: 110 }, ...ONB_WIDTHS];
  addAutoFilter(wsPiu);
  stageSheet(wb, wsPiu, "Product Index Unknown");

  // Sheet 5c — Webhook Issues — SHOPIFY brands whose Webhooks are Missing or Unknown
  // (live POST /api/brands/webhooks). WooCommerce is skipped (N/A) and Registered are
  // excluded. Empty until a live run.
  // A SKIPPED check is not listed per merchant (it would be every Shopify row) — one note
  // row says so, so an empty sheet never reads as "every webhook registered".
  const whIssues = (pi ?? []).filter(r => (r.webhookVerdict === "missing" || r.webhookVerdict === "unknown") && !r.webhookSkipped);
  const whSkipped = (pi ?? []).filter(r => r.webhookSkipped).length;
  const whAoa = [
    ["adID", "Status", "Detail", "Store signal (hint — confirm before moving)"],
    ...(whSkipped ? [[`(${whSkipped} Shopify merchants NOT CHECKED)`, "NOT CHECKED",
      "Webhook check was SKIPPED for them this run — UNKNOWN, not Registered and not Missing. Rows below are only merchants whose check ran.", ""]] : []),
    // A store signal first (G3, 2026-12-03): "402 Unavailable Shop" / "No such host" mean the
    // store is gone — registering cannot work; check the storefront instead.
    ...[...whIssues].sort((a, b) => (b.webhookStoreSignal ? 1 : 0) - (a.webhookStoreSignal ? 1 : 0) || a.adID.localeCompare(b.adID))
      .map(r => [r.adID, r.webhookVerdict === "missing" ? "Missing" : "Unknown", r.webhookDetail ?? "", r.webhookStoreSignal ?? ""]),
  ];
  const wsWh = XLSX.utils.aoa_to_sheet(withPlatformCol(whAoa));
  wsWh["!cols"] = [{ wch: 42 }, { wch: 12 }, { wch: 12 }, { wch: 100 }, { wch: 90 }];
  addAutoFilter(wsWh);
  XLSX.utils.book_append_sheet(wb, wsWh, "Webhook Issues");

  // ── Safety Cleared, Not Progressed ─────────────────────────────────────────
  // Merchants whose safety block was ruled a FALSE POSITIVE and who then went nowhere:
  // still not Merchant Testing, still not Shipped. They carry no readiness numbers on any
  // other sheet because `blockedonsafety` is out of scope — the clearance is the only
  // reason to look at them, and it lives in the Discussion.
  //
  // WRITTEN EVEN WHEN EMPTY, with what was scanned stated on the sheet: "no rows" must
  // read as *nobody is stuck*, never as *the scan did not run* or *we never read the
  // Discussion*. Those are three different answers and only one of them is good news.
  const scHead = ["adID", "Platform", "Pri", "Priority (state band)", "State",
                  "Clearance Verdict", "Expected State", "Clearance Op ID", "Safety Version",
                  "Cleared", "Days Since Clearance", "Cleared By",
                  "Evidence Source", "Evidence (verbatim)",
                  "SafetyCheckStatus now", "Whose side is it on?", "What is still holding it"];
  const scAoa: (string | number)[][] = [scHead, ...clearedRows.map(c => [
    c.adID, platformOf(c.adID), c.pri, c.priLabel, c.state,
    c.verdict || "(clearance raised, no verdict)",
    c.expected,
    c.opId || "(none in the entry)",
    c.safetyVersion || "(not named)",
    fmtPortalTs(c.clearedAt) || "(no timestamp)",
    // An unknown age is said in words. A blank or a 0 would both read as "just now".
    c.ageDays === null ? "UNKNOWN — the entry carries no timestamp" : c.ageDays,
    c.clearedBy || "(not recorded)",
    c.source, c.evidence,
    c.safetyNow, c.ownerNote, c.blocker,
  ])];
  // The scan note rides on the sheet itself, under the data, so a reader who opens an
  // empty sheet knows exactly what was looked at and what an empty result means.
  const discRead = (pi ?? []).filter(r => r.discussionRead === true).length;
  const discTotal = (pi ?? []).length;
  scAoa.push(
    [],
    ["SCAN NOTE — what an empty sheet means"],
    ["Population scanned", "every MAIN-SCOPE, isEligible \"Eligible\" row in the input (Shipped · Flighting · Merchant Testing · Processing), including rows whose SafetyCheckStatus is not Safe."],
    ["Out of main scope — counted, NOT listed", `${clearedOutsideN} cleared merchant(s) sit in an out-of-scope state (Blocked on Safety · Blocked on Merchant · Store Unavailable …) or are not isEligible "Eligible", and have no row on any export sheet. Found from export cells only — those merchants are not indexed, so their Discussion was not read.`],
    ["Excluded from this sheet", `merchants already in ${PROGRESSED_STATES_LABEL.join(" / ")} — the clearance did its job for those.`],
    ["Source 1 — Discussion", pi === null
      ? "NOT READ — no index run in this export, so a clearance posted in the Discussion could not have shown here."
      : `read for ${discRead} of ${discTotal} indexed merchant(s). A merchant whose Discussion failed to load is UNKNOWN, not clean.`],
    ["Source 2 — export cells", `every cell of every row matched against ${FALSE_POSITIVE_RE} — so the verdict is found even if the portal writes it to a column nobody added a key for.`],
    ["Clearance wording", String(SAFETY_CLEARANCE_RE)],
    ["Override", "MCP_SAFETY_CLEARANCE_RE (which entries are clearance-related) · MCP_FALSE_POSITIVE_RE (which verdict confirms a false positive)"],
    ["Merchant-side rows", "KEPT on this sheet, and labelled in \"Whose side is it on?\" — like Error Catalog, this sheet is about a SIGNAL, not about who is in scope. Excluding them would hide the merchants most likely to be stuck."],
    ["Raised but UNANSWERED", `${clearanceNoVerdict.length} merchant(s) have a clearance entry with no verdict yet — a different problem, deliberately NOT counted above.`],
  );
  const wsSc = XLSX.utils.aoa_to_sheet(scAoa);
  wsSc["!cols"] = [{ wch: 42 }, { wch: 12 }, { wch: 6 }, { wch: 32 }, { wch: 20 },
                   { wch: 28 }, { wch: 26 }, { wch: 40 }, { wch: 14 },
                   { wch: 22 }, { wch: 26 }, { wch: 28 },
                   { wch: 26 }, { wch: 90 },
                   { wch: 30 }, { wch: 70 }, { wch: 80 }];
  addAutoFilter(wsSc);
  XLSX.utils.book_append_sheet(wb, wsSc, "Safety Cleared Not Progressed");

  // ── Real Unsafe (2026-10-23) — every state of the pull, Blocked on Safety excluded ──
  const ruRep = realUnsafeRows(result);
  const ruDelta = realUnsafeDeltaOf(result, ruRep);
  appendRealUnsafeSheet(wb, ruRep, ruDelta);
  // ── Not Eligible - Safe Onboarded (2026-11-04) — every state, eligibility flag looks stale ──
  appendNotEligibleSafeSheet(wb, notEligibleSafeOnboardedRows(result));
  // ── Block Reverted (2026-10-27) — every state, last block ended by automation ──
  // (2026-10-28) Merchant-Side Ingestion merchants only — same pi ∪ piOutOfScope population.
  appendBlockRevertSheet(wb, blockRevertRows(result, pi, piOutOfScope));

  // Sheets 6 & 7 — step-level analysis (only when a live index run produced data)
  if (pi) {
    // Onboarding Steps — the portal's Onboarding tab, every queried merchant, one row per
    // merchant × step. Mirrors the tab's own columns (Step Name · Status · Time Elapsed
    // (secs) · Start · End) plus its header block (Overall Time Elapsed without
    // enrichment · Onboarding Start Time · complete?) plus the whole tab in one cell.
    // N/A means exactly what it means on the tab: nothing reported — never 0 and never
    // "no timestamp = never ran".
    //
    // ONE ROW PER adID. Every issue for a merchant is merged into that row — the failed
    // steps, the skipped steps and the deduped errors are each their own multi-line cell
    // (toggle Wrap Text) — so a merchant is never spread across N rows. Rows are ordered
    // failures → skipped-only → clean; filter "Step Health" ≠ Clean for the problem list.
    // SKIPPED is tracked apart from Failed: the portal renders it as its own status and a
    // skip means "did not run", not "broke" — some are routine (Entry Point Creation).
    const stepFailAoa: (string | number)[][] = [
      ["adID", "Step to Fix", "Why It Failed", "Failed (verified)", "False Errors", "Reported by portal",
       "Verification", "Merchant Status", "All Failed Steps", "Skipped", "Skipped Steps",
       "Onboarding Overall (no enrichment)", "Onboarding Start Time", "Attempt Integrity", "Onboarding Tab (all steps)"],
    ];
    const stepMerchantStatus = new Map(inScope.map(r => [cellVal(r, adIdKey), cellVal(r, statusKey)]));
    // The step sheets below (Onboarding Failures · Failure Rollup · Verification) all read
    // `pi` directly, so they get the carve-out applied once, here.
    const piWork = pi.filter(r => !mbRow(r));
    const merchantStepRow = (r: PiRow): (string | number)[] => {
      const failed  = r.failedSteps  ?? [];
      const skipped = r.skippedSteps ?? [];
      const first   = primaryFailedStep(r);
      const real  = verifiedFailedSteps(r);
      const false_ = falseErrorSteps(r);
      return [
        r.adID,
        // The two columns that answer "what do I fix?" sit immediately after the adID.
        first ? first.stepName : "",
        (first?.errorMessage ?? "").replace(/\s+/g, " ").trim() || (first ? first.status : ""),
        // Split, not substituted: the portal's raw count stays on the row beside the
        // verified one, so a reader can see exactly how far the two diverge and why.
        real.length,
        false_.length,
        failed.length,
        verificationVerdict(r),
        stepMerchantStatus.get(r.adID) ?? "",
        failed.map(stepTabLine).join("\n"),
        skipped.length,
        skipped.map(stepTabLine).join("\n"),
        onboardingOverallLabel(r),
        fmtPortalTs(r.onboardingStartAt) || "N/A",
        attemptNote(r),
        onboardingTabView(r),
      ];
    };
    // FAILURES ONLY. A merchant with nothing failed is not a worklist item, and burying
    // the ~1 in N that needs fixing under every clean row is what made failures hard to
    // find. Skipped-only and clean merchants are still visible on the Test Failed sheet's
    // "Step Health" column; this sheet is the fix queue. Most failures first, then adID.
    //
    // TRACKED ONLY WHEN THE PORTAL SAYS ONBOARDING DID NOT COMPLETE (2026-09-11, per ops).
    // `isCompletedSuccessfully: true` — "All onboarding steps completed successfully" on the
    // tab — means the failed steps still on the payload belong to a superseded attempt: 134
    // of the 267 merchants on this sheet on 2026-09-11 were exactly that. They move to
    // "Onboarding Ignored (Complete)" with every ignored error named. `false` AND an UNKNOWN
    // verdict stay here — a completion the portal never claimed is never assumed.
    const hasFailed = (r: PiRow) => (r.failedSteps?.length ?? 0) > 0;
    onbCompleteIgnored.onboardingFailures = piWork.filter(r => hasFailed(r) && isFullyOnboarded(r)).map(r => r.adID);
    const failing = piWork
      .filter(r => hasFailed(r) && !isFullyOnboarded(r))
      .sort((a, b) => (b.failedSteps?.length ?? 0) - (a.failedSteps?.length ?? 0) || a.adID.localeCompare(b.adID));
    for (const r of failing) stepFailAoa.push(merchantStepRow(r));
    const wsSf = XLSX.utils.aoa_to_sheet(withPlatformCol(stepFailAoa));
    wsSf["!cols"] = [{ wch: 42 }, { wch: 12 }, { wch: 32 }, { wch: 80 }, { wch: 16 }, { wch: 13 }, { wch: 18 },
                     { wch: 30 }, { wch: 18 }, { wch: 70 }, { wch: 9 }, { wch: 50 }, { wch: 28 }, { wch: 26 },
                     { wch: 70 }, { wch: 90 }];
    addAutoFilter(wsSf);
    stageSheet(wb, wsSf, "Onboarding Failures");

    // ── Onboarding Partial / In Progress — see onboardingProgressAoa ────────────
    {
      const op = onboardingProgressAoa(piWork, a => stepMerchantStatus.get(a));
      const wsPp = XLSX.utils.aoa_to_sheet(op.aoa);
      wsPp["!cols"] = ONB_PROGRESS_WIDTHS;
      addAutoFilter(wsPp);
      stageSheet(wb, wsPp, "Onboarding Partial / In Progress");
      onbProgressStats = { partial: op.partial, inProgress: op.inProgress };
    }

    // Failure Rollup — WHICH STEP is breaking, across the whole fleet. One row per step
    // name: how many merchants it blocks, a sample of them, and an example error. This is
    // the "what needs to be resolved" view — fix the top row and N merchants move.
    //
    // ⚠ The blast-radius column counts VERIFIED failures only. A step whose error is a
    // stale "Step Failure Reasons" entry left over from an attempt that has since
    // succeeded would otherwise sit at the top of the fix queue and send the fleet after
    // a bug that is not there. The false ones are NOT deleted — they get their own
    // column, so the difference from the raw portal count is visible on the same row.
    interface FailAgg { n: number; falseN: number; ignoredN: number; ads: string[]; errs: Map<string, number> }
    const byStep = new Map<string, FailAgg>();
    for (const r of piWork) {
      // Portal says onboarding completed successfully ⇒ its failed steps are leftovers. Counted
      // in their own column, never in the blast radius — same rule as Onboarding Failures.
      const complete = isFullyOnboarded(r);
      for (const s of r.failedSteps ?? []) {
        const e: FailAgg = byStep.get(s.stepName) ?? { n: 0, falseN: 0, ignoredN: 0, ads: [], errs: new Map<string, number>() };
        if (complete) { e.ignoredN++; byStep.set(s.stepName, e); continue; }
        if (s.verified === "stale") { e.falseN++; byStep.set(s.stepName, e); continue; }
        e.n++;
        if (e.ads.length < 10) e.ads.push(r.adID);
        const msg = (s.errorMessage ?? "").replace(/\s+/g, " ").trim() || s.status || "(no error text)";
        e.errs.set(msg, (e.errs.get(msg) ?? 0) + 1);
        byStep.set(s.stepName, e);
      }
    }
    const rollAoa: (string | number)[][] = [
      ["Step Name", "Merchants Failing (verified)", "False Errors (excluded)",
       "Ignored — portal: completed successfully", "Reported by portal",
       "Distinct Errors", "Most Common Error", "Sample adIDs (up to 10)"],
    ];
    for (const [name, e] of [...byStep.entries()].sort((a, b) => b[1].n - a[1].n || a[0].localeCompare(b[0]))) {
      const top = [...e.errs.entries()].sort((x, y) => y[1] - x[1])[0];
      rollAoa.push([name, e.n, e.falseN, e.ignoredN, e.n + e.falseN + e.ignoredN, e.errs.size,
                    top ? `${top[0]}${top[1] > 1 ? `  (×${top[1]})` : ""}` : "", e.ads.join("\n")]);
    }
    const wsRoll = XLSX.utils.aoa_to_sheet(rollAoa);
    wsRoll["!cols"] = [{ wch: 34 }, { wch: 26 }, { wch: 22 }, { wch: 22 }, { wch: 18 }, { wch: 16 }, { wch: 100 }, { wch: 44 }];
    addAutoFilter(wsRoll);
    stageSheet(wb, wsRoll, "Failure Rollup");

    // ── Verification — the audit trail behind every number above ──────────────────
    // One row per merchant × failure claim: which surfaces asserted it, what the step's
    // own status says, the verdict, and the evidence. This is the sheet you open when a
    // count here disagrees with the portal: it names, per claim, exactly why.
    const vAoa: (string | number)[][] = [[
      "adID", "Status", "Step", "Verdict", "Claimed By", "Step Status (own)", "Claim Text",
      "Evidence", "Step Ran At", "Age vs newest step", "Attempts in payload", "Attempt Integrity",
    ]];
    // Worst first: a false error being reported is the actionable finding, then a
    // disagreement a human has to break, then what could not be checked at all.
    const V_ORDER: Record<string, number> = { stale: 0, disputed: 1, unverified: 2, confirmed: 3 };
    // DISAGREEMENTS ONLY (2026-12-02 cleanup): a CONFIRMED claim, an UNVERIFIED one (one
    // source spoke) and a merchant with NO CLAIMS are not disagreements — they were 1,621 of
    // 3,100 rows on the MCP run. Every verdict is still COUNTED on the Summary's DOUBLE
    // VERIFICATION block and carried in each merchant's `Verification` column, so nothing
    // becomes invisible; this sheet lists what a human has to look at.
    const V_LISTED = new Set(["stale", "disputed"]);
    const vRows = piWork.flatMap(r => (r.verify?.claims ?? []).filter(c => V_LISTED.has(c.verdict)).map(c => ({ r, c })));
    vRows.sort((a, b) =>
      (V_ORDER[a.c.verdict] ?? 9) - (V_ORDER[b.c.verdict] ?? 9) || a.r.adID.localeCompare(b.r.adID));
    for (const { r, c } of vRows) {
      vAoa.push([
        r.adID,
        stepMerchantStatus.get(r.adID) ?? "",
        c.step,
        c.verdict === "stale" ? "FALSE ERROR" : c.verdict.toUpperCase(),
        c.sources.join(" + "),
        c.ownStatus || "(no row in the Onboarding tab)",
        c.text,
        c.evidence,
        fmtPortalTs(c.ranAt) || "N/A",
        c.ageHours != null && c.ageHours >= 1 ? fmtAge(c.ageHours) : "",
        r.verify?.attempt.attempts ?? 0,
        r.verify?.attempt.note ?? "",
      ]);
    }
    // A payload that was never analysed is UNKNOWN and keeps a row. A merchant analysed
    // with no claim is verified clean — counted, not listed (2026-12-02).
    for (const r of piWork) {
      if (r.verify) continue;
      vAoa.push([
        r.adID, stepMerchantStatus.get(r.adID) ?? "", "—",
        "NOT VERIFIED", "", "", "",
        "The onboarding payload was never analysed (fetch error / non-JSON) — UNKNOWN, not clean.",
        "", "", 0, "",
      ]);
    }
    // ── Step gaps — every expected step that is not a clean Success ───────────────
    // WORKING STATES ONLY: Shipped · Merchant Testing · Processing. Those are the states
    // where a step gap is actionable; a merchant that has not entered onboarding has no
    // steps by design, and reporting them would drown the sheet.
    //
    // Measured against EXPECTED_STEPS — the portal's full 15-step table. A step MISSING
    // from the payload has no row on the Onboarding tab, so no scan of the steps that ARE
    // there could ever have found it; Step Matrix shows that gap as MISSING.
    //
    // CLIENT-BLOCKED merchants are removed here too. "WooCommerce credentials not found"
    // means the catalog can never ingest until the MERCHANT re-authorizes their store, so
    // every step downstream of ingestion reads Failed/MISSING for one reason that is not
    // ours — a fleet of them at the top of the sheet buries the gaps we can actually work.
    // They are already fully out of scope for readiness (2026-07-27); this is the last
    // surface that still listed them. Nothing is lost: they keep the
    // "Client Blocked (Re-OAuth)" sheet, which carries the same onboarding block.
    const GAP_STATES = new Set(["shipped", "merchanttesting", "processing"]);
    const gapStateOf = (adID: string) => stepMerchantStatus.get(adID) ?? "";
    const gapInState = pi.filter(r => GAP_STATES.has(norm(gapStateOf(r.adID))));
    const gapClientBlocked = gapInState.filter(r => isMerchantBlocked(r));
    const gapMerchants = gapInState
      .filter(r => !isMerchantBlocked(r))
      .sort((a, b) => a.adID.localeCompare(b.adID));
    stepSheetExcluded = {
      clientBlocked: gapClientBlocked.length,
      adIDs: gapClientBlocked.map(r => r.adID),
    };

    // REMOVED 2026-12-02 — the row-per-gap "Step Gaps" sheet (8,805 rows on the MCP run).
    // Every gap it listed is a cell on "Step Matrix" (same population, same stepGaps()), and
    // the error text of a failed step is on "Onboarding Failures". The gaps are still derived
    // here: Step Matrix, Shipped - Why Not BA and the Summary read them.
    const gapByAd = new Map<string, StepGap[] | undefined>();
    for (const r of gapMerchants) gapByAd.set(r.adID, stepGaps(r, platformOf(r.adID), agentKindOf(r.adID)));
    // A step MISSING for (almost) the whole fleet is a stale expectation, not 1,267
    // per-merchant gaps — see fleetWideMissingSteps(). Derived from THIS run, reported in
    // the Summary, and used to answer "any missing step except enrichment?" honestly.
    const fleetWide    = fleetWideMissingSteps([...gapByAd.values()]);
    const fleetWideSet = new Set(fleetWide.map(f => f.step));
    // ── Step Matrix — ONE ROW PER MERCHANT, ONE COLUMN PER STEP ───────────────────
    // The list-building sheet. Every step is its own column carrying one short, uniform
    // value, so a single AutoFilter dropdown ("Product Ingestion = Failed") gives the exact
    // adID list to copy out. The error text is on "Onboarding Failures"; this
    // one deliberately carries none, because a wall of prose is what makes a sheet hard to
    // filter and paste from.
    //
    // Cell values are a CLOSED SET, so each is one dropdown entry:
    //   Success · Success (N/A) · Failed · Skipped · MISSING · (no status) · n/a (Shopify only)
    //   · n/a (content agent)
    const gapSumAoa = stepMatrixAoa(gapMerchants, gapStateOf, gapByAd, fleetWideSet);
    // What the Summary reports about "any missing step except enrichment?" — computed over
    // the SAME population the Step Matrix prints (every in-scope state), so Processing and
    // Shipped are answered as directly as Merchant Testing.
    {
      const perState = new Map<string, { scanned: number; withRealMissing: number; byStep: Map<string, number> }>();
      for (const r of gapMerchants) {
        const st = gapStateOf(r.adID) || "(no Status in the extract)";
        const e = perState.get(st) ?? { scanned: 0, withRealMissing: 0, byStep: new Map<string, number>() };
        e.scanned++;
        const real = missingStepsExcludingEnrichment(gapByAd.get(r.adID), fleetWideSet) ?? [];
        if (real.length) e.withRealMissing++;
        for (const g of real) e.byStep.set(g.step, (e.byStep.get(g.step) ?? 0) + 1);
        perState.set(st, e);
      }
      gapShapeStats = {
        fleetWide,
        byState: [...perState.entries()]
          .map(([state, e]) => ({
            state, scanned: e.scanned, withRealMissing: e.withRealMissing,
            byStep: [...e.byStep.entries()].sort((a, b) => b[1] - a[1]),
          }))
          .sort((a, b) => b.withRealMissing - a.withRealMissing || b.scanned - a.scanned),
      };
    }
    // ── Shipped — Why Not BA ──────────────────────────────────────────────────────
    // The question this sheet answers: a Shipped MCP merchant is BY DEFINITION not yet
    // upgraded (upgrading drops it out of the experience=MCP pull entirely), so what is
    // actually different between the ones that look ready and the ones that do not?
    //
    // It cross-tabs the two independent readings the user asked to compare:
    //   ALL READINESS GREEN  — the gate set (Product Index · Enrichment · BrandVoice ·
    //                          ClientConfig), computed by computeGreenReady
    //   STEP GAPS            — the onboarding step table vs EXPECTED_STEPS
    //
    // The interesting cell is green + gaps: readiness says ship it, the step table says
    // something never ran. That combination is invisible on every other sheet.
    const bvMissAd = new Set(result.brandVoiceMissing.map(r => cellVal(r, adIdKey)));
    const ccMissAd = new Set(result.clientConfigMissing.map(r => cellVal(r, adIdKey)));
    // Merchant-side blocked merchants are off this sheet too (2026-08-31): the answer to
    // "why has it not upgraded" is the merchant, not us, and it is already spelled out on
    // "Merchant-Side Ingestion" / "Client Blocked (Re-OAuth)".
    const shippedRows = dedupeByAdId(
      inScope.filter(r => norm(cellVal(r, statusKey)) === "shipped"), adIdKey)
      .filter(r => !isMerchantBlocked(piByAd.get(cellVal(r, adIdKey))));

    const whyAoa: (string | number)[][] = [[
      "adID", "All Readiness Green", "Step Gaps", "Verdict — why not upgraded to BA",
      "Blocking Gate", "Product Index", "Enrichment", "BrandVoice", "ClientConfig",
      "Failed Steps", "Missing Steps", "Skipped", "N/A Timing", "Total Gaps",
      "Worst Gap",
      // Absorbed from the retired "BA Upgrade Ready" sheet: a merchant can be
      // upgrade-ready and still have a failed last test (the test does not gate the
      // upgrade), so the outcome travels with the verdict.
      "Last Test", "Last Test At", "Session", ...ONB_HEADERS,
    ]];
    let whyGreenClean = 0, whyGreenGaps = 0, whyNotGreen = 0, whyNotIndexed = 0;
    for (const row of shippedRows) {
      const adID = cellVal(row, adIdKey);
      const pr   = piByAd.get(adID);
      const g    = stepGaps(pr, platformOf(adID), agentKindOf(adID));
      const enrV = enrichmentVerdictFor(pr, e2Key ? cellVal(row, e2Key) : "");
      const green = greenAdIds.has(adID);
      const nFail = (g ?? []).filter(x => x.kind === "failed").length;
      const nMiss = (g ?? []).filter(x => x.kind === "missing").length;
      const nSkip = (g ?? []).filter(x => x.kind === "skipped").length;
      const nNa   = (g ?? []).filter(x => x.kind === "na_timing").length;

      // The blocking gate, in the same cascade order computeBaUpgradeReport uses, so the
      // two surfaces can never disagree about which gate owns a merchant.
      let gate = "";
      // Name the blocker, not the family. "Merchant-side blocked" alone read the same for a
      // suspended host and for a store that ingested zero products — and the second is the
      // whole answer to "why has it not upgraded", so it says so here.
      if (isMerchantBlocked(pr))                  gate = `Merchant-side blocked — ${merchantIngestLabel(pr) || "credentials / re-OAuth"}`;
      else if (!pr)                               gate = "Not indexed (UNKNOWN)";
      else if (pr.verdict !== "pass" || (pr.failedSteps?.length ?? 0) > 0 ||
               (pr.missingRequired?.length ?? 0) > 0) gate = "Product Index not green";
      else if (enrV !== "Completed")               gate = `Enrichment ${enrV}`;
      else if (bvMissAd.has(adID))                 gate = "BrandVoice not enabled";
      else if (ccMissAd.has(adID))                 gate = "ClientConfig not enabled";

      let verdict: string;
      if (!pr) {
        whyNotIndexed++;
        verdict = "UNKNOWN — not covered by the index run; no readiness or step data was read for this merchant";
      } else if (!green) {
        whyNotGreen++;
        verdict = `Blocked — ${gate || "a readiness gate is not green"}`;
      } else if ((g ?? []).length === 0) {
        whyGreenClean++;
        verdict = "NO BLOCKER FOUND — every readiness gate is green and every expected step is a clean Success. Nothing here explains why it has not upgraded.";
      } else {
        whyGreenGaps++;
        verdict = `Readiness GREEN but ${stepGapSummary(g)} — the step table is the only thing separating this merchant from the clean ones`;
      }

      const worst = (g ?? []).slice().sort((a, b) => a.severity - b.severity)[0];
      whyAoa.push([
        adID, green ? "Yes" : "No", stepGapSummary(g) || "Clean", verdict, gate || "(none)",
        pr ? pr.statusLabel : "not indexed", enrV,
        bvMissAd.has(adID) ? "Missing" : "Enabled", ccMissAd.has(adID) ? "Missing" : "Enabled",
        nFail, nMiss, nSkip, nNa, (g ?? []).length,
        worst ? `${worst.step} — ${worst.kindLabel}` : "",
        pr?.testStatus === "pass" ? "Pass" : pr?.testStatus === "fail" ? "Fail"
          : pr?.testStatus === "not_run" ? "Not Run" : "not fetched",
        pr?.testFinishedAt ?? "", pr?.testSession ?? "", ...onbCells(pr),
      ]);
    }
    // Green + gaps first — that is the population the sheet was built to expose.
    const whyRank = (v: string) => v.startsWith("Readiness GREEN but") ? 0 : v.startsWith("NO BLOCKER") ? 1 : v.startsWith("UNKNOWN") ? 3 : 2;
    const whyBody = whyAoa.slice(1).sort((a, b) => whyRank(String(a[3])) - whyRank(String(b[3])) || String(a[0]).localeCompare(String(b[0])));
    const wsWhy = XLSX.utils.aoa_to_sheet(withPlatformCol([whyAoa[0], ...whyBody]));
    wsWhy["!cols"] = [{ wch: 42 }, { wch: 12 }, { wch: 20 }, { wch: 40 }, { wch: 90 }, { wch: 28 },
                      { wch: 34 }, { wch: 14 }, { wch: 12 }, { wch: 12 }, { wch: 9 }, { wch: 10 },
                      { wch: 9 }, { wch: 11 }, { wch: 11 }, { wch: 50 }, { wch: 12 }, { wch: 22 },
                      { wch: 38 }, ...ONB_WIDTHS];
    addAutoFilter(wsWhy);
    XLSX.utils.book_append_sheet(wb, wsWhy, "Shipped - Why Not BA");
    shippedWhyStats = { total: shippedRows.length, greenClean: whyGreenClean, greenGaps: whyGreenGaps, notGreen: whyNotGreen, notIndexed: whyNotIndexed };

    // REMOVED 2026-12-02 — "Merchant Testing - Onb Errors". It was Step Matrix filtered to
    // State = Merchant Testing (1,373 of its 1,374 merchants were also on Onboarding
    // Failures): filter Step Matrix by State, and "Missing excl. Enrichment" answers "is
    // anything missing besides enrichment" there for every state.

    // ── Onboarding Ignored (Complete) ─────────────────────────────────────────────
    // Every merchant the "completed successfully" rule took off an onboarding-failure surface,
    // with WHAT was ignored. Removed, never dropped: an ignored error you cannot see is
    // indistinguishable from one that was never there. Written even when EMPTY.
    const ignoredComplete = piWork
      .filter(r => isFullyOnboarded(r))
      .map(r => ({ r, failed: r.failedSteps ?? [], gaps: actionableGaps(r, platformOf(r.adID), agentKindOf(r.adID)) }))
      .filter(x => x.failed.length > 0 || x.gaps.length > 0)
      .sort((a, b) => b.failed.length - a.failed.length || b.gaps.length - a.gaps.length || a.r.adID.localeCompare(b.r.adID));
    const igAoa: (string | number)[][] = [[
      "adID", "Merchant Status", "Portal Verdict", "Failed Steps Ignored", "Step Gaps Ignored",
      "Ignored Onboarding Errors (named)", "Ignored Step Gaps (named)", "Removed From",
    ]];
    for (const { r, failed, gaps } of ignoredComplete) {
      igAoa.push([
        r.adID,
        stepMerchantStatus.get(r.adID) ?? "",
        "Completed Successfully: Yes — all onboarding steps completed successfully",
        failed.length,
        gaps.length,
        staleOnboardingErrors(r).join("\n"),
        gaps.map(g => `${g.step} — ${g.kindLabel}`).join("\n"),
        [
          failed.length ? "Onboarding Failures · Failure Rollup" : "",
          gaps.length ? "onboarding-error counts (Summary · dashboard)" : "",
        ].filter(Boolean).join(" · "),
      ]);
    }
    const wsIg = XLSX.utils.aoa_to_sheet(withPlatformCol(igAoa));
    wsIg["!cols"] = [{ wch: 42 }, { wch: 12 }, { wch: 18 }, { wch: 44 }, { wch: 12 }, { wch: 12 },
                     { wch: 90 }, { wch: 60 }, { wch: 60 }];
    addAutoFilter(wsIg);
    stageSheet(wb, wsIg, "Onboarding Ignored (Complete)");

    appendStepMatrixSheet(wb, gapSumAoa);

    const wsV = XLSX.utils.aoa_to_sheet(withPlatformCol(vAoa));
    wsV["!cols"] = [{ wch: 42 }, { wch: 12 }, { wch: 18 }, { wch: 32 }, { wch: 14 }, { wch: 22 },
                    { wch: 28 }, { wch: 80 }, { wch: 100 }, { wch: 26 }, { wch: 18 }, { wch: 18 }, { wch: 70 }];
    addAutoFilter(wsV);
    stageSheet(wb, wsV, "Verification");

    // REMOVED 2026-08-24 — "Missing Steps". It was a per-merchant rollup of the portal's
    // own onboardingOverallStatus.missingSteps. That rollup now rides on the Step Matrix as
    // the `Portal Missing Steps` column, beside the per-step MISSING cells derived from the
    // step table — so the two sources sit on one row and a disagreement is visible instead
    // of living on separate sheets. The per-step work list with the retrigger history is
    // still its own sheet: "Missing Steps (Action)".

    // ── Missing Steps (Action) — the work list ─────────────────────────────────
    // One row per merchant × missing step. Two columns carry the whole point:
    //   Expected (by design)  — Enrichment on a non-live merchant. It does not run until
    //                           the merchant is Live, so retriggering it does nothing.
    //   Trigger Now?          — Yes/No WITH the reason, cross-checked against the retrigger
    //                           ledger, so the same step is not fired run after run.
    //   Pri / Priority          — the state's work band. Rows are sorted by it first, so the
    //                             sheet opens on the P1 (Live) work.
    //   Auto-Retrigger (guard)  — what the Merchant Fixer will ACTUALLY do, from the shared
    //                             `retrigger-policy`. Stricter than "Trigger Now?" on purpose:
    //                             only a MISSING, never-triggered step in the default P1-P3
    //                             scope is ever fired automatically. Both columns are cut from
    //                             the same decision, so they cannot disagree by accident.
    const msHead = ["adID", "Platform", "Pri", "Priority (state band)", "State", "State Group",
                    "Missing Step", "Step Key (retrigger API)",
                    "Expected (by design)", "Trigger Now?", "Why",
                    "Auto-Retrigger (guardrail)", "Guardrail Reason",
                    "Last Triggered", "Last Triggered (ago)",
                    "Triggered (times)", "Trigger Source", "Manual Trigger (Discussion)",
                    "Trigger DISCARDED (Discussion)", "Manual Triggers — merchant (no step named)"];
    const msAoa: (string | number)[][] = [msHead, ...msRows.map(m => { const c = msTriggerCells(m); return [
      m.adID, platformOf(m.adID), m.pri, m.priLabel, m.state, STATE_GROUP_LABELS[m.group],
      m.step, m.stepKey || "(not retriggerable)",
      m.expected ? "Yes — enrichment waits for Live" : "No",
      m.action, m.why,
      m.guard, m.guardWhy,
      c.last,
      agoLabel(m.lastTriggered) || "—",
      m.triggerCount,
      c.source,
      c.manual,
      c.discarded,
      c.merchant,
    ]; })];
    const wsMsa = XLSX.utils.aoa_to_sheet(msAoa);
    wsMsa["!cols"] = [{ wch: 42 }, { wch: 12 }, { wch: 6 }, { wch: 32 }, { wch: 18 }, { wch: 20 },
                      { wch: 34 }, { wch: 28 },
                      { wch: 30 }, { wch: 44 }, { wch: 76 },
                      { wch: 34 }, { wch: 96 },
                      { wch: 24 }, { wch: 16 },
                      { wch: 16 }, { wch: 30 }, { wch: 80 }, { wch: 80 }];
    addAutoFilter(wsMsa);
    XLSX.utils.book_append_sheet(wb, wsMsa, "Missing Steps (Action)");


    // REMOVED 2026-08-24 — "Enrichment Failed". It was `EnrichmentStage2 Issues` narrowed
    // to Failed, and the only columns it added (Enrichment (Onboarding) · Step Timing ·
    // Total Time) now live on that sheet for EVERY verdict, not just Failed. Filter
    // `EnrichmentStage2 = Failed` there. `enrFailedRows` is still computed — it drives the
    // Summary counts, the dashboard tile and the run-log warning about not-live failures.

    // REMOVED — "Product Ingestion Issues". It listed merchants whose ProductIngestion
    // step failed, which the "Onboarding Steps" sheet now reproduces exactly (filter
    // Step Name = Product Ingestion · Step Status = Failed) while also carrying the
    // elapsed time, Start/End and the tab header block that sheet never had. The
    // client-blocked subset keeps its own sheet below — that one is a named ops bucket,
    // not a re-cut of the step table.
    const statusByAd = new Map(inScope.map(r => [cellVal(r, adIdKey), cellVal(r, statusKey)]));

    // Client Blocked (Re-OAuth) — merchants whose ProductIngestion failed on a credential
    // error only the merchant can fix by re-authorizing (re-OAuth) their store (e.g.
    // "WooCommerce credentials not found"). NOT actionable on our side, so these are
    // excluded from the Missing/Failed enrichment problem set and listed here for the
    // client-side re-OAuth follow-up.
    const cbAoa: (string | number)[][] = [["adID", "Status", "Product Index", "Blocker (client re-OAuth required)", ...ONB_HEADERS]];
    for (const r of pi) {
      const why = clientBlockedReason(r);
      if (!why) continue;
      cbAoa.push([r.adID, statusByAd.get(r.adID) || "", r.statusLabel, why, ...onbCells(r)]);
    }
    const wsCb = XLSX.utils.aoa_to_sheet(withPlatformCol(cbAoa));
    wsCb["!cols"] = [{ wch: 42 }, { wch: 12 }, { wch: 16 }, { wch: 26 }, { wch: 100 }, ...ONB_WIDTHS];
    addAutoFilter(wsCb);
    stageSheet(wb, wsCb, "Client Blocked (Re-OAuth)");


    // ── Error Catalog — every UNIQUE error, and who has to deal with it ────────
    // The triage list. One row per NORMALISED error signature (see errorSignature: hosts,
    // cf-rays, adIDs, offsets and array indices are blanked, HTTP status codes are kept), so
    // the same failure across 40 merchants is ONE row carrying 40 in its count.
    //
    // Ordered REVIEW first, then by blast radius. REVIEW means no rule matches the wording,
    // so nobody has decided whose problem it is — that is the actionable top of this sheet,
    // and the merchants stay on every work sheet until somebody decides.
    //
    // Scans EVERY failed step, not just ingestion, so an index-capacity or enrichment error
    // is catalogued beside a storefront one.
    const ecAoa: (string | number)[][] = [[
      "Verdict", "Blocker Kind", "Cause", "Merchants", "Occurrences", "Excluded From Sheets?",
      "What To Do", "Steps Affected", "Error (normalised signature)", "Error (verbatim sample)",
      "Sample adIDs",
    ]];
    const catalog = catalogErrors(pi);
    for (const e of catalog) {
      ecAoa.push([
        e.cls.verdict === "REVIEW" ? "REVIEW — unclassified" : e.cls.verdict,
        e.cls.kind || "(none)",
        e.cls.label,
        e.merchants,
        e.occurrences,
        e.cls.excludes
          ? (e.cls.determined ? "Yes — merchant-side" : "Yes — merchant-side (CAUSE UNDETERMINED)")
          : "No — still on every work sheet",
        e.cls.action,
        e.steps.join(" · "),
        e.signature,
        e.sample,
        e.adIDs.join(" · "),
      ]);
    }
    const wsEc = XLSX.utils.aoa_to_sheet(ecAoa);
    wsEc["!cols"] = [{ wch: 22 }, { wch: 18 }, { wch: 46 }, { wch: 11 }, { wch: 12 }, { wch: 34 },
                     { wch: 70 }, { wch: 40 }, { wch: 90 }, { wch: 90 }, { wch: 60 }];
    addAutoFilter(wsEc);
    XLSX.utils.book_append_sheet(wb, wsEc, "Error Catalog");
    errorCatalogStats = {
      total: catalog.length,
      review: catalog.filter(e => e.cls.verdict === "REVIEW").length,
      merchant: catalog.filter(e => e.cls.verdict === "Merchant").length,
      ours: catalog.filter(e => e.cls.verdict === "Ours").length,
      reviewTop: catalog.filter(e => e.cls.verdict === "REVIEW")
        .slice(0, 8).map(e => `${e.merchants}× ${e.signature.slice(0, 110)}`),
    };


    // ── JSON - Review — parse/deserialize failures, deliberately UNATTRIBUTED ──
    // One row per merchant x occurrence (not grouped: the JSON Path and byte offset differ
    // per merchant, and each is its own thing to look at). Scans BOTH surfaces the portal
    // shows them on: the per-step error map on the Onboarding Summary, and the Onboarding
    // Status Detail rollup.
    //
    // These merchants are NOT excluded from any work sheet. The same trace is produced by
    // two opposite causes — the store served something other than JSON, or our model is
    // wrong for a valid payload — and the text does not say which, so nobody is billed for
    // it until a human decides. `Field` collapses the array indices so the property being
    // read ("image.src") is filterable across merchants; that is the column that says
    // whether this is one bug of ours or many merchants with bad data.
    const jrRows = jsonReviewRows(pi);
    const jrAoa: (string | number)[][] = [[
      "adID", "Field (model property)", "JSON Path", "Step", "Found On", "Position",
      "Error (verbatim)",
    ]];
    for (const j of jrRows) {
      jrAoa.push([j.adID, j.field, j.path, j.step, j.source, j.detail, j.error]);
    }
    const wsJr = XLSX.utils.aoa_to_sheet(withPlatformCol(jrAoa));
    wsJr["!cols"] = [{ wch: 42 }, { wch: 14 }, { wch: 24 }, { wch: 26 }, { wch: 26 },
                     { wch: 34 }, { wch: 46 }, { wch: 110 }];
    addAutoFilter(wsJr);
    XLSX.utils.book_append_sheet(wb, wsJr, "JSON - Review");
    jsonReviewStats = {
      rows: jrRows.length,
      merchants: new Set(jrRows.map(j => j.adID)).size,
      byField: [...jrRows.reduce((m, j) => m.set(j.field, (m.get(j.field) ?? 0) + 1), new Map<string, number>())]
        .sort((a, b) => b[1] - a[1]),
    };

    // ── Merchant-Side Ingestion — the WooCommerce blockers we cannot fix ───────
    // Every merchant whose PRODUCT/COLLECTION ingestion failed for a reason that lives on
    // the merchant's own storefront: hosting account suspended, Cloudflare/WAF blocking our
    // egress, the WC REST route missing, a non-JSON page where the API should be. None of
    // these is an engineering fix here — they need the merchant to act — so this is the
    // list to work the merchant side from.
    //
    // ⚠ NO EXISTING COUNT MOVES. Unlike Client Blocked (Re-OAuth), this population is NOT
    // carved out of scope: it stays in the enrichment problem set, State Readiness, the
    // step sheets and every denominator exactly as before. This sheet is a VIEW, added so
    // the merchant-side work is findable; deciding to exclude it from the actionable set
    // is a separate call, and making it silently here would move numbers nobody asked to
    // move. The credential (re-OAuth) rows deliberately appear on BOTH sheets and say so
    // in `Also on Client Blocked?`, so this sheet is the complete merchant-side list.
    //
    // SCOPE (2026-09-16, per ops): the sheet covers EVERY state, not just the main scope.
    // A suspended host / WAF / dead REST route / gone store is the merchant's to fix in any
    // state, and a carve-out was never a statement that their storefront is fine — it is a
    // statement about OUR worklist. Out-of-scope rows are MCP-only, come from the opt-in
    // probe (`piOutOfScope`), are NAMED as out of scope on their own row, and are counted
    // separately in the Summary. They still move no count: nothing else reads them.
    // `piOutOfScope === null` means the probe did not run — UNKNOWN, said in words on the
    // sheet, never rendered as "no out-of-scope merchant has a blocker".
    // `statusByAd` only knows the in-scope rows, so an out-of-scope merchant would land here
    // with a BLANK Status and an "Unknown band" — the two things this sheet must never print
    // when the extract plainly says otherwise. Fall back to the full extract, in-scope first.
    const stateAnyScope = new Map<string, string>();
    for (const raw of result.allRows) {
      const a = cellVal(raw, adIdKey);
      if (a && !stateAnyScope.has(a)) stateAnyScope.set(a, cellVal(raw, statusKey));
    }
    const msi = merchantSideIngestionSheet({
      pi, piOutOfScope, hasExpKey: !!result.expKey,
      stateOf: a => statusByAd.get(a) || stateAnyScope.get(a) || "",
    });
    stageSheet(wb, msi.ws, "Merchant-Side Ingestion");

    // ── Store Unavailable (Confirmed) — the hand-off list ─────────────────────
    //
    // "so i can find them lists and manually move to Store Unavailable" (2026-09-24, ops).
    // One row per merchant whose blocker CLAIMED the shop was down and whose storefront was
    // then browser-probed. Written even when empty, and its header states which of three
    // things an empty sheet means — not probed (UNKNOWN) · probed, nobody suspect · probed,
    // nobody actually down.
    //
    // The ACCESSIBLE rows are the point as much as the INACCESSIBLE ones: they are the
    // merchants you would have moved on the portal's wording and must NOT. REVIEW is its
    // own bucket and is never rounded into either (§7).
    const suHead = ["adID", "Platform", "State", "Band", "Move?", "Browser Verdict",
                    "Why the storefront was suspected", "Browser Reason", "Evidence",
                    "What the page showed", "Page Title", "Final URL", "HTTP", "Probed At",
                    "Screenshot", "Blocker (verbatim)"];
    const suRows: { sort: string; cells: (string | number)[] }[] = [];
    let suDown = 0, suUp = 0, suReview = 0;
    if (storefrontProbes) {
      for (const r of pi) {
        const kind = storefrontSuspectKind(r);
        if (!kind) continue;
        const p = storefrontProbes.get(r.adID);
        const state = statusByAd.get(r.adID) || stateAnyScope.get(r.adID) || "";
        const band  = statePriority(state);
        const mb    = merchantIngestBlocker(r);
        // A suspect with NO probe result is UNKNOWN — it is listed saying so, never
        // dropped and never counted as up or down.
        const verdict = p?.verdict ?? "NOT PROBED";
        if (p?.verdict === "INACCESSIBLE") suDown++;
        else if (p?.verdict === "ACCESSIBLE") suUp++;
        else if (p?.verdict === "REVIEW") suReview++;
        const move =
          verdict === "INACCESSIBLE" ? "YES — move to Store Unavailable"
          : verdict === "ACCESSIBLE" ? "NO — the shop is UP; do not move"
          : verdict === "REVIEW"     ? "CONFIRM BY HAND — the browser could not decide"
          : "UNKNOWN — this merchant was not probed";
        suRows.push({
          // Down first (the actual worklist), then review, then up, then unprobed.
          sort: `${verdict === "INACCESSIBLE" ? 0 : verdict === "REVIEW" ? 1 : verdict === "ACCESSIBLE" ? 2 : 3}|${r.adID}`,
          cells: [
            r.adID, platformOf(r.adID), state || "unknown — no Status in the extract",
            band.pri === null ? "Unknown band" : `P${band.pri}`,
            move, verdict, kind,
            p?.reason ?? "", p?.evidence ?? "", p?.observed ?? "",
            p?.pageTitle ?? "", p?.finalUrl ?? "", p?.httpStatus ?? "",
            p?.probedAt ?? "", p?.screenshot ?? "",
            // Already bounded where it entered the PiRow; writeXlsx() clips as the backstop.
            mb?.reason ?? "",
          ],
        });
      }
    }
    suRows.sort((a, b) => a.sort.localeCompare(b.sort));
    const suNote = !storefrontProbes
      ? "NOT PROBED — the storefront probe is opt-in and did not run on this pull. "
        + "An empty sheet here is UNKNOWN, NOT a finding that every storefront is fine. "
        + "Re-run the index with 'Probe storefronts' ticked."
      : suRows.length === 0
        ? "Probed: no merchant carried a storefront-existence blocker (suspended host · DNS · TLS · store gone · maintenance · refused), so there was nothing to confirm."
        : `Probed ${suRows.length} suspect merchant(s) — ${suDown} confirmed DOWN · ${suUp} actually UP (do NOT move) · ${suReview} need a human.`;
    // The three meanings of an empty list (not probed · nobody suspect · nobody down) must
    // survive the merge. The full sentence goes on this Kind's line in the WHERE TO LOOK guide;
    // the "Move?" header keeps a SHORT tag (it was a 200-char paragraph as a column header).
    suHead[4] = `Move? — ${!storefrontProbes ? "NOT PROBED (UNKNOWN)" : suRows.length === 0 ? "probed, nobody suspect" : `probed ${suRows.length}`}`;
    noteKind(wb, "Store Unavailable (Confirmed)", suNote);
    const wsSu = XLSX.utils.aoa_to_sheet([suHead, ...suRows.map(r => r.cells)]);
    wsSu["!cols"] = [{ wch: 42 }, { wch: 20 }, { wch: 18 }, { wch: 8 }, { wch: 40 }, { wch: 16 },
                     { wch: 20 }, { wch: 60 }, { wch: 60 }, { wch: 60 }, { wch: 36 }, { wch: 44 },
                     { wch: 8 }, { wch: 22 }, { wch: 40 }, { wch: 80 }];
    stageSheet(wb, wsSu, "Store Unavailable (Confirmed)");
    merchantIngestStats = msi.stats;

    // REMOVED 2026-08-24 — "Not Live (Enr Skipped)". Reproducible on EnrichmentStage2
    // Issues by filtering `Blocker Source = Expected (not live)`, and the skip reason is
    // spelled out in the Enrichment Blocker cell there. The notLive stat, its KPI tile, its
    // Summary row and its log line followed on 2026-10-07 (ops: no longer needed). The
    // enrichment-before-Live RULE is untouched — "Expected (not live)" still marks a
    // by-design Missing, and the Discussion's not_live skips stay on
    // "Enrichment Skipped (Discussion)".

    // REMOVED 2026-08-24 — "BA Upgrade Ready". Its population is the "Shipped - Why Not BA"
    // sheet filtered to `Verdict = NO BLOCKER FOUND`, and its only unique columns (Last
    // Test At · Session) moved there. `baReady` is still computed — it feeds the KPI tile,
    // the Summary and the baTestFailed count.

    // ── Test Failed ────────────────────────────────────────────────────────────
    // EVERY merchant whose last Discussion test FAILED, in ANY state — Shipped,
    // Flighting, Bug Fixing, Merchant Testing, and Blocked on Merchant. This is the
    // reconciliation list against the portal's Test Failed count, so it is NOT gated on
    // readiness: "All Readiness Green" is a COLUMN, not a filter, and the old curated
    // retest list is one AutoFilter away (All Readiness Green = Yes + Testable = Yes).
    //
    //   State                — the merchant's lifecycle state (Shipped / Bug Fixing / …).
    //   Scope                — In scope, or "Out of scope (Blocked on Merchant)". Those
    //                          merchants are excluded from every OTHER count in this
    //                          workbook; they are queried only to appear here.
    //   Blocker Note         — why this merchant is not green, most-blocking first. A
    //                          WooCommerce credentials failure is called out explicitly:
    //                          only the merchant can fix it (re-OAuth), so it is never a
    //                          retest candidate no matter what the other columns say.
    //   All Readiness Green  — Product Index pass · no failed/missing steps ·
    //                          Enrichment Completed · BrandVoice + ClientConfig enabled.
    //   Testable             — the "on the retest list?" filter: Yes · No — onboarding
    //                          enrichment not Completed. ⚠ "No — JS disabled" can no longer
    //                          appear: those merchants are OFF this sheet (2026-09-22) —
    //                          the harness cannot run there, so the portal's "fail" is a
    //                          test that never happened. Counted in the Summary, and every
    //                          one of them is still on "Readiness".
    //
    // Enrichment is cross-checked on BOTH surfaces: "EnrichmentStage2 (Readiness)" is the
    // gating Readiness-tab value; "Enrichment (Onboarding)" is the onboarding tab's own
    // `enrichmentCompletion` step, and "Enrichment Source Agreement" states whether they
    // agree. "Enrichment Total Time (secs)" is the SUM of every enrichment step's portal
    // "Time Elapsed (secs)" (numeric, so it sorts/filters); "Enrichment Step Timing" is
    // the per-step breakdown, because a total alone hides which part was slow or broke.
    // "N/A" = the payload reports no duration, NOT 0s. "Enrichment vs Test" orders the
    // last test against enrichment (a test that ran BEFORE enrichment finished is a stale
    // failure); blank when either timestamp is unknown.
    const gtHeader = ["adID", "Platform", "State", "Scope", "Variation", "Blocker Note", "All Readiness Green", "Green (errors ignored when Fully Onboarded)", "Onboarding Status (portal)", "Onboarding Status Details (portal)", "Onboarding Errors Ignored", "Product Index", "Onboarding Steps", ...ONB_HEADERS_FULL, "EnrichmentStage2 (Readiness)", "Enrichment (Onboarding)", "Enrichment Step At (Onboarding)", "Enrichment Total Time (secs)", "Enrichment Step Timing", "Enrichment Source Agreement", "BrandVoice", "ClientConfig", "Test Result", "Last Test At", "Enrichment vs Test", "Duration", "Session", "Testable", "Not Testable Reason", "Test Timeline"];
    const gtRow = (row: RawRow, blockedScope: boolean): (string | number)[] => {
      const adID = cellVal(row, adIdKey);
      const pr   = tfPiByAd.get(adID);
      const ntWhy = jsDisabledReason(pr, row);
      const nt   = !!ntWhy;
      const enrV = enrichmentVerdictFor(pr, e2Key ? cellVal(row, e2Key) : "");
      const dis  = enrichmentAgreement(pr, enrV);
      const bv   = bvKey && isEmpty(cellVal(row, bvKey)) ? "Missing" : "Enabled";
      const cc   = ccKey && isEmpty(cellVal(row, ccKey)) ? "Missing" : "Enabled";
      const stale = staleOnboardingErrors(pr);
      return [
        adID,
        platformOf(adID),
        cellVal(row, statusKey),
        blockedScope ? "Out of scope (Blocked on Merchant)" : "In scope",
        tfVariationLabel(adID, blockedScope),
        testFailedBlockerNote(pr, enrV, bv, cc),
        // computeGreenReady only ever scans in-scope rows, so a Blocked-on-Merchant row
        // was never evaluated — say so rather than reporting a "No" we did not compute.
        blockedScope ? "n/a (out of scope)" : greenAdIds.has(adID) ? "Yes" : "No",
        // The same question with the portal's Fully-Onboarded verdict believed. It differs
        // from the strict column ONLY for merchants carrying stale onboarding errors.
        blockedScope ? "n/a (out of scope)" : greenRelaxedAdIds.has(adID) ? "Yes" : "No",
        onboardingRollupLabel(pr),
        pr?.onboardingStatusDetail ?? "",
        // What was ignored, spelled out — never a silent suppression.
        stale.length ? `${stale.length} stale onboarding error(s) ignored: ${stale.join(" · ")}` : "",
        pr?.statusLabel ?? "",
        stepHealth(pr),
        // Same Onboarding-tab block as every other sheet, plus the full tab dump — this
        // is the sheet you work a merchant from, so it carries the whole tab inline.
        ...onbCellsFull(pr),
        enrV,
        onboardingEnrichmentStatus(pr),
        enrichmentAtFor(pr, "onboarding"),
        enrichmentDurationSec(pr) ?? "N/A",   // numeric when known → sortable/filterable
        enrichmentTimingLabel(pr),
        dis || "agree",
        bv,
        cc,
        "Fail",
        pr?.testFinishedAt ?? "",
        enrichmentVsTest(pr),
        pr?.testDurationSec != null ? `${pr.testDurationSec}s` : "",
        pr?.testSession ?? "",
        nt ? "No — JS disabled" : dis ? "No — onboarding enrichment not Completed" : "Yes",
        ntWhy,
        formatTimeline(pr?.testTimeline),
      ];
    };
    // Row order = work order: the clean retest list first (green + testable), then the
    // rest of the green rows (carved out by JS-disabled / enrichment disagreement), then
    // every other failure, then the out-of-scope Blocked-on-Merchant ones last.
    const tfRows: (string | number)[][] = [];
    const retestSet   = new Set(greenTestFailed.map(r => cellVal(r, adIdKey)));
    const carvedSet   = new Set([...enrMismatchRows, ...notTestableRows].map(r => cellVal(r, adIdKey)));
    const rank = (adID: string): number => retestSet.has(adID) ? 0 : carvedSet.has(adID) ? 1 : 2;
    // Variation is carried alongside each row so the two per-variation sheets are cut from
    // exactly the rows the combined sheet shows — they can never drift apart.
    const tfTagged: { row: (string | number)[]; variation: 1 | 2 }[] = [];
    for (const r of [...testFailedInScope].sort((a, b) => rank(cellVal(a, adIdKey)) - rank(cellVal(b, adIdKey)))) {
      tfTagged.push({ row: gtRow(r, false), variation: tfVariation(cellVal(r, adIdKey), false) });
    }
    for (const r of testFailedBlocked) tfTagged.push({ row: gtRow(r, true), variation: 2 });
    tfRows.push(...tfTagged.map(t => t.row));

    const tfWidths = [
      { wch: 42 }, { wch: 12 }, { wch: 18 }, { wch: 32 }, { wch: 46 }, { wch: 60 }, { wch: 20 },
      { wch: 34 }, { wch: 34 }, { wch: 60 }, { wch: 70 }, { wch: 16 }, { wch: 20 },
      ...ONB_WIDTHS_FULL,
      { wch: 26 }, { wch: 22 }, { wch: 26 }, { wch: 26 }, { wch: 64 }, { wch: 52 }, { wch: 12 }, { wch: 12 },
      { wch: 12 }, { wch: 22 }, { wch: 46 }, { wch: 10 }, { wch: 36 }, { wch: 40 }, { wch: 44 }, { wch: 80 },
    ];
    const wsGt = XLSX.utils.aoa_to_sheet([gtHeader, ...tfRows]);
    // Spread the shared widths rather than restating them — the block has changed size
    // twice, and a hand-kept copy silently misaligns every column after it.
    wsGt["!cols"] = tfWidths;
    addAutoFilter(wsGt);
    XLSX.utils.book_append_sheet(wb, wsGt, "Test Failed");

    // ── Test Failed - JS Disabled (2026-10-07, ops) ─────────────────────────────
    // The failures cut from "Test Failed" because the store has JavaScript OFF: the test
    // never ran and nothing on our side fixes it — the merchant is asked to enable JS
    // (Email Tools → Script Email). Until now they were only findable by filtering one
    // column of the whole-fleet State Readiness sheet, so a 130-row Test Failed sheet read
    // as "every failure is testable" with 64 of them nowhere in sight. Placed right after
    // "Test Failed" so the two are read together; same rows the Summary subtracts.
    // Written even when empty — "nobody is JS-disabled" must be visibly asserted.
    {
      const jsSrc = (why: string): string =>
        /^Portal/.test(why) ? (/timeline:/.test(why) ? "Both — portal flag + failure timeline" : "Portal IsJSEnabled = false")
                            : "Failure timeline";
      const stOrder = (st: string) => { const i = ["Shipped", "Flighting", "Merchant Testing", "Processing"].indexOf(st); return i < 0 ? 99 : i; };
      const jsRows = testFailedJsDisabled.map(row => {
        const adID = cellVal(row, adIdKey);
        const pr   = tfPiByAd.get(adID);
        const why  = jsDisabledReason(pr, row);
        return [adID, platformOf(adID), cellVal(row, statusKey), result.expKey ? cellVal(row, result.expKey) : "",
                // The portal flag alone has no more words than its Source — say so once, not twice.
                jsSrc(why), why === jsSrc(why) ? "(the portal flag is the whole reason — no timeline evidence)" : why,
                pr?.testFinishedAt ?? "", formatTimeline(pr?.testTimeline)];
      }).sort((a, b) => stOrder(String(a[2])) - stOrder(String(b[2])) || String(a[0]).localeCompare(String(b[0])));
      const wsJs = XLSX.utils.aoa_to_sheet([
        ["adID", "Platform", "State", "Experience", "JS Disabled — Source", "Why (verbatim)", "Last Test At", "Test Timeline"],
        ...jsRows,
      ]);
      wsJs["!cols"] = [{ wch: 42 }, { wch: 12 }, { wch: 18 }, { wch: 10 }, { wch: 34 }, { wch: 60 }, { wch: 22 }, { wch: 80 }];
      addAutoFilter(wsJs);
      XLSX.utils.book_append_sheet(wb, wsJs, "Test Failed - JS Disabled");

      // ── JS Unknown (G5, 2026-12-07, readiness review §4.5) ─────────────────────────
      // The portal's IsJSEnabled is blank / "Unknown" — not false, not true (§0: UNKNOWN is
      // never a verdict). The flag, the latest Product Ingestion error, its owner and what
      // to do used to sit on three sheets. One row each here, in-scope merchants. A
      // merchant-side blocked one is COUNTED in the header, not listed: its adID belongs on
      // Merchant-Side Ingestion, which already carries its move. Written even when empty.
      const ingByAd = new Map<string, IngestionErrorRow>();
      for (const e of ingestionErrorRows(pi ?? [])) if (!ingByAd.has(e.adID)) ingByAd.set(e.adID, e);
      const unknownJs = inScope.filter(row => portalJsFlag(row) === "");
      const juBlocked = unknownJs.filter(row => mbAd(cellVal(row, adIdKey))).length;
      const juRows = unknownJs.filter(notMb).map(row => {
        const adID = cellVal(row, adIdKey);
        const pr   = tfPiByAd.get(adID);
        const ing  = ingByAd.get(adID);
        const raw  = Object.entries(row).find(([h]) => h.replace(/[\s_]/g, "").toLowerCase() === "isjsenabled")?.[1];
        const tl   = jsDisabledReason(pr, row);
        const move = !pr ? "UNKNOWN — not indexed; run the index before deciding"
          : tl ? "Treat as JS DISABLED — the failure timeline says so; Script Email (Email Tools), then re-test"
          : !ing ? "Check JS by hand (🔦 Status & JS) — no ingestion error; the portal flag alone is UNKNOWN"
          : ing.cls.verdict === "Ours" ? "Keep — the ingestion error is OURS: fix it, then re-check JS"
          : ing.cls.verdict === "Merchant" ? "Confirm first — a merchant-side wording, but not a determined blocker"
          : "Confirm first — the ingestion error is unclassified (REVIEW / JSON)";
        return [adID, platformOf(adID), cellVal(row, statusKey), priorityTag(cellVal(row, statusKey)),
          `${String(raw ?? "").trim() || "(blank)"} — UNKNOWN`, tl || "none in the failure timeline",
          ing ? ing.step : pr ? "none — no ingestion error" : "UNKNOWN — not indexed",
          ing ? ing.error : "", ing ? `${ing.cls.verdict} — ${ing.cls.label}` : "", move];
      }).sort((a, b) => String(a[3]).localeCompare(String(b[3])) || String(a[0]).localeCompare(String(b[0])));
      const wsJu = XLSX.utils.aoa_to_sheet([
        ["adID", "Platform", "State", "Pri", "IsJSEnabled (portal)", "JS Signal (timeline)",
         "Latest Ingestion Step", "Ingestion Error (verbatim)", "Owner (confirm before escalating)", "Recommended Move"],
        ...juRows,
        ...(juBlocked ? [[`(+${juBlocked} merchant-side blocked — listed on 'Merchant-Side Ingestion' with their move, not here)`]] : []),
      ]);
      wsJu["!cols"] = [{ wch: 42 }, { wch: 12 }, { wch: 18 }, { wch: 6 }, { wch: 22 }, { wch: 40 }, { wch: 28 }, { wch: 80 }, { wch: 40 }, { wch: 70 }];
      addAutoFilter(wsJu);
      XLSX.utils.book_append_sheet(wb, wsJu, "JS Unknown");
    }

    // ── Green - Test Not Run — the test queue (greenTestNotRun) ──────────────────
    // Written even when empty: "nobody green is untested" must be visibly asserted.
    {
      const wsGnr = XLSX.utils.aoa_to_sheet([
        ["Queue #", "adID", "Platform", "Pri", "State", "Experience", "Queue", "Why", "Green Basis", "Test Status",
         "IsJSEnabled (portal)", "EnrichmentStage2 (Readiness)", "Enrichment (Onboarding)", "Enrichment Source Agreement",
         "Enrichment Completed At", "Onboarding Status (portal)"],
        ...greenNotRun.map((r, i) => [i + 1, r.adID, r.platform, r.pri, r.state, r.experience, r.queue, r.why, r.greenBasis,
          r.testStatus, r.jsEnabled, r.enrichmentReadiness, r.enrichmentOnboarding, r.agreement, r.enrichmentAt, r.onboarding]),
      ]);
      wsGnr["!cols"] = [{ wch: 8 }, { wch: 42 }, { wch: 12 }, { wch: 6 }, { wch: 18 }, { wch: 10 }, { wch: 18 }, { wch: 70 },
                        { wch: 40 }, { wch: 40 }, { wch: 18 }, { wch: 22 }, { wch: 22 }, { wch: 40 }, { wch: 24 }, { wch: 30 }];
      addAutoFilter(wsGnr);
      XLSX.utils.book_append_sheet(wb, wsGnr, "Green - Test Not Run");
    }

    // ── The same failures, split into the two variations ───────────────────────
    // The combined sheet above answers "how many failed"; these answer "which ones are
    // worth retesting right now". V1 is the actionable list — finished everywhere except
    // the test. V2 is everything still mid-flight, where a retest just re-fails.
    const tfV1 = tfTagged.filter(t => t.variation === 1).map(t => t.row);
    const tfV2 = tfTagged.filter(t => t.variation === 2).map(t => t.row);
    // REMOVED 2026-08-24 — "Test Failed V1 Green+Onbrd" / "Test Failed V2 Incomplete".
    // The two sheets PARTITION the "Test Failed" sheet exactly (locked by a test), and that
    // sheet already carries a `Variation` column — so they were the same ~30-column rows
    // written three times. Filter `Variation` there. tfV1/tfV2 still drive the Summary, the
    // run log and the dashboard tiles, which are computed from computeTestFailedVariations
    // and never read these sheets.
    void tfV1; void tfV2;

    // (The cross-merchant step table lives on the "Steps (Failed-Skipped)" sheet below.)

    // REMOVED 2026-12-02 — "State Readiness". Same merchants as "Readiness"; its test
    // columns (Test Result · Bucket · JS Disabled · Last Test At · Duration · Session · Test
    // Status Note · Test Timeline) are on "Readiness" now. stateRows still drives the Summary.
  }

  // Summary
  const piStats = pi ? summarize(pi) : null;
  // Same for eligibility: every not-"Eligible" main-scope row counted by its bucket.
  const neByBucket = (["Not Eligible", "In Progress", "Unknown", "Other"] as EligibilityBucket[])
    .map(b => [b, notEligible.filter(r => eligibilityBucket(cosmosKey ? extractCosmosEligibility(cellVal(r, cosmosKey)) : "") === b).length] as [string, number])
    .filter(([, n]) => n > 0);
  // Removed, never dropped: every out-of-scope row is counted by its state, worst-first by size.
  const oosByState = [...outOfScope.reduce(
    (m, r) => m.set(cellVal(r, statusKey) || "(blank state)", (m.get(cellVal(r, statusKey) || "(blank state)") ?? 0) + 1),
    new Map<string, number>(),
  )].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  // BA Upgrade Ready brands whose last test FAILED (upgrade-ready yet still red).
  const baTestFailed = baReady.filter(row => piByAd.get(cellVal(row, adIdKey))?.testStatus === "fail").length;
  // WHAT THIS WORKBOOK LOOKED AT — before any count. Domain Rule 2d: an empty sheet is a
  // claim about the population as much as about the classifier, so the population is
  // stated where the counts are read, not only in the filename.
  const popRows: (string | number)[][] = [
    ["POPULATION — what was pulled", result.datasetLabel || "unstated (uploaded workbook)"],
    ["  ↳ exactly", result.population
      || "UNKNOWN — this workbook was built from an uploaded file, so what it covers is whatever was exported. "
       + "Do not read a count of 0 on any sheet as \"nobody matched\"."],
    [],
  ];

  const summaryRows: (string | number)[][] = [
    ["MCP Validation Report"],
    ["Generated", date],
    [],
    ...popRows,
    ["Category",                                         "Count"],
    ["Total rows (input)",                               result.allRows.length],
    ["WordPress / Wix EXCLUDED — not read, on no sheet (not in the total above)", (result.platformExcluded?.length ?? 0)],
    ...["WordPress", "Wix"].map((p): (string | number)[] =>
      [`  ↳ ${p}`, (result.platformExcluded ?? []).filter(r => r.PlatformExcluded === p).length]),
    ["Out of scope (removed) — main scope is Shipped · Flighting · Merchant Testing · Processing", outOfScope.length],
    ...oosByState.map(([st, n]): (string | number)[] => [`  ↳ ${st} — no row on any sheet`, n]),
    ...(uiMismatchStats ? [
      ["SEMANTIQ UI MISMATCH — the portal contradicting itself (sheet: 'SemantIQ UI Mismatch'; a report about the portal, no count moves)", ""],
      ["  Merchants with ≥1 mismatch", uiMismatchStats.merchants],
      ...uiMismatchStats.byCheck.map(([c, n]): (string | number)[] => [`  ↳ ${UI_MISMATCH_LABEL[c]}`, n]),
      ["  Not checked — onboarding payload never analysed (UNKNOWN, not consistent)", uiMismatchStats.unread],
    ] : []),
    ...(e2OnlyStats ? [
      ["ENRICHMENT ISSUES — is enrichment the only issue? (sheet: 'Enrichment Issues', columns 'Enrichment Only?' + 'Other Issues Remaining')", ""],
      ["  Enrichment only", e2OnlyStats.only],
      ["  Other issues too", e2OnlyStats.other],
      ["  UNKNOWN — not read, never counted as enrichment only", e2OnlyStats.unknown],
      [],
    ] as (string | number)[][] : []),
    ...(enrichSkipStats ? [
      ["ENRICHMENT SKIPPED (Discussion) — a trigger the pipeline threw away (sheet: 'Enrichment Skipped (Discussion)')", ""],
      ["  Merchants whose enrichment was skipped for a reason that is NOT not_live", enrichSkipStats.noOp],
      ["  Manual retriggers DISCARDED by the pipeline", enrichSkipStats.discarded],
      ["  ↳ across merchants", enrichSkipStats.discardedMerchants],
      ["  SKIP CHECK — is the skip hiding an index block or an Enrichment-tab Stage failure? (worst first)", enrichSkipStats.merchants],
      ["    STAGE FAILED — Enrichment tab shows a stage (Stage 2 / 3 …) Failed; the skip hides it", enrichSkipStats.byCheck["STAGE FAILED"]],
      ["    NO CONFIG — Enrichment tab has no AdvertiserEnrichmentConfig", enrichSkipStats.byCheck["NO CONFIG"]],
      ["    INDEX BLOCKED — product index not built / index step missing; fix the index first", enrichSkipStats.byCheck["INDEX BLOCKED"]],
      ["    UNKNOWN — onboarding payload or Enrichment tab not read (never counted as clean)", enrichSkipStats.byCheck["UNKNOWN"]],
      ["    NOT STARTED — index built, no stage ran, none failed", enrichSkipStats.byCheck["NOT STARTED"]],
      ["    RUNNING — a stage is Queued / In Progress", enrichSkipStats.byCheck["RUNNING"]],
      ["    COMPLETED — Stage 1-3 Completed; the skip is harmless", enrichSkipStats.byCheck["COMPLETED"]],
      [],
    ] as (string | number)[][] : []),
    ...(enrichTabStats ? [
      ["ENRICHMENT TAB — Stage failures (every indexed, non-merchant-blocked merchant; read per merchant)", ""],
      ["  Enrichment tab read", enrichTabStats.read],
      ["  UNKNOWN — Enrichment tab NOT read (never counted as no failure)", enrichTabStats.unread],
      ["  NO CONFIG — no AdvertiserEnrichmentConfig (404)", enrichTabStats.noConfig],
      ["  Merchants with a stage FAILED now", enrichTabStats.failed],
      ...enrichTabStats.byStage.map(([k, n]) => [`    ↳ ${k} failed`, n] as (string | number)[]),
      ["  STALE — the stage failed BEFORE the index last completed: RESET the config, a retrigger is discarded", enrichTabStats.stale],
      ["    ↳ of which enrichment triggers were skipped (already retriggered, in vain)", enrichTabStats.staleSkipped],
      ...enrichTabStats.staleByReason.map(([k, n]) => [`    ↳ ${k}`, n] as (string | number)[]),
      [],
    ] as (string | number)[][] : []),
    ...(enrichStallStats ? [
      ["ENRICHMENT NOT STARTED — index or enrichment? ('Enrichment Issues', column 'Not Started — Whose Side?'; Readiness not green)", enrichStallStats.total],
      ...(enrichStallOffSheet.length ? [["  ⚠ not-started merchants NOT on 'Enrichment Issues' (listed here so none is silent)",
        enrichStallOffSheet.slice(0, 10).join(" · ") + (enrichStallOffSheet.length > 10 ? ` …+${enrichStallOffSheet.length - 10}` : "")]] : []),
      ["  INDEX side — product index not built / index step missing", enrichStallStats.index],
      ["  ENRICHMENT side — index built, enrichment never started / config missing / 'already in summary'", enrichStallStats.enrichment],
      ["  UNKNOWN — not indexed, payload or Discussion unread (never assigned a side)", enrichStallStats.unknown],
      ["  EXPECTED — index built, not live yet", enrichStallStats.expected],
      ["  ↳ AdvertiserEnrichmentConfig MISSING", enrichStallStats.aecMissing],
      ["  ↳ answered 'enrichment_already_in_summary' while Readiness is not green", enrichStallStats.inSummary],
      ["  Merchant-side blocked — counted, listed on 'Merchant-Side Ingestion'", enrichStallStats.merchantBlocked],
      [],
    ] as (string | number)[][] : []),
    ...(result.issueDiff ? [
      [`RESOLVED SINCE LAST RUN — vs ${result.issueDiff.prevTs.slice(0, 16).replace("T", " ")} UTC, same dataset (sheet: 'Resolved Since Last Run')`, ""],
      ["  Issue · " + OUTCOME_ORDER.join(" / "), ""],
      ...ISSUE_CATS.filter(c => result.issueDiff!.counts[c]).map((c): (string | number)[] =>
        [`  ${c}`, OUTCOME_ORDER.map(o => result.issueDiff!.counts[c][o] ?? 0).join(" / ")]),
      ["  Resolved AFTER a retrigger of that step", result.issueDiff.resolvedAfterRetrigger],
      ["  Retriggered but STILL THERE", result.issueDiff.stillAfterRetrigger],
      ["  LEFT THE PULL / UNKNOWN are never counted as resolved", ""],
      [],
    ] as (string | number)[][] : [
      ["RESOLVED SINCE LAST RUN", result.issueDiffNote ?? "Not compared — not a live run"],
      [],
    ] as (string | number)[][]),
    ["Not eligible (removed) — only CosmosMetadata isEligible \"Eligible\" is in scope (sheet: 'Not Eligible (Out of Scope)')", notEligible.length],
    ...neByBucket.map(([b, n]): (string | number)[] => [`  ↳ ${b}`, n]),
    // BY STATE (2026-09-22, ops): "I am seeing 1256 merchant testing" against 1,005 on the
    // sheets. The safety carve-out is the bulk of that gap and it was a single number, so
    // the difference could not be reconciled per state. Every removal is now attributable.
    ["SafetyCheckStatus not Safe (removed)",             result.safetyExcluded.length],
    // The portal's ATS override outranks the export column — kept, and the count says so.
    ["SafetyCheckStatus not Safe but Cleared (ATS override) — KEPT in scope", result.safetyOverrideKept.length],
    ...realUnsafeSummaryAoa(realUnsafeRows(result), realUnsafeDeltaOf(result, realUnsafeRows(result))),
    ...blockRevertSummaryAoa(blockRevertRows(result, pi, piOutOfScope)),
    ...(() => {
      const by = new Map<string, number>();
      for (const r of dedupeByAdId(result.safetyExcluded, adIdKey)) {
        const st = cellVal(r, statusKey) || "(no Status in the extract)";
        by.set(st, (by.get(st) ?? 0) + 1);
      }
      return [...by.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([st, n]): (string | number)[] => [`  ↳ ${st}`, n]);
    })(),
    // Reported, never subtracted: a missing Clarity project carves nobody out of anything.
    // MISSING and UNKNOWN stay on separate lines — one is a finding, the other is a gap in
    // what could be read (sheet: 'No Clarity Project').
    ["Clarity Project MISSING on the SemantIQ Overview (sheet: 'No Clarity Project')", clarityGaps.missing],
    ["  ↳ of those, in export scope (the listed rows)",   clarityGaps.missingInScope],
    ["  ↳ on carved-out merchants — counted, NOT listed",  clarityGaps.carvedOutMissing],
    [clarityGaps.hasCosmosColumn
      ? "Clarity Project UNKNOWN — CosmosMetadata empty or unreadable (never counted as missing)"
      : "Clarity Project UNKNOWN — the extract has NO CosmosMetadata column, so nothing could be read",
      clarityGaps.unknown],
    ["Clarity Project linked",                           clarityGaps.linked],
    // A blocker outranks the state (2026-09-21, ops): a Shipped merchant with a
    // merchant-side block is OUT of scope. The subtraction is printed rather than applied
    // silently, so the roster figure still reconciles: state+eligibility − blocked = workable.
    ["In scope by state + eligibility (Index roster — BEFORE the blocked carve-out)", inScope.length],
    ["  ↳ Merchant-side BLOCKED (out of scope in ANY state, Shipped included)", merchantBlockedN],
    ["In scope — WORKABLE (state + eligibility − blocked)", actionableInScope],
    [],
    ["ISSUES (within in-scope rows)",                    ""],
    ["EnrichmentStage2 — Failed (Readiness)",            enr.failed.length],
    ["EnrichmentStage2 — In Progress (queued / started)", enr.inProgress.length],
    ["EnrichmentStage2 — Missing (Readiness)",           enr.missing.length],
    ["EnrichmentStage2 — Completed (Readiness)",         enr.okCount],
    ["Merchant-side blocked (re-OAuth / storefront — EXCLUDED from every sheet)", enr.merchantBlocked.length],
    ...(jsonReviewStats ? [
      ["JSON - REVIEW — parse/deserialize failures, NOT attributed (sheet: 'JSON - Review')", jsonReviewStats.rows],
      ["  ↳ merchants affected (they stay on every work sheet until someone decides)", jsonReviewStats.merchants],
      ...jsonReviewStats.byField.slice(0, 6).map(([f, n]) => [`  · field ${f}`, n] as (string | number)[]),
      [],
    ] as (string | number)[][] : []),
    ...(errorCatalogStats ? [
      ["ERROR CATALOG — unique errors across every failed step (sheet: 'Error Catalog')", errorCatalogStats.total],
      ["  ⚠ REVIEW — no rule matches the wording; nobody has decided whose it is", errorCatalogStats.review],
      ["  · Merchant-side (these exclude the merchant)", errorCatalogStats.merchant],
      ["  · Ours (the merchant stays on every work sheet)", errorCatalogStats.ours],
      ...errorCatalogStats.reviewTop.map(t => [`    ↳ REVIEW: ${t}`, ""] as (string | number)[]),
      [],
    ] as (string | number)[][] : []),
    ["MERCHANT-SIDE INGESTION — 'Merchant-Side Ingestion' sheet (EXCLUDED from every count)",
      merchantIngestStats ? merchantIngestStats.total : "run index for this"],
    ...(merchantIngestStats ? [
      ["  ↳ of which the credential (re-OAuth) rows also on 'Client Blocked (Re-OAuth)'",
        merchantIngestStats.alsoClientBlocked],
      ["  ↳ CAUSE UNDETERMINED — the portal returned a non-JSON page and named no reason",
        merchantIngestStats.undetermined],
      ["  ⚠ ALSO carrying a failure that is OURS (429 · 5xx · OOM · deserializer · index capacity)",
        merchantIngestStats.alsoOurs],
      ...(merchantIngestStats.alsoOurs
        ? [["    ↳ they left the work sheets with the merchant — filter '⚠ Also OURS' on that sheet",
            merchantIngestStats.oursAds.slice(0, 6).join(" · ") +
            (merchantIngestStats.oursAds.length > 6 ? ` …+${merchantIngestStats.oursAds.length - 6}` : "")]]
        : []),
      ...merchantIngestStats.byKind.map(([label, n]) => [`  · ${label}`, n] as (string | number)[]),
      // All states (2026-09-16): the sheet covers carved-out MCP merchants too. Named and
      // counted here, in NO other count — the in-scope numbers above are unchanged.
      ["  ↳ OUT-OF-SCOPE rows on that sheet (state · eligibility · safety carve-outs)",
        merchantIngestStats.probed === null
          ? "sweep NOT RUN — UNKNOWN, not zero"
          : merchantIngestStats.outOfScopeRows],
      ["    ↳ carved-out MCP merchants probed",
        merchantIngestStats.probed === null
          ? "tick “also probe out-of-scope” before the index run"
          : merchantIngestStats.probed],
    ] as (string | number)[][] : []),
    ["  ── Enrichment by state set (Failed · In Progress · Missing) ──", ""],
    ...STATE_GROUP_ORDER.map(g => [
      `  ${STATE_GROUP_LABELS[g]}${enrichmentExpectedMissing(g) ? "  (Missing is BY DESIGN — enrichment waits for Live)" : ""}`,
      `${enrGroups[g].failed} · ${enrGroups[g].inProgress} · ${enrGroups[g].missing}`,
    ] as (string | number)[]),
    ["  Enrichment FAILED — not-live states (Processing / Merchant Testing / other)",
      enrFailedRows.filter(e => e.group !== "shipped_flighting").length],
    (() => { const e = enrichmentEscalation(enrFailedRows.map(r => r.adID)); return [e.line, enrFailedRows.length, e.list] as (string | number)[]; })(),
    ["IsBrandVoiceEnabled — missing",                    brandVoiceMissing.length],
    ["IsClientConfigEnabled — missing",                  clientConfigMissing.length],
    [],
    ["PRODUCT INDEX (Readiness — productIndexCreation)", piStats ? "" : "not run"],
  ];
  if (piStats) {
    summaryRows.push(
      ["adIDs queried",                            piStats.total],
      ["Product Index Failed",                     piStats.failed],
      ["Product Index Unknown (indeterminate)",    piStats.unknown],
      ["Fetch Pending / Error",                    piStats.fetchErrors],
      ["OK (index created)",                       piStats.passed],
      ["Ingestion Blocked (total)",                piStats.notReached],
      ["  ↳ ProductIngestion failed",              piStats.ingestionBlocked],
      ["  ↳ Not Started (no ingestion yet)",       piStats.notReached - piStats.ingestionBlocked],
      [],
      ["WEBHOOKS (Shopify only; WooCommerce skipped = N/A)", ""],
      ["Webhooks — Registered (Shopify)",          piStats.webhookRegistered],
      ["Webhooks — Missing (Shopify)",             piStats.webhookMissing],
      ["Webhooks — Unknown (Shopify 401/502)",     piStats.webhookUnknown],
      ["Webhooks — NOT CHECKED (check skipped — UNKNOWN, not a verdict)", piStats.webhookNotChecked ?? 0],
      ["Webhooks — N/A (WooCommerce)",             piStats.webhookNa],
      ["  ↳ store signal — the webhook error says the store is gone (402 Unavailable Shop · DNS …), the app token was revoked (merchant must re-authenticate) or every topic is missing; check the storefront / ask the merchant, do not register ('Webhook Issues')",
        (pi ?? []).filter(r => r.webhookStoreSignal).length],
      [],
      ["Step failures (in-progress / Queued excluded)", piStats.stepFailures],
      ["Steps skipped (reported, NOT counted as failures)", piStats.stepSkips],
      ["  ↳ merchants with ≥1 skipped step",         piStats.adIdsWithSkips],
      ["adIDs missing required steps",             piStats.adIdsMissingSteps],
      [],
      // ── DOUBLE VERIFICATION ─────────────────────────────────────────────────────
      // Every failure claim cross-checked against the other surfaces the portal
      // publishes. See the "Verification" sheet for the per-claim audit trail.
      ["DOUBLE VERIFICATION — every failure claim cross-checked (FALSE / DISPUTED listed on 'Portal Disagreements', Kind = Verification)", ""],
      ["Failure claims made (all sources)",         piStats.vClaims],
      ["  ✔ Confirmed — ≥2 agreeing sources",       piStats.vConfirmed],
      ["  ✖ FALSE errors — stale / superseded (still listed, NOT counted as blockers)", piStats.vFalse],
      ["    ↳ merchants carrying ≥1 false error",   piStats.adIdsWithFalse],
      ["  ⚠ Disputed — the portal's rollup and its own step table contradict each other", piStats.vDisputed],
      ["    ↳ merchants needing a human to break the tie", piStats.adIdsWithDisputed],
      ["  ? Unverified — only ONE source could speak (UNKNOWN, never 'fine')", piStats.vUnverified],
      ["Merchants whose payload mixes >1 onboarding attempt (why reasons go stale)", piStats.adIdsMultiAttempt],
      ["Merchants NOT verified at all (payload unreadable — UNKNOWN, not clean)", piStats.adIdsNotVerified],
      [],
      // ── Onboarding errors by state ────────────────────────────────────────────
      // Every headline used to be Shipped/Flighting-scoped, so a Merchant Testing merchant
      // with a broken onboarding run had no number anywhere. Each group gets its own.
      // ONBOARDING only — the enrichment carve-out is untouched.
      ...(pi ? (() => {
        const g = onboardingErrorsByGroup(result, pi);
        const rows: (string | number)[][] = [
          ["ONBOARDING ERRORS BY STATE (Failed · MISSING · no-status; Skipped / N-A timing are NOT errors)", ""],
        ];
        for (const key of STATE_GROUP_ORDER) {
          const x = g[key];
          if (x.total === 0) continue;
          rows.push([`${STATE_GROUP_LABELS[key]} — merchants with an onboarding error`, x.merchants]);
          rows.push([`  ↳ of ${x.total} in scope · ${x.clean} clean${x.notIndexed ? ` · ${x.notIndexed} NOT indexed (unknown)` : ""}`,
                     `failed ${x.failed} · missing ${x.missing}${x.noStatus ? ` · no-status ${x.noStatus}` : ""}`]);
          if (x.clientBlocked) {
            rows.push([`  ↳ EXCLUDED — merchant-side blocked (re-OAuth / suspended host / CDN / REST route …)`, x.clientBlocked]);
          }
          if (x.completeIgnored) {
            rows.push([`  ↳ IGNORED — portal: all onboarding steps completed successfully (leftover step errors)`, x.completeIgnored]);
          }
        }
        if (onbProgressStats) {
          rows.push(["ONBOARDING PARTIAL / IN PROGRESS — portal says not finished ('Onboarding Failures' sheet, Kind = Onboarding Partial / In Progress)",
                     onbProgressStats.partial + onbProgressStats.inProgress]);
          rows.push(["  ↳ Partial", onbProgressStats.partial]);
          rows.push(["  ↳ In Progress", onbProgressStats.inProgress]);
        }
        rows.push(["  ↳ Onboarding failures are tracked only when the portal says NOT completed successfully (Unknown stays tracked)",
                   `ignored as completed: ${onbCompleteIgnored.onboardingFailures.length} on 'Onboarding Failures' — every one named on 'Onboarding Ignored (Complete)'`]);
        rows.push(["  ↳ Merchant Testing worklist", "sheet: 'Step Matrix' — filter State = Merchant Testing"]);
        rows.push([]);
        return rows;
      })() : []),
      ...(stepSheetExcluded.clientBlocked ? [
        ["STEP SHEETS — removed as merchant-side blocked (not our work)", stepSheetExcluded.clientBlocked],
        ["  ↳ off 'Step Matrix'; still listed on 'Merchant-Side Ingestion' / 'Client Blocked (Re-OAuth)'",
          stepSheetExcluded.adIDs.slice(0, 8).join(" · ") + (stepSheetExcluded.adIDs.length > 8 ? ` …+${stepSheetExcluded.adIDs.length - 8}` : "")],
        [],
      ] as (string | number)[][] : []),
      ...(gapShapeStats ? [
        ["MISSING STEPS — what is missing BESIDES enrichment (every state: 'Step Matrix', column 'Missing excl. Enrichment')", ""],
        ...(gapShapeStats.fleetWide.length ? [
          ["⚠ Steps MISSING for (almost) EVERY merchant in this run — a stale expectation in EXPECTED_STEPS, NOT a per-merchant gap. Excluded from the counts below and named here:", ""],
          ...gapShapeStats.fleetWide.map(f => [
            `  ↳ ${f.step}`,
            `${f.missing} / ${f.scanned}  (${Math.round(f.pct * 100)}%)`,
          ] as (string | number)[]),
        ] as (string | number)[][] : [["No step is missing fleet-wide — every MISSING below is this merchant's own", ""]]),
        ["Merchants with a MISSING step that is NOT enrichment and NOT fleet-wide — BY STATE (grid: 'Step Matrix', column 'Missing excl. Enrichment')", ""],
        ...gapShapeStats.byState.flatMap(b => [
          [`  ${b.state} — ${b.withRealMissing} of ${b.scanned} merchant(s)`, b.withRealMissing],
          ...b.byStep.map(([step, n]) => [`    ↳ ${step}`, n] as (string | number)[]),
        ] as (string | number)[][]),
        ["Everything else is enrichment (Missing before Live is BY DESIGN) or fleet-wide",
          gapShapeStats.byState.reduce((n, b) => n + b.scanned - b.withRealMissing, 0)],
        [],
      ] as (string | number)[][] : []),
      ...(shippedWhyStats ? [
        ["SHIPPED → BA: why has it not upgraded? (sheet: 'Shipped - Why Not BA')", ""],
        ["Shipped merchants (in scope)",              shippedWhyStats.total],
        ["  ⚠ Readiness GREEN but the step table has gaps", shippedWhyStats.greenGaps],
        ["  ✔ Readiness green AND every expected step clean — NO blocker found", shippedWhyStats.greenClean],
        ["  ✖ Blocked — a readiness gate is not green", shippedWhyStats.notGreen],
        ["  ? Not covered by the index run (UNKNOWN, never counted ready)", shippedWhyStats.notIndexed],
        [],
      ] as (string | number)[][] : []),
      ["BA Upgrade Ready (Shipped + all readiness green)", baReady.length],
      ["  ↳ of which last test FAILED",                    baTestFailed],
      ["GREEN - TEST NOT RUN — 'Green - Test Not Run' sheet (all readiness green, no test verdict; every in-scope state)", greenNotRun.length],
      ...([1, 2, 3] as GreenNotRunTier[]).map(t => [`  ↳ ${GNR_QUEUE[t]}`, greenNotRun.filter(r => r.tier === t).length] as (string | number)[]),
      ["TEST FAILED — 'Test Failed' sheet (main scope: Shipped · Flighting · Merchant Testing · Processing)", testFailedInScope.length + testFailedBlocked.length],
      // 2026-10-30, ops — the P2 / P3 share of the sheet, named (a test that ran and failed only).
      ...["Merchant Testing", "Processing"].map(st => [`  ↳ ${st} — the test RAN and failed`,
        testFailedInScope.filter(r => norm(cellVal(r, statusKey)) === norm(st)).length] as (string | number)[]),
      ["  ↳ EXCLUDED — merchant-side blocked (re-OAuth / suspended host / CDN / REST route …)",
        testFailedMerchantBlockedN],
      ["  ↳ EXCLUDED — JS disabled: the harness cannot run, so the 'fail' is a test that never happened — listed on 'Test Failed - JS Disabled'",
        testFailedJsDisabledN],
      ["    ↳ portal reconciliation: the portal's Test Failed count also holds these AND every out-of-scope state (never queried — see 'Out of scope' above)",
        testFailedInScope.length + testFailedBlocked.length + testFailedMerchantBlockedN + testFailedJsDisabledN],
      ["  ↳ all readiness green",
        [...testFailedInScope, ...testFailedBlocked].filter(r => greenAdIds.has(cellVal(r, adIdKey))).length],
      ["  ── The two variations (sheets 'Test Failed V1/V2'; they sum to the row above's sheet) ──", ""],
      ["  V1 — all readiness green AND portal reports Fully Onboarded", tfV1Count],
      ["    ↳ of which qualify only because stale onboarding errors were IGNORED", tfV1ByIgnoring],
      ["  V2 — incomplete readiness or onboarding (retesting these re-fails)", tfV2Count],
      ["Test Failed — all readiness green (Shipped/Flighting — the retest list)", greenTestFailed.length],
      ["  ↳ excluded: Not Testable (JS disabled — OFF the sheet entirely; see 'Test Failed - JS Disabled')", notTestableRows.length],
      ["  ↳ excluded: onboarding enrichment not Completed", enrMismatchRows.length],
      [],
      ["STATE READINESS (all merchants — all in-scope states)", ""],
      ["In-scope — total (all platforms)",          stateRows.length],
    );
    for (const st of statesInOrder(stateRows)) {
      const rows = stateRows.filter(r => r.state === st);
      summaryRows.push(
        [],
        [`State: ${st}`, rows.length],
        // The state leads each line (2026-12-07): the same labels repeat per state, and a line
        // filtered or copied out of its block must still say which state it counts.
        ...SHIPPED_BUCKETS.map(b => [`  ${st} — ${b}`, rows.filter(r => r.bucket === b).length] as (string | number)[]),
      );
    }
  }
  const ws6 = XLSX.utils.aoa_to_sheet(summaryRows);
  ws6["!cols"] = [{ wch: 50 }, { wch: 10 }];
  XLSX.utils.book_append_sheet(wb, ws6, "Summary");

  // ── Visual Summary — at-a-glance dashboard, placed as the FIRST sheet ──────
  // 100% SheetJS text bars. NO ExcelJS round-trip, NO embedded image, NO
  // conditional formatting — those made Excel flag the file as corrupt / needing
  // repair. Keep this writer plain so the export always opens cleanly.
  const bar = (n: number, max: number, width = 20): string => {
    const v = max > 0 ? n / max : 0;
    const filled = Math.max(0, Math.min(width, Math.round(v * width)));
    return `${"█".repeat(filled)}${"░".repeat(width - filled)} ${Math.round(v * 100)}%`;
  };
  const totalRows = result.allRows.length;
  // Readiness/enrichment rates are "of actionable in-scope" — client-blocked excluded.
  const inN = actionableInScope || 1;
  const pctNum = (n: number, d: number) => (d > 0 ? Math.round((n / d) * 100) : 0);
  const ratio = (n: number, d: number) => `${n} / ${d}  (${pctNum(n, d)}%)`;

  // ── TODAY — the triage block, built by the SAME function `GET /mcp/today` serves ────
  // One row per merchant, worst blocker named, diffed against YESTERDAY'S LAST RUN. The
  // tab and this sheet must never disagree about what arrived today, so neither computes
  // it: `dailyTriage()` does, once.
  const triage = buildTriage(result, pi);
  // UNKNOWN is never a number. With no prior-day blocker snapshot, NEW and RESOLVED say so
  // in words — printing 0 there would read as "nothing arrived today", which is a claim the
  // data cannot support.
  const triCount = (n: number): string | number => triage.baselineKnown ? n : "UNKNOWN — no baseline";
  const topN = <T,>(a: T[], n = 10) => a.slice(0, n);

  const vs: (string | number)[][] = [
    ["MCP VALIDATION — VISUAL SUMMARY"],
    ["Generated", date],
    [],
    // Sheet #1 opens on this. The population belongs above TODAY: every bucket below is
    // scoped to it, and a state-sliced run's "0 new" means 0 in THAT state.
    ...popRows,
    // ── The three questions, before anything else on the sheet ──────────────────
    ["TODAY — what changed, and what to do", "Count", "Read"],
    [`NEW since ${triage.baselineKnown ? `${triage.baselineGapDays ? "the last run-day's" : "yesterday's"} last run (${triage.baselineDay})` : "— baseline unavailable"}`,
      triCount(triage.newToday.length), "listed below"],
    [`CARRIED OVER — same blocker as ${triage.baselineDay || "the baseline"}`, triage.carried.length, "oldest first, below"],
    [`RESOLVED since ${triage.baselineDay || "the baseline"}`, triCount(triage.resolved.length), "removed, never dropped"],
    ["Not indexed — nothing was read, so neither blocked nor clean", triage.notIndexed, "run the index over them"],
    // Counted here, named on their own sheet: a blocked adID appears on exactly three
    // sheets and this is not one of them. The subtraction is printed, never applied silently.
    ["Merchant-side blocked — counted, NOT listed here (out of our worklist)",
      `${triCount(triage.merchantBlocked.newToday)} new · ${triage.merchantBlocked.carried} carried · ${triCount(triage.merchantBlocked.resolved)} cleared`,
      "Merchant-Side Ingestion"],
    ...(triage.baselineNote ? [["  ⚠ " + triage.baselineNote, "", ""] as (string | number)[]] : []),
    [],
    ["DO NOW — the retrigger guardrail's own verdict", "Count", "Sheet"],
    ["✔ Steps it WILL fire (missing + never triggered)", triage.fireNow.length, "Missing Steps (Action)"],
    ...triage.held.map(h => [`✖ Held — ${h.code}`, h.count, "Held by Guardrail"] as (string | number)[]),
    [],
    [`NEW TODAY — worst blocker per merchant${triage.newToday.length > 10 ? ` (top 10 of ${triage.newToday.length})` : ""}`,
      "Pri · State", "What to do"],
    ...(triage.newToday.length
      ? topN(triage.newToday).map(r => [`  ${r.adID} — ${r.blocker}`, `${r.pri} · ${r.state}`, r.action] as (string | number)[])
      : [[triage.baselineKnown ? `  (none — nothing new since the last run of ${triage.baselineDay})`
                               : "  (UNKNOWN — no baseline to compare against)", "", ""] as (string | number)[]]),
    [],
    [`CARRIED OVER — oldest first${triage.carried.length > 10 ? ` (top 10 of ${triage.carried.length})` : ""}`,
      "Age · Pri", "What to do"],
    ...(triage.carried.length
      ? topN(triage.carried).map(r => [`  ${r.adID} — ${r.blocker}`, `${r.since} · ${r.pri}`, r.action] as (string | number)[])
      : [["  (none)", "", ""] as (string | number)[]]),
    [],
    ["KEY METRICS", "Value", ""],
    ["BA Upgrade Ready (of actionable in-scope)", ratio(baReady.length, actionableInScope), bar(baReady.length, inN)],
    ...(piStats
      ? [["Product Index OK (of queried)", ratio(piStats.passed, piStats.total), bar(piStats.passed, piStats.total || 1)] as (string | number)[]]
      : [["Product Index OK (of queried)", "not run", ""] as (string | number)[]]),
    ["In-Scope Rate (actionable, of input)", ratio(actionableInScope, totalRows), bar(actionableInScope, totalRows)],
    ["Enrichment Completed (of actionable in-scope)", ratio(enr.okCount, actionableInScope), bar(enr.okCount, inN)],
    [],
    ["SCOPE", "Count", ""],
    ["Total rows (input)", totalRows, ""],
    ["In scope — workable (blocked excluded, any state)", actionableInScope, bar(actionableInScope, totalRows)],
    ["Merchant-side blocked (excluded from scope)", merchantBlockedN, bar(merchantBlockedN, totalRows)],
    ["Out of scope (removed)", outOfScope.length, bar(outOfScope.length, totalRows)],
    ["Not eligible (removed)", notEligible.length, bar(notEligible.length, totalRows)],
    ["Not Safe (removed)", result.safetyExcluded.length, bar(result.safetyExcluded.length, totalRows)],
    [],
    ["READINESS (in-scope · live Readiness tab)", "Count", ""],
    ["EnrichmentStage2 — Failed", enr.failed.length, bar(enr.failed.length, inN)],
    ["EnrichmentStage2 — In Progress", enr.inProgress.length, bar(enr.inProgress.length, inN)],
    ["EnrichmentStage2 — Missing", enr.missing.length, bar(enr.missing.length, inN)],
    ["Merchant-side blocked (re-OAuth / storefront — excluded)", enr.merchantBlocked.length, bar(enr.merchantBlocked.length, inN)],
    ["BrandVoice — Missing", brandVoiceMissing.length, bar(brandVoiceMissing.length, inN)],
    ["ClientConfig — Missing", clientConfigMissing.length, bar(clientConfigMissing.length, inN)],
    [],
    ["ENRICHMENT BY STATE SET (Failed + Missing entitlement)", "Fail·InProg·Miss", ""],
    // Missing outside Shipped/Flighting is BY DESIGN (enrichment does not run until Live),
    // so the bar tracks what is actually actionable: Failed everywhere, Missing only where
    // enrichment was owed. Otherwise the Processing row would read as a huge backlog.
    ...STATE_GROUP_ORDER.map(g => [
      `${STATE_GROUP_LABELS[g]}${enrichmentExpectedMissing(g) ? " (Missing by design)" : ""}`,
      `${enrGroups[g].failed} · ${enrGroups[g].inProgress} · ${enrGroups[g].missing}`,
      bar(enrGroups[g].failed + (enrichmentExpectedMissing(g) ? 0 : enrGroups[g].missing), inN),
    ] as (string | number)[]),
    [],
    ["MISSING STEPS — 'Missing Steps (Action)' sheet", "Count", ""],
    ["Missing steps to trigger (never triggered, or tried and still missing)", msActionable.length,
      bar(msActionable.length, msRows.length || 1)],
    ["  ↳ never triggered", msRows.filter(m => m.action.startsWith("Yes — never")).length, ""],
    ["  ↳ already triggered, still missing", msRows.filter(m => m.action.startsWith("Yes — last")).length, ""],
    ["Within the step cooldown — do NOT re-trigger yet", msRows.filter(m => m.action.startsWith("No — triggered")).length, ""],
    ["Expected by design (enrichment waits for Live)", msExpected.length, ""],
    ["Not retriggerable (no valid step key)", msRows.filter(m => !m.stepKey && !m.expected).length, ""],
    [],
    // The GUARDRAIL's own arithmetic — what an automated run would actually fire, which is
    // a strict subset of the human work list above. Every row that is NOT fired is counted
    // under the reason it was refused, so the two numbers reconcile against msRows.length.
    ["RETRIGGER GUARDRAIL — what an automated run would fire", "Count", ""],
    [`  Scope: priorities ${msPriorities.map(p => "P" + p).join(", ")} · MISSING steps only · never-triggered only`, "", ""],
    ["  ✔ Will fire (missing + never triggered)", msRows.filter(m => m.autoEligible).length,
      bar(msRows.filter(m => m.autoEligible).length, msRows.length || 1)],
    ...(() => {
      const denied = msRows.filter(m => !m.autoEligible);
      const codes = [...new Set(denied.map(m => m.guard))].sort();
      return codes.map(c => [`  ✖ Held back — ${c.replace(/^No — /, "")}`, denied.filter(m => m.guard === c).length, ""] as (string | number)[]);
    })(),
    [],
    ["PRIORITY BANDS (state → work order)", "Rows on the sheet", ""],
    ...[...STATE_BANDS, UNKNOWN_BAND].map(b => [
      `  ${b.label}${b.byDefault ? "" : " — NOT in the default scope"}`,
      msRows.filter(m => statePriority(m.state).key === b.key).length,
      b.note,
    ] as (string | number)[]),
    [],
    // Reported whether or not it found anything: a zero here is the good outcome and has to
    // be visibly asserted, not merely absent.
    ["SAFETY CLEARED, NOT PROGRESSED — own sheet", clearedRows.length, ""],
    ["  ↳ FALSE_POSITIVE_CONFIRMED but still not Merchant Testing / Shipped", clearedRows.length,
      bar(clearedRows.length, result.allRows.length || 1)],
    ...(() => {
      const known = clearedRows.filter(c => c.ageDays !== null);
      const rows: (string | number)[][] = [];
      if (known.length) {
        rows.push(["    oldest clearance still unmoved", `${Math.max(...known.map(c => c.ageDays as number))} days`, ""]);
        rows.push(["    cleared over 7 days ago", known.filter(c => (c.ageDays as number) >= 7).length, ""]);
      }
      const unknownAge = clearedRows.length - known.length;
      // Never folded into a bucket: an entry with no timestamp is UNKNOWN age, not "new".
      if (unknownAge) rows.push(["    clearance carries NO timestamp (age UNKNOWN)", unknownAge, ""]);
      // Which state they are stuck in is the actionable half — Blocked on Safety means the
      // portal never got the memo; Processing means it did and something else stalled.
      for (const st of [...new Set(clearedRows.map(c => c.state))].sort()) {
        rows.push([`    stuck in "${st || "(blank)"}"`, clearedRows.filter(c => c.state === st).length, ""]);
      }
      return rows;
    })(),
    ["  ↳ clearance RAISED but no verdict yet (a different problem)", clearanceNoVerdict.length, ""],
    [],
    ["ENRICHMENT FAILED — 'Enrichment Issues' (filter EnrichmentStage2 = Failed), all states", enrFailedRows.length, ""],
    (() => { const e = enrichmentEscalation(enrFailedRows.map(r => r.adID)); return [e.line, "", e.list] as (string | number)[]; })(),
    ...STATE_GROUP_ORDER.map(g => [
      `  ${STATE_GROUP_LABELS[g]}`, enrFailedRows.filter(e => e.group === g).length, "",
    ] as (string | number)[]),
    [],
    ["PRODUCT INDEX (live scrape · debug browser)", piStats ? "Count" : "not run", ""],
  ];
  if (piStats) {
    const q = piStats.total || 1;
    vs.push(
      ["adIDs queried", piStats.total, ""],
      ["Failed", piStats.failed, bar(piStats.failed, q)],
      ["Unknown", piStats.unknown, bar(piStats.unknown, q)],
      ["Fetch Pending / Error", piStats.fetchErrors, bar(piStats.fetchErrors, q)],
      ["OK (index created)", piStats.passed, bar(piStats.passed, q)],
      ["Ingestion Blocked", piStats.notReached, bar(piStats.notReached, q)],
      ["  ↳ ProductIngestion failed", piStats.ingestionBlocked, bar(piStats.ingestionBlocked, q)],
      [],
      ["WEBHOOKS (Shopify only)", "Count", ""],
      ["Registered (Shopify)", piStats.webhookRegistered, bar(piStats.webhookRegistered, q)],
      ["Missing (Shopify)", piStats.webhookMissing, bar(piStats.webhookMissing, q)],
      ["Unknown (Shopify 401/502)", piStats.webhookUnknown, bar(piStats.webhookUnknown, q)],
      ["NOT CHECKED (skipped — UNKNOWN)", piStats.webhookNotChecked ?? 0, bar(piStats.webhookNotChecked ?? 0, q)],
      ["N/A (WooCommerce)", piStats.webhookNa, bar(piStats.webhookNa, q)],
    );
  }
  vs.push([], ["OUTCOME", "Count", ""], ["BA Upgrade Ready", baReady.length, ""]);
  if (pi) {
    const sa = bucketStats(stateRows);
    const sf = bucketStats(stateRows.filter(r => stateGroup(r.state) === "shipped_flighting"));
    const notRun = sa.notRunEnrFailed + sa.notRunEnrInProg + sa.notRunEnrMissing + sa.notRunEnrOk;
    vs.push(
      [],
      ["TEST FAILED — the two variations (ALL states, 'Test Failed V1/V2' sheets)", tfV1Count + tfV2Count, ""],
      ["  V1 — readiness green + portal says Fully Onboarded (retest these)", tfV1Count, bar(tfV1Count, (tfV1Count + tfV2Count) || 1)],
      ["    ↳ qualify only because stale onboarding errors were ignored", tfV1ByIgnoring, ""],
      ["  V2 — incomplete readiness or onboarding (a retest just re-fails)", tfV2Count, bar(tfV2Count, (tfV1Count + tfV2Count) || 1)],
      [],
      ["STATE READINESS — Shipped/Flighting (live)", sf.total, ""],
      ["Test Failed (Shipped/Flighting)", sf.testFailed, bar(sf.testFailed, sf.total)],
      ["  ↳ all readiness green (retest list — 'Test Failed' sheet, filter Green=Yes + Testable=Yes)", greenTestFailed.length, bar(greenTestFailed.length, sf.testFailed || 1)],
      ["  ↳ not testable (JS disabled — REMOVED from 'Test Failed'; listed on 'Test Failed - JS Disabled')", notTestableRows.length, bar(notTestableRows.length, sf.testFailed || 1)],
      ["  ↳ onboarding enrichment not Completed (Readiness says Completed — same sheet, Testable column)", enrMismatchRows.length, bar(enrMismatchRows.length, sf.testFailed || 1)],
      ["Test Passed (Shipped/Flighting)", sf.testPassed, bar(sf.testPassed, sf.total)],
      // 2026-10-30, ops — Merchant Testing and Processing get their own Test Failed. A test
      // that never RAN (no verdict, or a JS-disabled store) is never counted as failed.
      ...["Merchant Testing", "Processing"].flatMap(st => {
        const o = testOutcome(stateRows.filter(r => norm(r.state) === norm(st)));
        const t = o.total || 1;
        return [
          [],
          [`TEST — ${st}`, o.total, ""],
          [`Test Failed (${st}) — the test RAN and failed ('Test Failed' sheet)`, o.failed, bar(o.failed, t)],
          [`  ↳ JS disabled (${st}) — the test never ran, NOT a failure ('Test Failed - JS Disabled')`, o.failedJsDisabled, bar(o.failedJsDisabled, t)],
          [`Test Passed (${st})`, o.passed, bar(o.passed, t)],
          [`Test Not Run (${st}) — never counted as failed`, o.notRun, bar(o.notRun, t)],
          [`  ↳ verdict UNKNOWN (${st}) — Discussion unread / unreadable, not a pass and not a fail`, o.unknown, bar(o.unknown, t)],
        ] as (string | number)[][];
      }),
      [],
      ["STATE READINESS (all merchants)", sa.total, ""],
      ["Test Passed", sa.testPassed, bar(sa.testPassed, sa.total)],
      ["Test Failed", sa.testFailed, bar(sa.testFailed, sa.total)],
      ["Not Run", notRun, bar(notRun, sa.total)],
      ["  ↳ Enrichment Failed", sa.notRunEnrFailed, bar(sa.notRunEnrFailed, sa.total)],
      ["  ↳ Enrichment In Progress", sa.notRunEnrInProg, bar(sa.notRunEnrInProg, sa.total)],
      ["  ↳ Enrichment Missing", sa.notRunEnrMissing, bar(sa.notRunEnrMissing, sa.total)],
      ["  ↳ Enrichment Completed", sa.notRunEnrOk, bar(sa.notRunEnrOk, sa.total)],
    );
  }
  const wsVs = XLSX.utils.aoa_to_sheet(vs);
  wsVs["!cols"] = [{ wch: 44 }, { wch: 10 }, { wch: 30 }];
  XLSX.utils.book_append_sheet(wb, wsVs, "Visual Summary");
  wb.SheetNames = ["Visual Summary", ...wb.SheetNames.filter(n => n !== "Visual Summary")];

  // ── Focus, then say so ─────────────────────────────────────────────────────
  // Hide the diagnostic columns (nothing is deleted — see FOCUS), then print what each
  // sheet ANSWERS and how many columns it is showing, on the first sheet. A reader should
  // learn that a sheet is trimmed from the guide, never by noticing a column is gone.
  // Related sheets folded into one (MERGED_SHEETS) — before focus, so the merged sheet is
  // focused on the union of its parts' columns.
  const merges = mergeWorkbookSheets(wb, adIdKey && adIdKey !== "adID" ? { [adIdKey]: "adID" } : {});
  const focus = focusWorkbook(wb, merges);
  XLSX.utils.sheet_add_aoa(wsVs, [
    [],
    ["WHERE TO LOOK", "Rows", "Columns shown"],
    ["Each sheet is trimmed to the columns that answer its question.", "", ""],
    ["NOTHING is deleted — the rest are HIDDEN: select all columns → right-click → Unhide.", "", ""],
    ["Related sheets are COMBINED: filter the 'Kind' column (the old sheet's name) to get one back. Every Kind is listed below with its rows, 0 included.", "", ""],
    [],
    ...focus
      .filter(f => f.sheet !== "Visual Summary")
      .flatMap(f => {
        const m = merges.find(x => x.sheet === f.sheet);
        const line = [
          m ? `${f.sheet} — combined: ${m.kinds.map(k => k.kind).join(" · ")}` : `${f.sheet}${f.asks ? ` — ${f.asks}` : ""}`,
          Math.max(0, XLSX.utils.decode_range(wb.Sheets[f.sheet]["!ref"] ?? "A1").e.r),
          f.shown === f.total ? `all ${f.total}` : `${f.shown} of ${f.total} (${f.total - f.shown} hidden)`,
        ] as (string | number)[];
        return [line, ...(m?.kinds ?? []).flatMap(k => [
          [`    ↳ Kind = ${k.kind}${FOCUS[k.kind]?.asks ? ` — ${FOCUS[k.kind].asks}` : ""}`, k.rows,
            k.rows ? "" : "its columns hidden — no rows"] as (string | number)[],
          ...(k.note ? [[`        ⚠ ${k.note}`, "", ""] as (string | number)[]] : [])]),
          ...(m?.folded ? [[`    ↳ ${m.folded} merchant(s) are on more than one Kind — ONE row each, Kind lists both (filter 'contains')`, m.folded, ""] as (string | number)[]] : [])];
      }),
  ], { origin: -1 });

  return writeXlsx(wb);
}

// ── Module factory ────────────────────────────────────────────────────────────

export function createMcpModule(rawBroadcast: BroadcastFn) {
  const broadcast: BroadcastFn = (ns, payload) => {
    if (ns === "mcp") { lastEventAt = Date.now(); lastEventType = String((payload as { type?: unknown }).type ?? ""); }
    rawBroadcast(ns, payload);
  };

  function log(text: string, cls: "ok" | "err" | "info" | "warn" = "info"): void {
    broadcast("mcp", { type: "log", text, cls });
  }

  /** The snapshot folder of the LOADED population ("" = MCP root) — see withSnapshotNs. */
  const snapNs = (): string => lastParsed?.snapshotNs ?? "";
  /** Stamped on every day-over-day answer so the tab can say WHOSE yesterday it compared to. */
  const snapScope = () => ({
    snapshotNs: snapNs(),
    comparedPopulation: snapNs() ? (lastParsed?.datasetLabel || snapNs()) : "MCP daily roster",
  });

  /** Phase-1 (scope) stats payload — shared by /mcp/upload and /mcp/live. */
  const parsedStats = (result: ParsedResult) => {
    const e2ByGroup = enrichmentByGroup(
      { failed: result.enrichmentFailed, inProgress: result.enrichmentInProgress, missing: result.enrichmentMissing },
      result.statusKey);
    return {
    total:               result.allRows.length,
    outOfScope:          result.outOfScope.length,
    notEligible:         result.notEligible.length,
    safetyExcluded:      result.safetyExcluded.length,
    inScope:             result.inScope.length,
    e2Failed:            result.enrichmentFailed.length,
    e2InProgress:        result.enrichmentInProgress.length,
    e2Missing:           result.enrichmentMissing.length,
    e2ByGroup,
    // "Enrichment issues" = actionable only for LIVE (Shipped/Flighting) merchants —
    // enrichment does not run pre-ship (rollout 0%), so missing/failed in other states
    // is expected, not a problem. Whole-population failed/missing stay in e2Failed/e2Missing.
    enrichmentIssues:    e2ByGroup.shipped_flighting.failed + e2ByGroup.shipped_flighting.missing,
    brandVoiceMissing:   result.brandVoiceMissing.length,
    clientConfigMissing: result.clientConfigMissing.length,
    inScopeAdIds:        result.inScopeAdIds.length,
    // What the opt-in out-of-scope sweep would add — shown on the tick box so the cost is
    // known BEFORE the run, not discovered halfway through it.
    outOfScopeAdIds:     result.outOfScopeAdIds.length,
    reupload:            result.reupload,
    noSafetyColumn:      !result.safetyKey,
    };
  };

  /**
   * Start the live Product Index enrichment over the current in-scope adIDs.
   * Returns a sync status for the HTTP response; the run streams over SSE.
   * Shared by /mcp/index-run and /mcp/live (which chains into it).
   */
  /**
   * `carry` (part runs): fetch ONLY `only`, then run every downstream computation over
   * `prior` + the new rows — so stats, sheets and the export describe all loaded parts.
   * `onSettled` fires once the merged rows are in `piResults`, before anything is broadcast.
   */
  function launchIndexRun(snapshotRoster = false, persistCaseLog = true, probeOutOfScope = false, probeStorefront = false, tuning?: FetchTuning,
                          carry?: { prior: PiRow[]; only: Set<string>; onSettled: (results: PiRow[], why: string) => void },
                          /** Lighter split run: write ONLY these states' MCP merchants into the daily roster + case log. */
                          merge?: { states: string[]; mcpList: Roster }): { status: number; body: Record<string, unknown> } {
    if (piRunning)   return { status: 409, body: { error: "Index run already in progress" } };
    if (!lastParsed) return { status: 400, body: { error: "Upload or load a dataset first" } };
    const inScopeIdSet = new Set(lastParsed.inScopeAdIds);
    // `blockedOnMerchantAdIds` is always empty since 2026-09-11 — out of the main scope means
    // no row anywhere, so nothing extra is queried. The split below stays as a no-op guard.
    const blockedIds = lastParsed.blockedOnMerchantAdIds.filter(a => !inScopeIdSet.has(a));
    // OPT-IN out-of-scope probe (MCP rows only) — feeds the "Merchant-Side Ingestion" sheet
    // and NOTHING else. Off by default: it roughly doubles the run, and a merchant nobody is
    // working is not worth that on every pull. The results are split back out below so every
    // existing computation sees exactly the in-scope set it saw before this existed.
    const oosIds = probeOutOfScope
      ? lastParsed.outOfScopeAdIds.filter(a => !inScopeIdSet.has(a) && !blockedIds.includes(a))
      : [];
    const adIds = [...lastParsed.inScopeAdIds, ...blockedIds, ...oosIds].filter(a => !carry || carry.only.has(a));
    if (adIds.length === 0) return { status: 400, body: { error: carry ? "No in-scope adIDs in this part" : "No in-scope adIDs to check" } };

    piRunning    = true;
    piCancelFlag = false;
    if (!liveRunning) runStartedAt = Date.now();   // a live load chained into this keeps its own start

    // ALL in-scope adIDs (all states, all platforms) get a discussion fetch for the
    // test outcome — State Readiness now covers every merchant, not just Shopify.
    // Blocked-on-Merchant adIDs are added for the Test Failed sheet.
    const testAdIds = new Set(
      lastParsed.inScope
        .map(r => cellVal(r, lastParsed!.adIdKey))
        .filter(Boolean),
    );
    for (const b of blockedIds) testAdIds.add(b);

    enrichProductIndex({
      adIds,
      broadcast,
      ns: "mcp",
      isCancelled: () => piCancelFlag,
      testStatusFor: testAdIds,
      tuning,
    })
      // `async` since 2026-09-24: the opt-in storefront probe awaits a browser sweep here.
      // The chained `.catch`/`.finally` below still apply — and `piRunning` now correctly
      // stays true until the probe finishes, rather than clearing while it is still going.
      .then(async ({ results: fetched, fatal }) => {
        // Part run: the merchants of the parts already loaded ride along unchanged.
        const allResults = carry ? [...carry.prior.filter(r => !carry.only.has(r.adID)), ...fetched] : fetched;
        // Split the Blocked-on-Merchant rows back out BEFORE anything reads them. Every
        // downstream computation (summarize, enrichment buckets, State Readiness, roster,
        // case log) must see exactly the in-scope set it saw before this feature existed.
        const blockedSet = new Set(blockedIds);
        const oosSet     = new Set(oosIds);
        const carvedOut  = (r: PiRow) => blockedSet.has(r.adID) || oosSet.has(r.adID);
        const results = blockedSet.size === 0 && oosSet.size === 0 ? allResults : allResults.filter(r => !carvedOut(r));
        piBlockedResults    = blockedSet.size === 0 ? [] : allResults.filter(r => blockedSet.has(r.adID));
        piOutOfScopeResults = oosSet.size     === 0 ? [] : allResults.filter(r => oosSet.has(r.adID));
        piResults = results;
        carry?.onSettled(results, fatal ? `failed: ${fatal}`
          : piCancelFlag ? `cancelled after ${fetched.length} of ${adIds.length}` : "");
        if (fatal) return;   // error already broadcast

        // Merchant Status (adID → Shipped/Flighting/…) from the current extract — used
        // to scope "problem"/case-opening to LIVE merchants (enrichment only runs post-
        // ship). Shared by the case-log gate and the index-roster snapshot below.
        const stateByAd = new Map<string, string>();
        if (lastParsed) {
          for (const row of [...lastParsed.allRows, ...(lastParsed.platformExcluded ?? [])]) {
            const ad = cellVal(row, lastParsed.adIdKey);
            if (ad) stateByAd.set(ad, cellVal(row, lastParsed.statusKey));
          }
        }

        // ── Storefront probe — CONFIRM a "their shop is gone" blocker with a browser ──
        //
        // Opt-in (`?probeStorefront=1`). Only merchants whose blocker is a claim about the
        // STOREFRONT'S EXISTENCE are probed — `storefrontSuspectKind()` names the set and
        // its reasons. The portal's wording earns a merchant a look; only the browser may
        // condemn the site (§7B), and a challenge / browser 5xx / empty render comes back
        // REVIEW, never INACCESSIBLE.
        //
        // `storefrontProbes` stays NULL when the probe did not run. That is UNKNOWN, and
        // the sheet says so in its header — an empty result must never read as "every
        // storefront we suspected turned out to be fine".
        if (probeStorefront && !piCancelFlag) {
          try {
            const suspects = results
              .map(r => ({ r, kind: storefrontSuspectKind(r) }))
              .filter(x => x.kind !== "");
            if (suspects.length === 0) {
              storefrontProbes = new Map();
              log("Storefront probe: no merchant carries a storefront-existence blocker — nothing to confirm.", "ok");
            } else {
              log(`Storefront probe: ${suspects.length} merchant(s) whose blocker claims the shop is down — confirming with a browser…`, "info");
              storefrontProbes = await probeStorefronts(
                suspects.map(x => ({
                  adID: x.r.adID,
                  // A bare adID is the host for Shopify and a dot-slugged domain otherwise;
                  // `resolveTarget`/`candidateHosts` de-slug it, so never pre-judge here.
                  url: /^https?:\/\//i.test(x.r.adID) ? x.r.adID : `https://${x.r.adID}`,
                })),
                { isCancelled: () => piCancelFlag, log },
              );
              const n = (v: string) => [...storefrontProbes!.values()].filter(p => p.verdict === v).length;
              log(`Storefront probe: ${n("INACCESSIBLE")} confirmed down · ${n("ACCESSIBLE")} actually UP (do NOT move) · ${n("REVIEW")} needs a human`,
                  n("INACCESSIBLE") > 0 ? "warn" : "ok");
            }
          } catch (e) {
            // A failed probe is UNKNOWN. Leave the map null so the sheet says "not probed"
            // rather than silently reporting nobody as down.
            storefrontProbes = null;
            log(`Storefront probe failed: ${String(e).split("\n")[0]} — storefronts remain UNCONFIRMED`, "warn");
          }
        }

        // ── Case-log collection — append merchant case lifecycle changes ─────────
        // Only for the MCP daily dataset — a non-MCP validation run (e.g. Processing
        // non-MCP) must NOT pollute the MCP case-log.
        // Split run: MCP merchants only, state from the COMPLETE MCP list (absent ⇒ "" ⇒ left
        // MCP), and only this run's population may be closed (`inRun`).
        const mergeCov = merge ? new Set(merge.states.map(s => s.toLowerCase())) : null;
        const expByAd  = new Map<string, string>();
        if (merge && lastParsed?.expKey) {
          for (const row of lastParsed.allRows) {
            const ad = cellVal(row, lastParsed.adIdKey);
            if (ad) expByAd.set(ad, cellVal(row, lastParsed.expKey));
          }
        }
        const isMcpAd  = (ad: string) => !merge || ad in merge.mcpList
          || (expByAd.get(ad) ?? "").toUpperCase() === "MCP";
        if (persistCaseLog) {
          try {
            const cs = merge
              ? snapshotCaseLog(results.filter(r => isMcpAd(r.adID)), new Date(),
                  ad => merge.mcpList[ad] ?? stateByAd.get(ad) ?? "",
                  ad => !(ad in merge.mcpList) || mergeCov!.has((merge.mcpList[ad] ?? "").toLowerCase()))
              : snapshotCaseLog(results, new Date(), ad => stateByAd.get(ad) ?? "");
            log(cs.changed
              ? `Case log — +${cs.newCases} new · ${cs.resolved} resolved · ${cs.graduated} upgraded to BA · ${cs.deferred} deferred (not live) · ${cs.clientBlocked} client-blocked (re-OAuth) · ${cs.changed} row(s) appended (${cs.scanned} merchants scanned)`
              : `Case log — no status changes since last snapshot (${cs.scanned} merchants scanned)`, "info");
          } catch (e) {
            log(`Case log snapshot failed: ${String(e).split("\n")[0]}`, "warn");
          }
        }

        // ── Index roster snapshot — full extract + ingestion-blocked overlay ─────
        // Deferred to here (post-index-run) so the roster can mark empty-e2 stores
        // that are stuck on a failed ProductIngestion. Only the live pull snapshots
        // (snapshotRoster) — a manual index-run over a stale upload must not.
        // A split run of an own-baseline population writes its snapshot only once EVERY part
        // is loaded and done: a partial roster would read tomorrow as a mass drop-off.
        const partsPending = carry && partRun ? (() => { const ps = partStatus(); return ps.notLoaded.length + ps.incomplete.length + ps.running.length; })() : 0;
        if (snapshotRoster && lastParsed && partsPending > 0) {
          log(`Index roster snapshot DEFERRED — ${partsPending} part(s) of this split run not loaded/done yet; `
            + `the day-over-day baseline is written once every part is in.`, "warn");
        }
        if (snapshotRoster && lastParsed && partsPending === 0) {
          try {
            const roster: Roster = {};
            const states: Roster = {};   // adID → merchant Status — scopes "problem" to Shipped/Flighting
            for (const row of lastParsed.allRows) {
              const ad = cellVal(row, lastParsed.adIdKey);
              if (ad) {
                roster[ad] = cellVal(row, lastParsed.e2Key);
                states[ad] = stateByAd.get(ad) ?? cellVal(row, lastParsed.statusKey);
              }
            }
            // WordPress / Wix (excluded): still in the pull, so never an "Upgraded to BA"; skipped
            // by the problem diff on both sides — its enrichment was never read.
            for (const row of lastParsed.platformExcluded ?? []) {
              const ad = cellVal(row, lastParsed.adIdKey);
              if (ad) { roster[ad] = PLATFORM_EXCLUDED_STATUS; states[ad] = cellVal(row, lastParsed.statusKey); }
            }
            let blocked = 0, clientBlocked = 0;
            for (const r of results) {
              // Client-blocked (WooCommerce credentials not found → re-OAuth) takes
              // priority: stamp a distinct non-problem status so it drops out of the
              // actionable Missing/Failed set instead of counting as IngestionBlocked.
              if (isClientBlocked(r)) {
                roster[r.adID] = CLIENT_BLOCKED_STATUS; clientBlocked++;
              } else if (r.verdict === "not_reached" && (r.failedSteps ?? []).some(s => /ingest/i.test(s.stepName))) {
                roster[r.adID] = INGESTION_BLOCKED_STATUS; blocked++;
              }
            }
            // The blocker signature per merchant — TOMORROW's baseline for "what is new
            // today". Written from the SAME `worstBlocker` the triage reads, so the
            // comparison is like-for-like; a second derivation here would make every
            // merchant look changed the first time the two disagreed. Only merchants we
            // actually READ get a signature — a fleet-wide-missing step is excluded for
            // the same reason it is excluded from the sheets.
            const issues: Roster = {};
            const snapFleetWide = new Set(
              fleetWideMissingSteps(results.map(r => stepGaps(r, platformOf(r.adID), agentKindOf(r.adID))))
                .map(f => f.step));
            for (const r of results) {
              const w = worstBlocker(r, platformOf(r.adID), agentKindOf(r.adID), snapFleetWide);
              if (w) issues[r.adID] = w.signature;
            }
            if (merge) {
              // Only this run's MCP merchants are readings; snapshotMergedRoster carries the rest.
              const mRows: Roster = {}, mIssues: Roster = {};
              for (const ad in roster) if (isMcpAd(ad)) { mRows[ad] = roster[ad]; if (issues[ad]) mIssues[ad] = issues[ad]; }
              const { result: ms, why } = snapshotMergedRoster({ rows: mRows, issues: mIssues, coverage: merge.states, mcpList: merge.mcpList });
              if (!ms) log(`Index roster snapshot SKIPPED — ${why}. Daily Change / TODAY are NOT updated by this run.`, "warn");
              else log(`Index roster snapshot (merged) — ${Object.keys(mRows).length} MCP merchant(s) read for ${merge.states.join(" + ")} · `
                + `${ms.carried} carried from ${ms.carriedFrom.slice(0, 16)} · ${ms.count} on MCP (${ms.sodWritten ? "SOD set" : "EOD updated"}) · `
                + `read today: ${ms.readStates ? ms.readStates.join(", ") : "every state"}`, "info");
            } else {
            // The REAL unsafe list rides along so tomorrow can say what is NEW / GONE.
            const unsafe = realUnsafeRows(lastParsed).real.map(x => x.adID);
            const ns = lastParsed.snapshotNs;
            const snap = withSnapshotNs(ns, () => snapshotIndexRoster(roster, states, new Date(), issues, { unsafe }));
            log(`Index roster snapshot${ns ? ` [${lastParsed.datasetLabel} — its OWN baseline]` : ""} — ${snap.count} AdIDs (${snap.sodWritten ? "SOD set" : "EOD updated"}) · ${blocked} ingestion-blocked · ${clientBlocked} client-blocked (re-OAuth) tracked · ${Object.keys(issues).length} blocker signatures · ${unsafe.length} real unsafe kept for tomorrow's "new today"`, "info");
            }
          } catch (e) {
            log(`Index roster snapshot failed: ${String(e).split("\n")[0]}`, "warn");
          }
        }

        // Enrichment counts — live Readiness tab, with queued/started split out as
        // In Progress (not counted as a Missing issue).
        const enr = enrichmentIssueRows(lastParsed!, results);
        const e2Failed     = enr.failed.length;
        const e2InProgress = enr.inProgress.length;
        const e2Missing    = enr.missing.length;
        const e2ByGroup    = enrichmentByGroup(enr, lastParsed!.statusKey);

        const stats = summarize(results);
        const baReadyRows  = computeBaUpgradeReady(lastParsed!, results);
        const baReadyCount = baReadyRows.length;
        // BA Upgrade Ready brands whose LAST test failed — upgrade-ready yet still red.
        const baByAd = new Map(results.map(r => [r.adID, r]));
        const baTestFailed = baReadyRows.filter(row => baByAd.get(cellVal(row, lastParsed!.adIdKey))?.testStatus === "fail").length;
        const baReady      = baReadySplit(baReadyRows, baByAd, lastParsed!.adIdKey);
        // Shipped/Flighting green on every readiness signal but last test FAILED — split
        // into the actionable retest list vs. the not-testable (JS disabled) and
        // onboarding-enrichment-disagreement carve-outs.
        const gtSplit = computeGreenTestFailedSplit(lastParsed!, results);
        const greenTestFailed = gtSplit.retest.length;
        const notTestable = gtSplit.notTestable.length;
        const enrMismatch = gtSplit.enrMismatch.length;
        // Onboarding errors split by state group. Merchant Testing has always been in
        // scope; until 2026-08-25 it had no headline number because every count was
        // Shipped/Flighting-scoped. ONBOARDING only — the enrichment by-design carve-out
        // for non-live merchants is unchanged, and `enrichmentIssues` does not move.
        const onbByGroup = onboardingErrorsByGroup(lastParsed!, results);
        // Test Failed in the two variations (ALL states) — V1 is the list worth retesting
        // now, V2 is everything still mid-flight. Same helper the export sheets use.
        const tfVariations = computeTestFailedVariations(lastParsed!, results, piBlockedResults);
        const tfJsOff      = testFailedJsDisabled(lastParsed!, results, piBlockedResults, stateByAd);
        // Missing steps to take care of (with the retrigger history attached) and enrichment
        // failures in every state — the Processing / Merchant Testing work.
        const msRun        = missingStepRows(lastParsed!, results, retriggerHistory(), guardConfig().stepCooldownHours, msPrioritiesOf(lastParsed!));
        const enrFailedRun = enrichmentFailedRows(lastParsed!, results);
        // Safety blocks ruled a false positive whose merchant never moved on.
        const clearedRun   = safetyClearedNotProgressed(lastParsed!, results, piBlockedResults);
        const clearanceOpen = safetyClearanceRequestedNoVerdict(results);
        const msNever      = msRun.filter(m => m.action.startsWith("Yes — never")).length;
        const msRetry      = msRun.filter(m => m.action.startsWith("Yes — last")).length;
        const msCooling    = msRun.filter(m => m.action.startsWith("No — triggered")).length;
        const msByDesign   = msRun.filter(m => m.expected).length;
        const stateReadiness = stateReadinessStats(computeStateReadiness(lastParsed!, results));
        // Last-test failures (all merchants) — detail for the hub (status + when + session).
        const testFailures = results
          .filter(r => r.testStatus === "fail")
          .map(r => ({ adID: r.adID, finishedAt: r.testFinishedAt ?? "", session: r.testSession ?? "", durationSec: r.testDurationSec ?? null }));
        // enrichmentIssues = LIVE (Shipped/Flighting) failed+missing only (see parsedStats).
        const out = { ...stats, e2Failed, e2InProgress, e2Missing, e2ClientBlocked: enr.merchantBlocked.length, e2ByGroup, e2Completed: enr.okCount, enrichmentIssues: e2ByGroup.shipped_flighting.failed + e2ByGroup.shipped_flighting.missing, baUpgradeReady: baReadyCount, baTestFailed, baReady, greenTestFailed, notTestable, enrMismatch, onbByGroup,
          tfV1: tfVariations.v1.length, tfV2: tfVariations.v2.length, tfV1ByIgnoring: tfVariations.v1ByIgnoring.length,
          tfJsDisabled: tfJsOff.length, tfJsDisabledRows: tfJsOff,
          fullyOnboarded: results.filter(r => isFullyOnboarded(r)).length,
          onboardingUnknown: results.filter(r => r.onboardingFully === undefined).length,
          // Missing-step work list + retrigger history (see the "Missing Steps (Action)" sheet).
          msActionable: msNever + msRetry, msNever, msRetry, msCooling, msByDesign,
          msMerchants: new Set(msRun.filter(m => m.action.startsWith("Yes")).map(m => m.adID)).size,
          // Enrichment FAILED is tracked in every state — Missing outside Shipped/Flighting
          // is by design, a failure never is.
          enrFailedTotal:  enrFailedRun.length,
          enrFailedNonLive: enrFailedRun.filter(e => e.group !== "shipped_flighting").length,
          enrFailedByGroup: Object.fromEntries(STATE_GROUP_ORDER.map(g => [g, enrFailedRun.filter(e => e.group === g).length])),
          // Safety cleared (FALSE_POSITIVE_CONFIRMED) but never reached Merchant Testing /
          // Shipped — see the "Safety Cleared Not Progressed" sheet.
          safetyCleared:        clearedRun.length,
          safetyClearedAged:    clearedRun.filter(c => (c.ageDays ?? -1) >= 7).length,
          safetyClearedUnknownAge: clearedRun.filter(c => c.ageDays === null).length,
          safetyClearedByState: Object.fromEntries([...new Set(clearedRun.map(c => c.state))]
            .map(st => [st || "(blank)", clearedRun.filter(c => c.state === st).length])),
          safetyClearanceOpen:  clearanceOpen.length,
          stateReadiness };

        const liveReadiness = results.map(r => r.readinessEnrichmentStatus ?? "").filter(Boolean);
        log(`EnrichmentStage2 (live Readiness tab) — ${e2Failed} Failed · ${e2InProgress} In Progress · ${e2Missing} Missing · ${enr.okCount} Completed` +
            (liveReadiness.length ? ` (sample: ${[...new Set(liveReadiness)].slice(0, 6).join(", ")})` : ""), e2Failed + e2Missing > 0 ? "warn" : "ok");
        for (const gk of STATE_GROUP_ORDER) {
          const gc = e2ByGroup[gk];
          // Missing outside Shipped/Flighting is expected — say so on the line instead of
          // letting a Processing backlog read as a problem to work.
          const byDesign = enrichmentExpectedMissing(gk);
          log(`  ↳ ${STATE_GROUP_LABELS[gk]} — ${gc.failed} Failed · ${gc.inProgress} In Progress · ${gc.missing} Missing` +
              (byDesign ? " (Missing is BY DESIGN — enrichment does not run until Live)" : ""),
              gc.failed > 0 || (!byDesign && gc.missing > 0) ? "warn" : "info");
        }
        // ── Safety cleared, but the merchant never moved ──────────────────────
        {
          const read = results.filter(r => r.discussionRead === true).length;
          if (clearedRun.length === 0) {
            // A zero is asserted with its scope attached. "0" on its own could equally mean
            // the scan found nobody or that it never looked.
            log(`Safety cleared (FALSE_POSITIVE_CONFIRMED) but not progressed — none found`
              + ` (scanned the main-scope rows; Discussion read for ${read}/${results.length}).`, "ok");
          } else {
            const aged = clearedRun.filter(c => (c.ageDays ?? -1) >= 7).length;
            log(`Safety cleared but NOT progressed — ${clearedRun.length} merchant(s) were ruled FALSE_POSITIVE_CONFIRMED`
              + ` and are still not in Merchant Testing or Shipped`
              + (aged ? ` (${aged} cleared over 7 days ago)` : "")
              + `  → "Safety Cleared Not Progressed" sheet`, "warn");
            for (const st of [...new Set(clearedRun.map(c => c.state))].sort()) {
              log(`  ↳ stuck in "${st || "(blank)"}" — ${clearedRun.filter(c => c.state === st).length}`, "info");
            }
            const oldest = clearedRun.find(c => c.ageDays !== null);
            if (oldest) log(`  ↳ longest waiting: ${oldest.adID} — cleared ${oldest.ageDays}d ago, still "${oldest.state}"`, "warn");
            const noTs = clearedRun.filter(c => c.ageDays === null).length;
            if (noTs) log(`  ↳ ${noTs} clearance entr(ies) carry no timestamp — age UNKNOWN, not counted as recent`, "info");
          }
          if (clearanceOpen.length > 0) {
            log(`  ↳ ${clearanceOpen.length} merchant(s) have a clearance RAISED with no verdict yet — waiting on the safety side, not on us. Tracked separately.`, "info");
          }
        }

        // ── Enrichment triggers the pipeline threw away ───────────────────────
        {
          const withNoOp = results.filter(r => (r.enrichSkips ?? []).some(s => isNoOpSkipReason(s.reason)));
          const disc     = results.map(r => discardedTriggers(r)).filter(d => d.length > 0);
          const discN    = disc.reduce((n, d) => n + d.length, 0);
          if (discN > 0) {
            const byReason = [...disc.flat().reduce((m, d) => m.set(d.reason, (m.get(d.reason) ?? 0) + 1), new Map<string, number>())]
              .sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(" · ");
            log(`Enrichment triggers DISCARDED by the pipeline: ${discN} across ${disc.length} merchant(s) — ${byReason}.`
              + ` Retriggering these does nothing → "Enrichment Skipped (Discussion)" sheet`, "warn");
          }
          if (withNoOp.length > 0) {
            log(`  ↳ ${withNoOp.length} merchant(s) carry an enrichment-skipped reason other than not_live`
              + ` (already_triggered / enrichment_already_in_summary) — the pipeline already holds it`, "info");
          }
        }

        // ── Missing steps: what to take care of, and what NOT to fire again ──
        {
          const hist = retriggerHistory();
          log(`Missing steps — ${msNever + msRetry} to trigger across ${new Set(msRun.filter(m => m.action.startsWith("Yes")).map(m => m.adID)).size} merchant(s)` +
              ` (${msNever} never triggered · ${msRetry} tried before and still missing)` +
              `  → "Missing Steps (Action)" sheet`, msNever + msRetry > 0 ? "warn" : "ok");
          if (msCooling > 0) {
            log(`  ↳ ${msCooling} step(s) already retriggered within the last ${guardConfig().stepCooldownHours}h — do NOT fire them again yet (they have not had time to run)`, "info");
          }
          if (msByDesign > 0) {
            log(`  ↳ ${msByDesign} missing enrichment step(s) on non-live merchants — BY DESIGN, enrichment does not run until Live. Not counted as work.`, "info");
          }
          // Two sources, and they are reported separately: our ledger only knows what this
          // hub wrote, the Discussion also sees hand triggers.
          const manualRows  = msRun.filter(m => m.manualNote);
          const manualMerch = new Set(results.filter(r => (r.manualTriggers ?? []).length).map(r => r.adID));
          const noDisc      = msRun.filter(m => !m.expected && m.stepKey && results.find(r => r.adID === m.adID)?.manualTriggers === undefined).length;
          log(`  ↳ retrigger history — hub ledger: ${hist.size} submission(s) since ${hist.since ? hist.since.slice(0, 10) : "—"}` +
              ` · Discussion "triggered manually": ${manualRows.length} step(s) across ${manualMerch.size} merchant(s)`, "info");
          if (noDisc > 0) {
            log(`  ↳ ⚠ ${noDisc} missing step(s) whose merchant Discussion could not be read — a manual trigger there would NOT show. Blank history means no record, not proof it was never fired.`, "warn");
          }
        }
        // ── Enrichment FAILED — tracked in every state ──
        {
          const nonLive = enrFailedRun.filter(e => e.group !== "shipped_flighting");
          const perGroup = STATE_GROUP_ORDER
            .map(g => ({ g, n: enrFailedRun.filter(e => e.group === g).length }))
            .filter(x => x.n > 0)
            .map(x => `${STATE_GROUP_LABELS[x.g]} ${x.n}`).join(" · ");
          log(`Enrichment FAILED (all states): ${enrFailedRun.length}${perGroup ? ` — ${perGroup}` : ""}  → "Enrichment Failed" sheet`,
              enrFailedRun.length > 0 ? "warn" : "ok");
          if (nonLive.length > 0) {
            log(`  ↳ ${nonLive.length} on NOT-live merchants — a missing enrichment there is expected, but a FAILED one is real: ${nonLive.slice(0, 6).map(e => e.adID).join(", ")}${nonLive.length > 6 ? " …" : ""}`, "warn");
          }
        }
        log(`BA Upgrade Ready: ${baReadyCount} (Shipped + all readiness green)` +
            (baTestFailed > 0 ? ` — ⚠ ${baTestFailed} with FAILED last test` : ""), baTestFailed > 0 ? "warn" : baReadyCount > 0 ? "ok" : "info");
        // The full cross-state Test Failed population — the number that reconciles against
        // the portal. Counted from the same PiRows the sheet uses, incl. the out-of-scope
        // Blocked-on-Merchant merchants queried just for it.
        {
          const inScopeIds = new Set(lastParsed!.inScope.map(r => cellVal(r, lastParsed!.adIdKey)).filter(Boolean));
          const tfIn      = results.filter(r => r.testStatus === "fail" && inScopeIds.has(r.adID)).length;
          const blockedPi = piBlockedResults ?? [];
          const tfBlocked = blockedPi.filter(r => r.testStatus === "fail").length;
          const byState = new Map<string, number>();
          for (const r of results) {
            if (r.testStatus !== "fail" || !inScopeIds.has(r.adID)) continue;
            const st = stateByAd.get(r.adID) || "(unknown)";
            byState.set(st, (byState.get(st) ?? 0) + 1);
          }
          if (tfBlocked > 0) byState.set("Blocked on Merchant", tfBlocked);
          const breakdown = [...byState.entries()].sort((a, b) => b[1] - a[1]).map(([s, n]) => `${s} ${n}`).join(" · ");
          // The sheet is NOT the raw count: merchant-side blocked (2026-08-31) and JS-disabled
          // (2026-09-22) are off it. Print the funnel rather than a number that disagrees with
          // the sheet — a shrunken count must explain itself.
          const tfFailRows = [...results.filter(r => r.testStatus === "fail" && inScopeIds.has(r.adID)),
                              ...blockedPi.filter(r => r.testStatus === "fail")];
          const cbOff = tfFailRows.filter(r => isMerchantBlocked(r)).length;
          const jsOff = tfJsOff.length;   // the same rows the tab's "JS disabled" tile lists
          log(`Test Failed — raw ${tfIn + tfBlocked}` +
              (cbOff > 0 ? ` → −${cbOff} merchant-side blocked` : "") +
              (jsOff > 0 ? ` → −${jsOff} JS disabled (the harness cannot run — the "fail" is a test that never happened; they stay on "Readiness")` : "") +
              ` → ${tfFailRows.length - cbOff - jsOff} on the "Test Failed" sheet` +
              (breakdown ? ` · raw by state: ${breakdown}` : ""), tfIn + tfBlocked > 0 ? "warn" : "info");
          if (blockedPi.length > 0) {
            log(`  ↳ Blocked on Merchant: ${blockedPi.length} queried (out of scope everywhere else) → ${tfBlocked} with a FAILED last test`, "info");
          }
        }
        // The two variations — the split the sheets are cut from.
        {
          const { v1, v2, v1ByIgnoring } = tfVariations;
          log(`Test Failed — V1 (readiness green + portal says Fully Onboarded): ${v1.length}` +
              ` · V2 (incomplete readiness or onboarding): ${v2.length}` +
              `  → sheets "Test Failed V1 Green+Onbrd" / "Test Failed V2 Incomplete"`,
              v1.length > 0 ? "warn" : "info");
          if (v1ByIgnoring.length > 0) {
            log(`  ↳ ${v1ByIgnoring.length} of V1 qualify ONLY because the portal reports Fully Onboarded and their stale onboarding errors were ignored` +
                ` (each row names what was ignored in "Onboarding Errors Ignored")`, "info");
          }
          const unknownRollup = results.filter(r => r.testStatus === "fail" && r.onboardingFully === undefined).length;
          if (unknownRollup > 0) {
            log(`  ↳ ${unknownRollup} failed-test merchant(s) published NO onboarding rollup verdict — counted V2 as UNKNOWN, never as Fully Onboarded`, "warn");
          }
        }
        log(`Test Failed — all readiness green (Shipped/Flighting): ${greenTestFailed} → retest list (filter Green=Yes on the "Test Failed" sheet)` +
            (notTestable > 0 ? ` · ${notTestable} not testable (JS disabled) — OFF the sheet entirely, see "Readiness"` : "") +
            (enrMismatch > 0 ? ` · ${enrMismatch} excluded — onboarding enrichment step not Completed (Readiness disagrees)` : ""), greenTestFailed > 0 ? "warn" : "info");
        if (enrMismatch > 0) {
          // Both enrichment sources are on the sheet — say which merchants split them, so a
          // shrunken retest count is explained rather than looking like data loss.
          const mmByAd = new Map(results.map(r => [r.adID, r]));
          const sample = gtSplit.enrMismatch.slice(0, 8)
            .map(row => { const a = cellVal(row, lastParsed!.adIdKey); return `${a} (onboarding=${onboardingEnrichmentStatus(mmByAd.get(a))})`; });
          log(`  ↳ enrichment source disagreement — Readiness says Completed, onboarding \`enrichmentCompletion\` does not: ${sample.join(", ")}` +
              (enrMismatch > sample.length ? ` … +${enrMismatch - sample.length} more` : ""), "warn");
        }
        log(`Webhooks (Shopify) — ${stats.webhookRegistered} Registered · ${stats.webhookMissing} Missing · ${stats.webhookUnknown} Unknown (401/502) · ${stats.webhookNotChecked ?? 0} NOT CHECKED (skipped) · ${stats.webhookNa} N/A (WooCommerce)`, stats.webhookMissing > 0 ? "warn" : "ok");
        log(`Merchant-side blocked — ${enr.merchantBlocked.length} merchant(s) EXCLUDED from every sheet and every denominator ` +
            `(${stats.merchantBlocked} across all queried: ${stats.clientBlocked} credentials/re-OAuth · ${stats.merchantIngest} storefront-side). ` +
            `They keep the "Merchant-Side Ingestion" and "Client Blocked (Re-OAuth)" sheets.`,
            enr.merchantBlocked.length > 0 ? "warn" : "info");
        if (stats.merchantIngestUndetermined > 0) {
          log(`  ↳ ⚠ ${stats.merchantIngestUndetermined} of them carry NO cause the portal would name ` +
              `(a non-JSON page, or a store that answered with zero products) — ` +
              `excluded like the rest, but UNDETERMINED: read "Merchant-Side Ingestion" before mailing those merchants.`, "warn");
        }
        // A merchant-side cause AND one of ours on the same step. The merchant-side cause
        // blocks the ingest so it still decides, but our failure must not leave with them.
        {
          const mixed = results
            .map(r => ({ r, mb: merchantIngestBlocker(r) }))
            .filter(x => x.mb?.oursAlso);
          if (mixed.length > 0) {
            log(`  ↳ ⚠ ${mixed.length} excluded merchant(s) ALSO carry a failure that is OURS — ` +
                mixed.slice(0, 5).map(x => `${x.r.adID} (${x.mb!.oursAlso})`).join(" · ") +
                (mixed.length > 5 ? ` …+${mixed.length - 5}` : "") +
                `. They left the work sheets with the merchant: filter "⚠ Also OURS" on "Merchant-Side Ingestion".`, "warn");
          }
        }
        // Merchant-side ingestion blockers — the "Merchant-Side Ingestion" export sheet.
        // Printed on every run, including at zero: "none" only means something next to how
        // many merchants were actually scanned for one.
        {
          const mi = results.map(merchantIngestBlocker).filter(Boolean) as NonNullable<ReturnType<typeof merchantIngestBlocker>>[];
          const byKind = new Map<string, number>();
          for (const b of mi) byKind.set(b.label, (byKind.get(b.label) ?? 0) + 1);
          const undet = mi.filter(b => !b.determined).length;
          log(`Merchant-Side Ingestion (storefront-side — merchant must fix, NOT an engineering fix) — ` +
              `${mi.length} of ${results.length} queried merchant(s)` +
              (byKind.size ? `: ${[...byKind.entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(" · ")}` : "") +
              `. Listed on the 'Merchant-Side Ingestion' sheet; NOT excluded from any count.`,
              mi.length > 0 ? "warn" : "info");
          if (undet > 0) {
            log(`  ↳ ${undet} of them are CAUSE UNDETERMINED — the storefront returned a non-JSON page, or it answered ` +
                `with zero products and the portal named two possible reasons without choosing. ` +
                `Confirm before mailing the merchant.`, "warn");
          }
        }
        if (stats.notReached > 0) {
          log(`Ingestion Blocked (Product Index not reached) — ${stats.notReached}: ${stats.ingestionBlocked} ProductIngestion failed · ${stats.notReached - stats.ingestionBlocked} Not Started (no ingestion yet)`, stats.ingestionBlocked > 0 ? "warn" : "info");
        }
        const sa = stateReadiness.all;
        const sf = stateReadiness.shippedFlighting;
        log(`State readiness (all ${sa.total}) — Test Pass ${sa.testPassed} · Fail ${sa.testFailed} · ` +
            `NotRun: EnrFailed ${sa.notRunEnrFailed} · EnrInProgress ${sa.notRunEnrInProg} · EnrMissing ${sa.notRunEnrMissing} · EnrCompleted ${sa.notRunEnrOk}`,
            sa.testFailed > 0 || sa.notRunEnrFailed > 0 ? "warn" : "info");
        log(`  ↳ Shipped/Flighting (live) — Test Failed ${sf.testFailed} of ${sf.total} · Pass ${sf.testPassed}`,
            sf.testFailed > 0 ? "warn" : "info");

        // ── Test Failed reconciliation ──────────────────────────────────────────
        // The portal counts every merchant's last test; our tiles narrow that by scope.
        // Print the full funnel so a hub number can be reconciled against the portal's
        // instead of looking simply "wrong". Each step names exactly what it drops.
        {
          const failRows   = results.filter(r => r.testStatus === "fail");
          const cbFail     = failRows.filter(isMerchantBlocked).length;
          const liveFail   = failRows.filter(r => !isMerchantBlocked(r) && stateGroup(stateByAd.get(r.adID) ?? "") === "shipped_flighting").length;
          const nonLive    = failRows.length - cbFail - liveFail;
          log(`Test outcome (raw discussion, all ${stats.total} queried) — Pass ${stats.testPass} · FAIL ${stats.testFail} · Not Run ${stats.testNotRun} · ⚠ Unavailable ${stats.testUnavailable} · not fetched ${stats.testNotFetched}`,
              stats.testUnavailable > 0 ? "warn" : "info");
          log(`  ↳ Test Failed funnel — raw ${failRows.length} → −${cbFail} merchant-side blocked → −${nonLive} not Shipped/Flighting → ${liveFail} on the live tile` +
              (liveFail !== sf.testFailed ? ` (⚠ tile shows ${sf.testFailed} — an adID in results but not in-scope/deduped)` : ""),
              "info");
          if (stats.testUnavailable > 0) {
            const un = results.filter(r => r.testUnavailable);
            log(`  ↳ ⚠ ${un.length} merchant(s) have NO authoritative test status (counted as "Not Run", so Test Failed is a FLOOR, not an exact count): ` +
                un.slice(0, 5).map(r => `${r.adID} (${r.testUnavailable})`).join(" · ") +
                (un.length > 5 ? ` …+${un.length - 5}` : ""), "warn");
          }
          if (stats.testNotFetched > 0) {
            log(`  ↳ ${stats.testNotFetched} queried adID(s) got no discussion fetch at all — outside lastParsed.inScope, so they can never appear in any Test Failed count.`, "warn");
          }
        }
        if (testFailures.length) {
          log(`Last test FAILED for ${testFailures.length} brand(s) — see "Test Failures" + "Test Timeline" sheets. ` +
              testFailures.slice(0, 4).map(t => `${t.adID}${t.session ? ` (session ${t.session.slice(0, 8)}…)` : ""}`).join(" · ") +
              (testFailures.length > 4 ? ` …+${testFailures.length - 4}` : ""), "warn");
        }

        // ── Onboarding errors by state ────────────────────────────────────────────
        {
          const parts = STATE_GROUP_ORDER
            .filter(k => onbByGroup[k].total > 0)
            .map(k => `${STATE_GROUP_LABELS[k]} ${onbByGroup[k].merchants}/${onbByGroup[k].total}`);
          if (parts.length) {
            log(`Onboarding errors (Failed · MISSING · no-status) — ${parts.join(" · ")}`, "info");
          }
          const ignoredComplete = STATE_GROUP_ORDER.reduce((n, k) => n + onbByGroup[k].completeIgnored, 0);
          if (ignoredComplete > 0) {
            log(`  ↳ ${ignoredComplete} merchant(s) with leftover step errors IGNORED — the portal says all onboarding steps completed successfully` +
                ` (named on "Onboarding Ignored (Complete)"; UNKNOWN verdicts stay tracked)`, "info");
          }
          const mt = onbByGroup.merchant_testing;
          if (mt.merchants > 0) {
            log(`  ↳ Merchant Testing — ${mt.merchants} merchant(s) with an onboarding error ` +
                `(failed ${mt.failed} · missing ${mt.missing}${mt.noStatus ? ` · no-status ${mt.noStatus}` : ""}), ` +
                `${mt.clean} clean of ${mt.total} in scope. Worklist: "Step Matrix", State = Merchant Testing.`, "warn");
          }
          if (mt.notIndexed > 0) {
            log(`  ↳ ${mt.notIndexed} Merchant Testing merchant(s) were NOT indexed — UNKNOWN, never counted clean.`, "warn");
          }
          const cb = STATE_GROUP_ORDER.reduce((n, k) => n + onbByGroup[k].clientBlocked, 0);
          if (cb > 0) {
            log(`  ↳ ${cb} merchant(s) REMOVED as Client Blocked (WooCommerce credentials not found — merchant re-OAuth). ` +
                `Off the Step Gaps / Step Matrix / Merchant Testing sheets; still on "Client Blocked (Re-OAuth)".`, "info");
          }
        }

        // ── Enrichment blockers, by where the explanation came from ───────────────
        // The "Enrichment Blocker" column used to go blank whenever the failing step was
        // not an INGESTION step (or was missing rather than failed), which read as "no
        // known cause". Print the breakdown so the size of each population is visible
        // without opening the workbook — especially the two genuinely UNKNOWN ones.
        {
          const byAd = new Map(results.map(r => [r.adID, r]));
          const srcCount = new Map<string, number>();
          const unknownAds: string[] = [];
          for (const [rows, v] of [[enr.failed, "Failed"], [enr.inProgress, "In Progress"], [enr.missing, "Missing"]] as const) {
            for (const row of rows) {
              const ad = cellVal(row, lastParsed!.adIdKey);
              const g  = stateGroup(cellVal(row, lastParsed!.statusKey));
              const src = blockerSource(byAd.get(ad), g, v);
              srcCount.set(src, (srcCount.get(src) ?? 0) + 1);
              if (src.startsWith("UNKNOWN") && unknownAds.length < 8) unknownAds.push(`${ad} (${src})`);
            }
          }
          if (srcCount.size) {
            log(`Enrichment blockers — ${[...srcCount.entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k}: ${n}`).join(" · ")}`, "info");
            const unknownN = [...srcCount.entries()].filter(([k]) => k.startsWith("UNKNOWN")).reduce((n, [, c]) => n + c, 0);
            if (unknownN > 0) {
              log(`  ↳ ⚠ ${unknownN} merchant(s) have NO determinable enrichment blocker — the payload or the Discussion could not be read. UNKNOWN, NOT "no cause": ` +
                  unknownAds.join(" · ") + (unknownN > unknownAds.length ? ` …+${unknownN - unknownAds.length}` : ""), "warn");
            }
            const retrigger = srcCount.get("No blocker — RETRIGGER") ?? 0;
            if (retrigger > 0) {
              log(`  ↳ ${retrigger} merchant(s) have a fully clean onboarding payload and no skip event — nothing is blocking them, enrichment simply never ran. These are RETRIGGER candidates.`, "warn");
            }
          }
        }

        // ── Double verification ───────────────────────────────────────────────────
        // Printed on EVERY completion path, including the clean one: "0 failures" is
        // only meaningful next to how many claims were checked to get there.
        if (stats.vClaims > 0 || stats.adIdsNotVerified > 0) {
          log(`Verification — ${stats.vClaims} failure claim(s) cross-checked: ` +
              `${stats.vConfirmed} confirmed · ${stats.vFalse} FALSE · ` +
              `${stats.vDisputed} disputed · ${stats.vUnverified} unverified`,
              stats.vFalse > 0 || stats.vDisputed > 0 ? "warn" : "ok");
          if (stats.vFalse > 0) {
            const worst = results
              .filter(r => (r.verify?.stale ?? 0) > 0)
              .sort((a, b) => (b.verify!.stale) - (a.verify!.stale));
            log(`  ↳ ✖ ${stats.vFalse} FALSE error(s) across ${stats.adIdsWithFalse} merchant(s) — the step has since SUCCEEDED (or a sibling step satisfied the milestone), so the text is left over from a superseded attempt. Still listed, never counted as a blocker: ` +
                worst.slice(0, 5).map(r => `${r.adID} (${r.verify!.claims.filter(c => c.verdict === "stale").map(c => c.step).join(", ")})`).join(" · ") +
                (worst.length > 5 ? ` …+${worst.length - 5}` : ""), "warn");
          }
          if (stats.vDisputed > 0) {
            log(`  ↳ ⚠ ${stats.vDisputed} DISPUTED claim(s) across ${stats.adIdsWithDisputed} merchant(s) — the portal's "Failed Steps" rollup and its own step table disagree. NOT resolved either way and NOT removed from any count; see the "Verification" sheet.`, "warn");
          }
          if (stats.adIdsMultiAttempt > 0) {
            log(`  ↳ ${stats.adIdsMultiAttempt} merchant(s) have a payload mixing more than one onboarding attempt — that is WHY reasons go stale. "Overall Time Elapsed" and "Onboarding Start Time" on those rows describe the whole history, not this run.`, "warn");
          }
          if (stats.adIdsNotVerified > 0) {
            log(`  ↳ ${stats.adIdsNotVerified} merchant(s) could NOT be verified (onboarding payload unreadable) — UNKNOWN, not "verified clean".`, "warn");
          }
        }

        // ── Run-over-run issues (issue-tracker.ts) — "did my retrigger make it go away?" ──
        // Every complete live run snapshots each in-scope merchant's issues and is diffed with
        // the previous run of the SAME dataset. A split run with parts pending neither writes
        // nor diffs: its missing parts would read as a mass "left the pull".
        if (!piCancelFlag && lastParsed?.datasetLabel) {
          const lp = lastParsed;
          if (partsPending > 0) {
            lp.issueDiffNote = `Not compared — ${partsPending} part(s) of this split run not loaded/done yet; compared once every part is in.`;
          } else {
            try {
              const pulled: Record<string, string> = {};
              for (const row of lp.allRows) { const ad = cellVal(row, lp.adIdKey); if (ad) pulled[ad] = cellVal(row, lp.statusKey); }
              // Merchant-side blocked merchants stay in: their ingestion block is one of the issues tracked.
              const inScopeIds = lp.inScope.map(r => cellVal(r, lp.adIdKey)).filter(Boolean);
              const piOf = new Map(results.map(r => [r.adID, r]));
              const jsOff = new Set(lp.inScope.filter(r => jsDisabledReason(piOf.get(cellVal(r, lp.adIdKey)), r)).map(r => cellVal(r, lp.adIdKey)));
              const snap = buildIssueSnap(lp.datasetLabel, lp.population, pulled, inScopeIds, results, undefined, jsOff);
              const prev = previousIssueSnap(lp.datasetLabel, snap.ts);
              writeIssueSnap(snap);
              if (prev) {
                lp.issueDiff = diffIssueSnaps(prev, snap, loadLedger(), results);
                const by = (o: string) => lp.issueDiff!.rows.filter(r => r.outcome === o).length;
                log(`Since the last run (${prev.ts.slice(0, 16).replace("T", " ")} UTC): ${by("RESOLVED")} issue(s) RESOLVED · ${by("LEFT THE PULL")} left the pull · `
                  + `${by("STILL THERE")} still there · ${by("NEW")} new · ${by("UNKNOWN")} UNKNOWN — ${lp.issueDiff.resolvedAfterRetrigger} resolved after a retrigger`, "ok");
              } else {
                lp.issueDiffNote = `No earlier run of "${lp.datasetLabel}" to compare with — this run is the baseline; the next run shows what resolved.`;
              }
            } catch (e) {
              lp.issueDiffNote = `Not compared — ${String(e).split("\n")[0]}`;
              log(`Issue snapshot not written: ${String(e).split("\n")[0]}`, "warn");
            }
          }
        }

        // ── The day's journal (run-journal.ts) — every LIVE dataset, MCP or not ─────
        // The Report shows the whole day from this; the hub itself keeps one dataset only.
        // A cancelled run is not a reading and is not journalled.
        if (!piCancelFlag && lastParsed?.datasetLabel) {
          try {
            const lp = lastParsed;
            const ids = { mcp: [] as string[], nonMcp: [] as string[], unknown: [] as string[] };
            for (const row of lp.inScope) {
              const ad = cellVal(row, lp.adIdKey);
              if (!ad) continue;
              if (!lp.expKey) ids.unknown.push(ad);
              else (isMcpExperienceRow(row, lp.expKey) ? ids.mcp : ids.nonMcp).push(ad);
            }
            const tri = buildTriage(lp, results);
            recordJournal(todayKey(), {
              ts: new Date().toISOString(), dataset: lp.datasetLabel, population: lp.population,
              experience: { mcp: ids.mcp.length, nonMcp: ids.nonMcp.length, unknown: ids.unknown.length },
              n: {
                pulled: lp.allRows.length, inScope: lp.inScope.length,
                removed: lp.outOfScope.length + lp.notEligible.length + lp.safetyExcluded.length,
                merchantBlocked: stats.merchantBlocked,
                testPass: stats.testPass, testFail: stats.testFail, testNotRun: stats.testNotRun,
                tfV1: out.tfV1, tfV2: out.tfV2, tfJsDisabled: out.tfJsDisabled,
                enrFailed: out.enrFailedTotal, liveEnrIssues: out.enrichmentIssues, piFailed: stats.failed,
                stepFailures: stats.stepFailures, missingStepMerchants: stats.adIdsMissingSteps,
                stepsToFire: out.msActionable, baReady: baReadyCount, webhookMissing: stats.webhookMissing,
                vFalse: stats.vFalse, vDisputed: stats.vDisputed, safetyCleared: out.safetyCleared,
              },
              today: {
                baselineKnown: tri.baselineKnown,
                newToday: tri.baselineKnown ? tri.newToday.length : null,
                carried:  tri.carried.length,
                resolved: tri.baselineKnown ? tri.resolved.length : null,
                fireNow:  tri.fireNow.length,
                held:     tri.held.reduce((n, h) => n + h.count, 0),
                notIndexed: tri.notIndexed,
              },
              ids,
            });
          } catch (e) { log(`Day journal not written: ${String(e).split("\n")[0]}`, "warn"); }
        }

        if (piCancelFlag) {
          log("Index run cancelled by user", "warn");
          broadcast("mcp", { type: "index_cancelled", stats: out });
        } else if (stats.failed === 0 && stats.fetchErrors === 0) {
          log(`No Product Index Failures detected for this batch.${stats.unknown > 0 ? ` (${stats.unknown} Unknown)` : ""}`, stats.unknown > 0 ? "warn" : "ok");
          lastIndexEvent = { type: "index_done", stats: out };
          broadcast("mcp", lastIndexEvent);
        } else {
          log(`Done — ${stats.failed} Product Index Failed | ${stats.unknown} Unknown | ${stats.fetchErrors} Fetch Pending/Error | ${stats.passed} OK`, stats.failed > 0 ? "err" : "warn");
          if (stats.stepFailures > 0 || stats.adIdsMissingSteps > 0) {
            log(`Steps — ${stats.stepFailures} failed step(s) | ${stats.adIdsMissingSteps} adID(s) missing required steps` +
                (stats.stepSkips > 0 ? ` | ${stats.stepSkips} skipped step(s) across ${stats.adIdsWithSkips} adID(s) — see the "Steps (Failed-Skipped)" sheet` : ""), "warn");
          }
          lastIndexEvent = { type: "index_done", stats: out };
          broadcast("mcp", lastIndexEvent);
        }
      })
      .catch(e => broadcast("mcp", { type: "error", message: String(e).split("\n")[0] }))
      .finally(() => { piRunning = false; });

    return { status: 200, body: { started: true, count: adIds.length } };
  }

  async function handleRoute(
    method:   string,
    pathname: string,
    req:      http.IncomingMessage,
    res:      http.ServerResponse,
  ): Promise<boolean> {

    // ── POST /mcp/upload — parse + categorise, return JSON stats ───────────────
    if (method === "POST" && pathname === "/mcp/upload") {
      try {
        log("Reading uploaded file…");
        const buf = await readBodyBuffer(req);
        log(`Received ${(buf.length / 1024).toFixed(1)} KB`);

        const result = parseAndCategorize(buf);
        lastParsed = result;
        piResults  = null;            // reset any prior index run
        partRun    = null;            // an upload is not a part of a split live run
        piBlockedResults = null;
        piOutOfScopeResults = null;

        log(`Parsed sheet "${result.sheetName}" — ${result.allRows.length} rows (sheets: ${result.sheetNames.join(", ")})`);
        if (result.reupload) {
          log(`This file looks like a prior MCP export (has Index + Summary sheets). Its "Index" sheet is already in-scope only, so Removed / Not Safe will be 0. Upload the ORIGINAL export to see those counts.`, "warn");
        }
        if (!result.safetyKey) {
          log(`No SafetyCheckStatus column found — Not Safe count will be 0. Headers: ${result.headers.join(", ")}`, "warn");
        }
        log(`Parsed ${result.allRows.length} total rows`);
        log(`Out of scope removed: ${result.outOfScope.length}`, result.outOfScope.length > 0 ? "warn" : "ok");
        log(`Not eligible removed (CosmosMetadata isEligible ≠ "Eligible"): ${result.notEligible.length} → "Not Eligible (Out of Scope)" sheet`,
            result.notEligible.length > 0 ? "warn" : "ok");
        log(`SafetyCheckStatus not Safe removed: ${result.safetyExcluded.length}`, result.safetyExcluded.length > 0 ? "warn" : "ok");
        log(`In scope by state + eligibility (Index): ${result.inScope.length} — the blocked carve-out is applied after the index run; a blocker outranks the state, Shipped included`, "ok");
        // Clarity project link — printed on EVERY parse, including at zero, so "none" reads
        // as "the check ran and found none" rather than "the check was not made".
        {
          const cg = clarityProjectGaps(result);
          log(`Clarity Project — ${cg.linked} linked · ${cg.missing} MISSING (${cg.missingInScope} in scope) · ${cg.unknown} UNKNOWN` +
              (cg.hasCosmosColumn ? "" : " ⚠ no CosmosMetadata column, so EVERY row is UNKNOWN — nothing here is a finding") +
              ` → "No Clarity Project" sheet`,
              cg.missing > 0 ? "warn" : cg.hasCosmosColumn ? "ok" : "warn");
        }
        log(`EnrichmentStage2 — Failed: ${result.enrichmentFailed.length} · In Progress: ${result.enrichmentInProgress.length} · Missing: ${result.enrichmentMissing.length}`, (result.enrichmentFailed.length + result.enrichmentMissing.length) > 0 ? "warn" : "ok");
        log(`BrandVoice missing: ${result.brandVoiceMissing.length}`,     result.brandVoiceMissing.length > 0 ? "warn" : "ok");
        log(`ClientConfig missing: ${result.clientConfigMissing.length}`, result.clientConfigMissing.length > 0 ? "warn" : "ok");
        log(`In-scope adIDs ready for Product Index check: ${result.inScopeAdIds.length}`, "info");

        lastParsedEvent = { type: "parsed", stats: parsedStats(result), filename: result.filename };
        lastIndexEvent  = null;   // a new dataset makes the old index result meaningless
        broadcast("mcp", lastParsedEvent);
        jsonRes(res, 200, { ok: true, filename: result.filename, stats: parsedStats(result) });
      } catch (e) {
        const msg = String(e instanceof Error ? e.message : e);
        log(`Error: ${msg}`, "err");
        broadcast("mcp", { type: "error", message: msg });
        jsonRes(res, 400, { error: msg });
      }
      return true;
    }

    // ── POST /mcp/skip-webhooks — skip the webhook check of the run ALREADY going ──
    // The launch auto-collect starts a run with no options, so the tick box could not reach
    // it (a second run is refused 409). Batches not yet sent read NOT CHECKED.
    if (method === "POST" && pathname === "/mcp/skip-webhooks") {
      requestWebhookSkip();
      const running = piRunning || liveRunning;
      if (running) log("Skip webhook check requested for the run in progress — batches not yet sent will read NOT CHECKED", "warn");
      jsonRes(res, 200, { ok: true, running });
      return true;
    }

    // ── POST /mcp/index-run — live Product Index enrichment ────────────────────
    if (method === "POST" && pathname === "/mcp/index-run") {
      const qs = new URL(req.url ?? "/", "http://localhost").searchParams;
      // ?probeOutOfScope=1 — opt-in sweep of carved-out MCP merchants for merchant-side
      // ingestion blockers. Off by default: it roughly doubles the run.
      const probeOos = /^(1|true|yes)$/i.test(qs.get("probeOutOfScope") ?? "");
      // ?probeStorefront=1 — opt-in browser confirmation of the "their shop is down"
      // blockers, so a move to Store Unavailable rests on a browser, not on error wording.
      const probeSf  = /^(1|true|yes)$/i.test(qs.get("probeStorefront") ?? "");
      // ?skipWebhooks=1 — do not run the live webhook check; Shopify rows read NOT CHECKED.
      const skipWh   = /^(1|true|yes)$/i.test(qs.get("skipWebhooks") ?? "");
      const { status, body } = launchIndexRun(false, true, probeOos, probeSf, skipWh ? { skipWebhooks: true } : undefined);
      jsonRes(res, status, body);
      return true;
    }

    // ── GET /mcp/datasets — the selectable populations ─────────────────────────
    // The hub's dropdown is rendered from this, so a dataset cannot exist on the server
    // and be missing from the UI (or be offered in the UI and 400 on the server).
    if (method === "GET" && pathname === "/mcp/datasets") {
      jsonRes(res, 200, {
        datasets: Object.entries(LIVE_DATASETS).map(([key, d]) => ({
          key, label: d.label, group: d.group, population: d.population,
          persist: d.persist, bulk: Boolean(d.tuning),
          daily: Boolean(d.daily), rosterMerge: Boolean(d.rosterMerge),
          retriggerOnly: Boolean(d.retriggerOnly),
          ownBaseline: d.baseline === "own",
        })),
      });
      return true;
    }

    // ── GET /mcp/live-count?dataset=… — PRE-FLIGHT size ────────────────────────
    // How big is this run, before committing to it. One `pageSize=1` request per status
    // filter, so asking costs the same for a 20k population as for a 600 one.
    //
    // The number is the SERVER's count for the filter, taken BEFORE the client-side
    // `excludeMcp` / `requireStatus` re-filters — so it is an UPPER BOUND and is labelled
    // as one. A filter the portal did not understand answers with the whole fleet
    // (Domain Rule 6); here that shows up as an absurd number instead of as a silent
    // 69k-merchant pull.
    if (method === "GET" && pathname === "/mcp/live-count") {
      const key = new URL(req.url ?? "/", "http://x").searchParams.get("dataset") || "mcp";
      const d   = LIVE_DATASETS[key];
      if (!d) { jsonRes(res, 400, { error: `Unknown dataset "${key}"` }); return true; }
      const filters = datasetFilters(d).map((qs, i) => ({ key: String(i), qs }));
      const { counts, fatal } = await countBrandFilters(filters);
      if (fatal) { jsonRes(res, 200, { dataset: key, upperBound: null, note: fatal }); return true; }
      const vals = filters.map(f => counts[f.key]);
      // A single unreadable filter makes the TOTAL unknown — it must not be summed as 0.
      const upperBound = vals.some(v => v === null) ? null : vals.reduce((a, b) => (a as number) + (b as number), 0);
      jsonRes(res, 200, {
        dataset: key, label: d.label, population: d.population,
        upperBound,
        // THE split rule (split-run.ts): over SPLIT_SIZE ⇒ this many parts. 1 for a dataset
        // that is never split (the MCP daily pull) or an UNKNOWN size — never a guess.
        suggestedParts: upperBound === null || d.persist || d.rosterMerge ? 1 : Math.min(MAX_PARTS, partsFor(upperBound)),
        perFilter: filters.map((f, i) => ({ filter: decodeURIComponent(f.qs), count: vals[i] })),
        excludeMcp: Boolean(d.excludeMcp),
        note: upperBound === null
          ? "UNKNOWN — at least one filter could not be read. This is not zero."
          : "Upper bound: the portal's count for this filter, BEFORE the client-side non-MCP / status re-filter.",
      });
      return true;
    }

    // ── POST /mcp/live — realtime read from SemantIQ (Option 2) ────────────────
    // Pages /api/brands?experience=MCP + per-brand /api/brands/readiness, builds
    // the same in-scope dataset the export upload produces (no file), then chains
    // straight into the Product Index enrichment. Powers the live hub dashboard.
    if (method === "POST" && pathname === "/mcp/live") {
      if (piRunning || liveRunning) { jsonRes(res, 409, { error: "A run is already in progress" }); return true; }
      liveRunning  = true;
      piCancelFlag = false;
      runStartedAt = lastEventAt = Date.now();

      // Dataset selector — default MCP. Every non-MCP dataset runs the SAME validation
      // pipeline but is validation/export ONLY: `persist:false` keeps the case-log and the
      // daily roster untouched, because a status-sliced population is a PARTIAL view of MCP
      // and snapshotting it would read as a mass drop-off in the next daily diff.
      // `requireStatus` re-asserts the status filter client-side — /api/brands answers 200
      // with the entire fleet for a filter it does not understand (Domain Rule 6).
      //
      // ⚠ `statuses` (2026-09-22, ops): the status-sliced datasets pulled **Processing only**,
      // so a Merchant Testing merchant was never in the population — and every sheet built
      // from it, "Merchant-Side Ingestion" included, read as though none of them had a
      // blocker. Both states are in the export's main scope (P2/P3), so both are pulled.
      // The list API has no OR: one filtered request PER status, each re-asserted
      // client-side, merged by adID. A status that contributes nothing is logged, never
      // silently dropped — and it does not take the other status down with it (`softFail`).
      const DATASETS = LIVE_DATASETS;
      const liveQs  = new URL(req.url ?? "/", "http://x").searchParams;
      const dataset = liveQs.get("dataset") || "mcp";
      // ?skipWebhooks=1 — do not run the live webhook check (it can stall 60s+ per batch).
      const skipWh  = /^(1|true|yes)$/i.test(liveQs.get("skipWebhooks") ?? "");
      const dsCfg   = DATASETS[dataset];
      if (!dsCfg) {
        // An unrecognised key must never silently become the MCP run — that would
        // snapshot the roster off a population nobody asked for.
        liveRunning = false;
        jsonRes(res, 400, { error: `Unknown dataset "${dataset}" — expected one of: ${Object.keys(DATASETS).join(", ")}` });
        return true;
      }
      // ?parts=N&part=k — pull one fixed slice and merge it with the parts already loaded.
      const parts = Number(liveQs.get("parts") ?? "1");
      const part  = Number(liveQs.get("part") ?? "1");
      if (!Number.isInteger(parts) || parts < 1 || parts > MAX_PARTS || !Number.isInteger(part) || part < 1 || part > parts) {
        liveRunning = false;
        jsonRes(res, 400, { error: `parts must be 1-${MAX_PARTS} and part 1-parts (got parts=${liveQs.get("parts")}, part=${liveQs.get("part")})` });
        return true;
      }
      // The MCP daily pull snapshots the roster and the case log off its population; a slice
      // would read as a mass drop-off in tomorrow's diff. It is never split.
      if (parts > 1 && (dsCfg.persist || dsCfg.rosterMerge)) {
        liveRunning = false;
        jsonRes(res, 400, { error: `${dsCfg.label} writes the daily roster and case log and cannot be split — run it whole.` });
        return true;
      }
      const isPart = parts > 1;
      if (!isPart) partRun = null;
      else if (!partRun || partRun.dataset !== dataset || partRun.parts !== parts) {
        partRun = { dataset, parts, raw: new Map(), state: new Map(), at: new Map(), pi: [], lists: new Map() };
      }
      // One list per filter per split run; an expired one is dropped and re-paged.
      const listCacheFor = (key: string) => {
        const lists = partRun!.lists;
        const c = lists.get(key);
        if (c?.at && Date.now() - Date.parse(c.at) > LIST_CACHE_MIN * 60_000) lists.delete(key);
        if (!lists.has(key)) lists.set(key, {});
        return lists.get(key)!;
      };
      jsonRes(res, 200, { started: true, dataset, label: dsCfg.label, ...(isPart ? { part, parts } : {}) });

      (async () => {
        try {
          log(`Loading live dataset from SemantIQ — ${dsCfg.label}…`);
          // Say WHAT is being pulled before anything is counted. A narrow run whose
          // population is only discoverable from the filename is how "none found" gets
          // read as "nobody has this problem" (Domain Rule 2d).
          log(`POPULATION — ${dsCfg.population}`, "warn");
          if (dsCfg.tuning) {
            const t = dsCfg.tuning;
            log(`Bulk throughput profile: ${t.pageSize}/list page × ${t.listConcurrency ?? t.concurrency} at once (failed pages retried) · ${t.concurrency} concurrent readiness `
              + `· webhooks 1/request × ${t.webhookConcurrency}. Verdicts and per-merchant `
              + `requests are UNCHANGED — this is rate only.`, "info");
          }
          // One pull per status (the list API has no OR), merged by adID. A single-filter
          // dataset runs exactly as before — one pull, `statuses` undefined.
          const pulls: ReadonlyArray<string | null> = dsCfg.statuses ?? [null];
          const merged = new Map<string, LiveBrandRow>();
          const perStatus: string[] = [];
          for (const st of pulls) {
            if (piCancelFlag) break;
            const filter = st
              ? [`status=${encodeURIComponent(st)}`, dsCfg.baseFilter].filter(Boolean).join("&")
              : dsCfg.filter;
            const { rows: got, fatal } = await fetchMcpBrands({
              broadcast, ns: "mcp", isCancelled: () => piCancelFlag,
              experience: dsCfg.experience, filter, excludeMcp: dsCfg.excludeMcp,
              requireStatus: st ?? dsCfg.requireStatus,
              // Only a multi-status pull softens the "none matched" guard: one empty status
              // must not fail the other, but a single-status dataset keeps its hard stop.
              softFail: pulls.length > 1,
              label: st ? `${dsCfg.label} — ${st}` : dsCfg.label,
              tuning: dsCfg.tuning,
              excludePlatforms: dsCfg.excludePlatforms,
              ...(isPart ? { keep: (a: string) => partOf(a, parts) === part, keepLabel: `Part ${part} of ${parts}`,
                             listCache: listCacheFor(String(filter ?? st ?? "")) } : {}),
            });
            // A connection/auth failure (or the hard guard on a single-status dataset) still
            // aborts: the error is already broadcast and the population would be wrong.
            if (fatal) return;
            for (const b of got) if (b.adID && !merged.has(b.adID)) merged.set(b.adID, b);
            perStatus.push(`${st ?? dsCfg.label}: ${got.length}`);
          }
          const rows = [...merged.values()];
          if (pulls.length > 1) {
            log(`Merged ${rows.length} brand(s) across ${pulls.length} status pull(s) — ${perStatus.join(" · ")}`,
                rows.length > 0 ? "ok" : "warn");
          }

          // Split run feeding the daily roster: who is on MCP RIGHT NOW, list pages only (no
          // readiness). Absence from this list is the only thing that may read "Upgraded to
          // BA", so a short or failed list writes nothing — the run stays validation-only.
          let mergeCfg: { states: string[]; mcpList: Roster } | undefined;
          if (dsCfg.rosterMerge && !piCancelFlag) {
            const ml = await fetchMcpBrands({
              broadcast, ns: "mcp", isCancelled: () => piCancelFlag,
              experience: "MCP", listOnly: true, label: "MCP membership",
              tuning: { pageSize: 500, listConcurrency: 4 },
            });
            if (ml.fatal || ml.incomplete || ml.rows.length === 0) {
              log(`MCP membership list ${ml.fatal ? `failed (${ml.fatal})` : ml.incomplete ? "INCOMPLETE" : "empty"} — `
                + `this run will NOT update Daily Change, the case log or TODAY's baseline (an absent merchant would `
                + `read as "Upgraded to BA"). The workbook and tiles are unaffected.`, "warn");
            } else {
              const mcpList: Roster = {};
              for (const b of ml.rows) if (b.adID) mcpList[b.adID] = b.status;
              mergeCfg = { states: dsCfg.rosterMerge.states, mcpList };
              log(`MCP membership: ${ml.rows.length} merchant(s) on MCP — ${dsCfg.rosterMerge.states.join(" + ")} will be refreshed `
                + `in the daily roster, every other state carried from the last snapshot.`, "info");
            }
          }

          // Map API rows → the same RawRow shape the export upload yields, so the
          // shared categorize/summarize/export pipeline runs unchanged.
          const raw: RawRow[] = rows.map(b => ({
            AdID:                   b.adID,
            Status:                 b.status,
            Experience:             b.experience,
            Platform:               b.platform,
            AgentKind:              b.agentKind,
            CosmosMetadata:         b.cosmosMetadata,
            SafetyCheckStatus:      b.safetyCheckStatus,
            EnrichmentStage2Status: b.enrichmentStage2Status,
            IsBrandVoiceEnabled:    b.isBrandVoiceEnabled  ? "True" : "",
            IsClientConfigEnabled:  b.isClientConfigEnabled ? "True" : "",
            IsJSEnabled:            b.isJSEnabled,
            // "" (not "No") when the row came from a list-only pull that never asked.
            ReadinessRead:          b.readinessRead === undefined ? "" : b.readinessRead ? "Yes" : "No",
            SafetyCheckAt:          b.safetyCheckAt ?? "",
            // Only on rows the fetch dropped by platform; `categorize` carves them out.
            ...(b.platformExcluded ? { PlatformExcluded: b.platformExcluded } : {}),
            // Real Unsafe candidates only — see `safetyRepairOf`.
            ...(b.safetyRepairRead !== undefined ? { SafetyRepairRead: b.safetyRepairRead ? "Yes" : "No", SafetyRepair: b.safetyRepair ?? "" } : {}),
            // Same read — `blockRevertRows` uses it for merchants the index run never reaches.
            ...(b.safetyRepairRead ? { DiscBlockRevert: JSON.stringify(b.blockRevert ?? null), DiscRollout: JSON.stringify(b.rollout ?? []) } : {}),
          }));
          if (raw.length === 0 && !isPart) { broadcast("mcp", { type: "error", message: `No brands returned for ${dsCfg.label}` }); return; }
          if (piCancelFlag) { log("Live load cancelled by user", "warn"); broadcast("mcp", { type: "index_cancelled", stats: {} }); return; }

          // Part run: this part's rows replace any earlier pull of the same part, then every
          // loaded part is categorised TOGETHER so the workbook describes all of them.
          let catRows = raw;
          let population = dsCfg.population;
          let slugOut = dsCfg.slug;
          if (isPart && partRun) {
            partRun.raw.set(part, raw);
            partRun.state.set(part, "running");
            partRun.at.set(part, new Date().toISOString());
            const seen = new Set<string>();
            catRows = [...partRun.raw.entries()].sort((a, b) => a[0] - b[0]).flatMap(([, rs]) => rs)
              .filter(r => { const a = String(r.AdID); if (seen.has(a)) return false; seen.add(a); return true; });
            population = partPopulation(dsCfg.population, parts, partRun.state, partRun.at);
            const loaded = [...partRun.raw.keys()].sort((a, b) => a - b);
            slugOut = `${dsCfg.slug}_part${loaded.join("+")}of${parts}`;
            log(`PART ${part} of ${parts} — ${raw.length} merchant(s) pulled; ${catRows.length} across loaded part(s) ${loaded.join(", ")}`, "info");
          }

          const result = categorize(catRows, {
            sheetName: "Index", sheetNames: ["Index"], reupload: false,
            datasetSlug: slugOut, population, datasetLabel: dsCfg.label,
            // A merge run whose membership list failed has no population-scoped baseline.
            baselineEligible: dsCfg.baseline === "own" || (dsCfg.baseline === "mcp-daily" && (!dsCfg.rosterMerge || !!mergeCfg)),
            snapshotNs: dsCfg.baseline === "own" ? dataset : "",
            ...(dsCfg.retriggerOnly ? { retriggerStates: dsCfg.statuses ?? [], ...(dsCfg.workbook ? { workbook: dsCfg.workbook } : {}) } : {}),
          });
          if (mergeCfg) {
            // The SAME day dailyTriage diffs against (yesterday, or the last run-day before a
            // weekend / holiday) — the baseline's scope must describe the baseline's day.
            const bDay = findIssueBaseline(isoNow().slice(0, 10))?.day;
            result.rosterMerge = { ...mergeCfg, yesterdayStates: bDay ? readEodStates(bDay) : undefined };
          }
          lastParsed = result;
          piResults  = null;
          piBlockedResults = null;
        piOutOfScopeResults = null;

          log(`Live dataset (${dsCfg.label}) — ${result.allRows.length} brands · in scope ${result.inScope.length} · out of scope ${result.outOfScope.length} · not eligible ${result.notEligible.length} · not Safe ${result.safetyExcluded.length}`
            + ((result.platformExcluded?.length ?? 0) ? ` · EXCLUDED ${(result.platformExcluded?.length ?? 0)} (${excludedBreakdown(result.platformExcluded ?? [])})` : ""), "ok");
          lastParsedEvent = { type: "parsed", stats: parsedStats(result), live: true, filename: result.filename };
          lastIndexEvent  = null;
          broadcast("mcp", lastParsedEvent);

          // Chain into the Product Index enrichment (hands the run lock to piRunning).
          // MCP: snapshot roster + case-log (daily tracking). Non-MCP: validation/export
          // only — pass false/false so the MCP daily-diff/case-log stay untouched.
          liveRunning = false;
          const pr = isPart ? partRun : null;
          const partIds = new Set(raw.map(r => String(r.AdID)));
          const settle = (results: PiRow[], why: string) => {
            if (!pr || partRun !== pr) return;   // a newer run replaced this part set
            pr.pi = results;
            pr.state.set(part, why ? `incomplete — ${why}` : "done");
            if (lastParsed === result) result.population = partPopulation(dsCfg.population, parts, pr.state, pr.at);
            log(`PART ${part} of ${parts} ${why ? `INCOMPLETE (${why})` : "done"} — `
              + `${[...pr.state].sort((a, b) => a[0] - b[0]).map(([k, v]) => `${k}=${v === "done" ? "done" : "incomplete"}`).join(" ")}`
              + ` · not loaded: ${Array.from({ length: parts }, (_, i) => i + 1).filter(k => !pr.state.has(k)).join(", ") || "none"}`,
              why ? "warn" : "ok");
            broadcast("mcp", { type: "parts", ...partStatus() });
          };
          // A part that kept no in-scope merchant has nothing to index — record it as done.
          if (pr && !result.inScopeAdIds.some(a => partIds.has(a))) {
            const keepSet = new Set(result.inScopeAdIds);
            piResults = pr.pi.filter(r => keepSet.has(r.adID));
            settle(piResults, "");
            log(`PART ${part} of ${parts}: no in-scope merchant in this slice — nothing to index.`, "info");
            return;
          }
          // An own-baseline population snapshots its OWN folder; only MCP writes the case log.
          const ir = launchIndexRun(dsCfg.persist || !!mergeCfg || dsCfg.baseline === "own", dsCfg.persist || !!mergeCfg, false, false, skipWh ? { ...dsCfg.tuning, skipWebhooks: true } : dsCfg.tuning,
            pr ? { prior: pr.pi, only: partIds, onSettled: settle } : undefined, mergeCfg);
          if (ir.status !== 200) {
            if (pr) pr.state.set(part, `incomplete — ${String(ir.body.error)}`);
            broadcast("mcp", { type: "error", message: String(ir.body.error) });
          }
        } catch (e) {
          broadcast("mcp", { type: "error", message: String(e).split("\n")[0] });
        } finally {
          liveRunning = false;
        }
      })();
      return true;
    }

    // ── GET /mcp/parts — which parts of a split run are loaded ─────────────────
    if (method === "GET" && pathname === "/mcp/parts") {
      jsonRes(res, 200, partStatus());
      return true;
    }

    // ── POST /mcp/cancel ───────────────────────────────────────────────────────
    if (method === "POST" && pathname === "/mcp/cancel") {
      piCancelFlag = true;
      jsonRes(res, 200, { cancelled: true });
      return true;
    }

    // ── GET /mcp/export — combined workbook ────────────────────────────────────
    if (method === "GET" && pathname === "/mcp/export") {
      if (!lastParsed) { jsonRes(res, 404, { error: "Nothing to export — upload a file first" }); return true; }
      // A big dataset takes minutes to build and the build blocks the event loop, so a second
      // click used to start a second build that stalled the FIRST download until it finished
      // (2026-11-10: a 6-part pull, ~3 min each — "it seems not to create the export file").
      // Requests for the same dataset share one in-flight build.
      const key = [lastParsed, piResults, piBlockedResults, piOutOfScopeResults] as const;
      if (!exportInFlight || exportInFlight.key.some((k, i) => k !== key[i])) {
        log(`Building export — ${lastParsed.filename} …`, "info");
        const p = buildOutputExcel(...key);
        exportInFlight = { key, p };
        p.finally(() => { if (exportInFlight?.p === p) exportInFlight = null; }).catch(() => {});
      } else {
        log("Export already building — this request will get the same file", "info");
      }
      const buf = await exportInFlight.p;
      log(`Export ready — ${lastParsed.filename}${piResults ? " (incl. Product Index)" : ""}`, "ok");
      res.writeHead(200, {
        "Content-Type":        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename="${lastParsed.filename}"`,
        "Content-Length":      buf.length,
      });
      res.end(buf);
      return true;
    }

    // ── GET /mcp/case-stats — daily case numbers as JSON (powers GUI tiles) ────
    if (method === "GET" && pathname === "/mcp/case-stats") {
      const date = new URL(req.url ?? "/", "http://localhost").searchParams.get("date") || undefined;
      jsonRes(res, 200, dailyStats(date));
      return true;
    }

    // ── GET /mcp/today — THE daily triage, same object the Visual Summary prints ─
    //
    // New / carried / resolved / do-now, against YESTERDAY'S LAST RUN. The tab and the
    // workbook must never disagree about what arrived today, so both call `dailyTriage()`
    // and neither computes any part of it locally.
    //
    // No dataset loaded is UNKNOWN and says so — it is not an empty triage, which would
    // read as "nothing to do".
    if (method === "GET" && pathname === "/mcp/today") {
      if (!lastParsed) {
        jsonRes(res, 200, { ready: false,
          note: "No dataset loaded — run the live pull or upload an export first. This is not a claim that nothing is broken." });
        return true;
      }
      jsonRes(res, 200, { ready: true, ...buildTriage(lastParsed, piResults), ...snapScope() });
      return true;
    }

    // ── GET /mcp/real-unsafe — Unsafe, no ATS override, outside Blocked on Safety ──
    // The same `realUnsafeRows` the 'Real Unsafe' sheet prints, plus NEW / GONE against the
    // last earlier snapshot of THIS population. No dataset loaded is UNKNOWN, never 0.
    if (method === "GET" && pathname === "/mcp/real-unsafe") {
      if (!lastParsed) { jsonRes(res, 200, { ready: false, note: "No dataset loaded — this is not a claim that nobody is unsafe." }); return true; }
      const rep = realUnsafeRows(lastParsed);
      const d   = realUnsafeDeltaOf(lastParsed, rep);
      const pick = (x: RealUnsafeRow) => ({ adID: x.adID, platform: x.platform, experience: x.experience, state: x.state,
        pri: x.band, kind: x.kind, portalShows: x.portalShows, safetyCheckAt: x.safetyCheckAt, isNew: d.newIds ? d.newIds.includes(x.adID) : null });
      jsonRes(res, 200, {
        ready: true, dataset: lastParsed.datasetLabel || "(uploaded file)", ...snapScope(),
        noSafetyColumn: rep.noSafetyColumn,
        real: rep.real.length, cleared: rep.cleared.length, unknown: rep.unknown.length, repaired: rep.repaired.length, cosmosOnboarded: rep.cosmosOnboarded.length,
        inBlockedOnSafety: rep.inBlockedOnSafety, byState: rep.byState,
        baselineDay: d.baselineDay, newCount: d.newIds?.length ?? null, goneCount: d.goneIds?.length ?? null,
        goneIds: (d.goneIds ?? []).slice(0, 200),
        rows: rep.rows.filter(x => x.kind === "real_unsafe" || x.kind === "override_unknown").slice(0, 500).map(pick),
      });
      return true;
    }

    // ── GET /mcp/journal?date= — every dataset that finished today, MCP and non-MCP ──
    if (method === "GET" && pathname === "/mcp/journal") {
      const day = new URL(req.url ?? "/", "http://localhost").searchParams.get("date") || todayKey();
      jsonRes(res, 200, { day, ...journalView(readJournal(day)), enrichEscalateAt: ENRICHMENT_ESCALATE_AT });
      return true;
    }

    // ── GET /mcp/trend?days=14 — one point per day from each EOD, plus the case log ──
    // A day with no snapshot is null (a gap in the chart), never 0.
    if (method === "GET" && pathname === "/mcp/trend") {
      const days = Number(new URL(req.url ?? "/", "http://localhost").searchParams.get("days")) || 14;
      const points = withSnapshotNs(snapNs(), () => dailyTrend(days)).map(p => {
        let backlog: number | null = null, resolved: number | null = null;
        try { const st = dailyStats(p.day); backlog = st.backlog; resolved = st.manuallyResolved; } catch { /* unreadable ⇒ null */ }
        return { ...p, backlog: p.mcp === null ? null : backlog, resolved: p.mcp === null ? null : resolved };
      });
      jsonRes(res, 200, { points });
      return true;
    }

    // ── GET /mcp/daily-diff — same-day Index vs Index_EOD metrics (MCP method) ──
    if (method === "GET" && pathname === "/mcp/daily-diff") {
      const date = new URL(req.url ?? "/", "http://localhost").searchParams.get("date") || undefined;
      jsonRes(res, 200, { ...withSnapshotNs(snapNs(), () => computeDailyDiff(date)), ...snapScope() });
      return true;
    }

    // ── GET /mcp/overnight-diff — today's first run vs yesterday's last run ─────
    // Missing/failed enrichment that accumulated overnight + today's workload.
    if (method === "GET" && pathname === "/mcp/overnight-diff") {
      const date = new URL(req.url ?? "/", "http://localhost").searchParams.get("date") || undefined;
      jsonRes(res, 200, { ...withSnapshotNs(snapNs(), () => computeOvernightDiff(date)), ...snapScope() });
      return true;
    }

    // ── GET /mcp/state-compare — where merchants stand by state, vs yesterday ──
    // Roster-snapshot based (no portal calls). Every adID here is still on MCP, so
    // "Shipped" = shipped and NOT yet upgraded to BA.
    if (method === "GET" && pathname === "/mcp/state-compare") {
      const date = new URL(req.url ?? "/", "http://localhost").searchParams.get("date") || undefined;
      jsonRes(res, 200, { ...withSnapshotNs(snapNs(), () => computeStateCompare(date)), ...snapScope() });
      return true;
    }

    // ── GET /mcp/ba-upgrade — Shipped (MCP): who is left and what blocks them ──
    // Answers three questions off the ALREADY-loaded dataset (no portal calls):
    //   1. how many merchants are Shipped on MCP,
    //   2. how many of those are still NOT upgraded to BA (all of them — being in the MCP
    //      pull IS not-upgraded; the split that matters is ready-to-upgrade vs blocked),
    //   3. which readiness gate is blocking each one.
    if (method === "GET" && pathname === "/mcp/ba-upgrade") {
      if (!lastParsed) { jsonRes(res, 200, { hasData: false }); return true; }
      jsonRes(res, 200, { hasData: true, ...computeBaUpgradeReport(lastParsed, piResults) });
      return true;
    }

    // ── GET /mcp/clarity-gaps — merchants with NO Clarity project on the Overview ──
    // The same `clarityProjectGaps()` the workbook sheet and the Summary read, so the tab
    // and the export can never disagree. `hasData:false` = nothing is loaded yet — which is
    // NOT "every merchant has a project". `?limit=` caps the sample the tile renders.
    if (method === "GET" && pathname === "/mcp/clarity-gaps") {
      if (!lastParsed) { jsonRes(res, 200, { hasData: false }); return true; }
      // Same blocked-labelling as the sheet, when an index run has supplied the PiRows.
      const piByAdCg = new Map((piResults ?? []).map(r => [r.adID, r]));
      const cg = clarityProjectGaps(lastParsed, ad => isMerchantBlocked(piByAdCg.get(ad)));
      const limit = Math.max(1, Math.min(2000, Number(
        new URL(req.url ?? "/", "http://localhost").searchParams.get("limit") || 200)));
      jsonRes(res, 200, {
        hasData: true,
        scanned: cg.scanned, linked: cg.linked, missing: cg.missing, unknown: cg.unknown,
        missingInScope: cg.missingInScope, unknownInScope: cg.unknownInScope,
        carvedOut: cg.carvedOut, carvedOutMissing: cg.carvedOutMissing, carvedOutUnknown: cg.carvedOutUnknown,
        hasCosmosColumn: cg.hasCosmosColumn,
        // Which merchants — in-scope rows only (same as the sheet: a carved-out merchant is
        // counted, never listed), capped, with the cap stated rather than silently applied.
        rows: cg.rows.slice(0, limit),
        truncated: Math.max(0, cg.rows.length - limit),
        note: cg.hasCosmosColumn
          ? "MISSING = CosmosMetadata was read and carries no clarityProjectId. UNKNOWN = it could not be read — never counted as missing."
          : "⚠ The loaded dataset has NO CosmosMetadata column: every row is UNKNOWN and nothing here is a finding.",
      });
      return true;
    }

    // ── GET /mcp/failures — what is blocked, how many, and who should help ─────
    // Aggregates the LAST index run's failed steps two ways (by step, by error text)
    // and routes each to an owner via classifyBlocker(). Empty until an index run.
    //
    // SHIPPED + MCP ONLY. State and experience come from the loaded roster (`lastParsed`),
    // which is also what drove the run, so no extra portal calls. A queried adID that is
    // not Shipped, not MCP, or carries no state is EXCLUDED and reported separately —
    // never folded into the Shipped count.
    //
    // ⚠ `lastParsed` is NOT guaranteed to be MCP: the MCP tab's dataset selector can load
    // `processing_nonmcp`, and an uploaded export can be any population. Filtering on
    // Status alone (as this did) therefore counted non-MCP merchants.
    if (method === "GET" && pathname === "/mcp/failures") {
      const allRows = piResults ?? [];
      const stateOf = new Map<string, string>(), expOf = new Map<string, string>();
      const expKey = lastParsed?.expKey ?? "";
      if (lastParsed) {
        for (const row of lastParsed.allRows) {
          const ad = cellVal(row, lastParsed.adIdKey);
          if (!ad) continue;
          stateOf.set(ad.toLowerCase(), cellVal(row, lastParsed.statusKey));
          if (expKey) expOf.set(ad.toLowerCase(), cellVal(row, expKey));
        }
      }
      const isShipped = (s: string) => s.trim().toLowerCase() === "shipped";
      let unknownState = 0, nonShipped = 0, nonMcp = 0;
      const rows = allRows.filter(r => {
        const k  = String(r.adID).toLowerCase();
        const st = stateOf.get(k);
        if (st === undefined || st.trim() === "") { unknownState++; return false; }
        if (!isShipped(st)) { nonShipped++; return false; }
        // No Experience column ⇒ unverifiable; `mcpVerified:false` tells the GUI to say so
        // rather than let an unverified population read as MCP.
        if (expKey && expOf.get(k)?.toUpperCase() !== "MCP") { nonMcp++; return false; }
        return true;
      });
      jsonRes(res, 200, {
        hasRun: piResults !== null,
        scope: "Shipped · MCP",
        mcpVerified: !!expKey,
        queried: rows.length,          // Shipped MCP merchants in the last index run
        queriedAll: allRows.length,    // every merchant the run queried, any state
        nonShipped, nonMcp, unknownState,
        ...failureSummary(rows),
      });
      return true;
    }

    // ── GET /mcp/case-report — daily operational summary (CSV download) ────────
    // Reads the persisted case-log.csv (populated on hub launch), independent of the
    // current upload/index-run session. ?date=YYYY-MM-DD overrides the target day.
    if (method === "GET" && pathname === "/mcp/case-report") {
      const date = new URL(req.url ?? "/", "http://localhost").searchParams.get("date") || undefined;
      const rep  = buildDailyReportCsv(date);
      log(`Daily report ${rep.day} — resolved ${rep.resolvedToday} · backlog ${rep.backlog} · opened ${rep.openedToday}`, "ok");
      res.writeHead(200, {
        "Content-Type":        "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="${rep.day}_MCP-Daily-Report.csv"`,
      });
      res.end(rep.csv);
      return true;
    }

    // ── GET /mcp/check-cdp ─────────────────────────────────────────────────────
    if (method === "GET" && pathname === "/mcp/check-cdp") {
      jsonRes(res, 200, { ready: await cdpReady() });
      return true;
    }

    // ── POST /mcp/launch-chrome ────────────────────────────────────────────────
    if (method === "POST" && pathname === "/mcp/launch-chrome") {
      if (await cdpReady()) { jsonRes(res, 200, { launched: false, reason: "already_running" }); return true; }
      launchChrome();
      jsonRes(res, 200, { launched: true });
      return true;
    }

    // ── GET /mcp/status ────────────────────────────────────────────────────────
    if (method === "GET" && pathname === "/mcp/last") {
      // Replayed by the tab on open. `null` = that step has not happened in this hub process.
      jsonRes(res, 200, { parsed: lastParsedEvent, index: piResults ? lastIndexEvent : null });
      return true;
    }

    if (method === "GET" && pathname === "/mcp/status") {
      jsonRes(res, 200, {
        hasUpload: !!lastParsed, indexRunning: piRunning, hasIndex: !!piResults,
        liveRunning, running: piRunning || liveRunning,
        startedAt: runStartedAt || null, lastEventAt: lastEventAt || null, lastEventType: lastEventType || null,
        now: Date.now(),
      });
      return true;
    }

    return false;
  }

  return { handleRoute };
}
