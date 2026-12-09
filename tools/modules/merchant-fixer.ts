/**
 * tools/modules/merchant-fixer.ts  (ns = "mf")
 *
 * Merchant IQ Auto-Fixer — audit + one-click remediation of merchant setup
 * issues on the SemantIQ (SermentIQ) portal.
 *
 * The portal performs every fix via a direct authenticated API call — NOT DOM
 * clicks — so this tool reproduces those exact calls over the shared CDP session
 * (localhost:9222), which is far more robust than Puppeteer icon-clicking.
 * Endpoints confirmed from the portal bundle:
 *   Webhooks missing  → POST /api/brands/webhooks {advertiserIds,[operation:"register"],webhookType:"All"}
 *   Brand Voice miss  → POST /api/brands/retrigger-brand-voice     {advertiserId}
 *   Onboarding step   → POST /api/brands/retrigger-onboarding-step {advertiserId, stepKey}
 *   Safety blocked    → POST /api/brands/retrigger-safety-check    {advertiserId}
 *
 * Segment dropdown → brand-list filter (GET /api/brands?…):
 *   MCP                       → experience=MCP
 *   Processing · MCP          → status=Processing&experience=MCP   (+ client-side enforce)
 *   Processing · BA (non-MCP) → status=Processing                  (+ client-side drop MCP)
 *   Waitlisted                → status=Waitlisted
 *   Blocked on Safety         → status=Blocked on Safety
 *   Pending Analysis          → status=Pending Analysis
 *
 * NO BATCH FILTER (2026-08-19). The Processing/Waitlisted segments were scoped to
 * `batch=Self Serve`; they now cover EVERY batch, so both segments are larger than
 * before — mind the cap on a write run.
 *
 * ⚠ The experience split is enforced CLIENT-SIDE as well as in the query. `status=` is
 * silently ignored when unknown (below), and `experience=` combined with `status=` is not
 * documented to be honoured — if the portal dropped it, "Processing · MCP" would quietly
 * become "every Processing merchant" and a write run would hit BA merchants.
 *
 * ⚠ The brand list SILENTLY IGNORES an unrecognised `status` value — `status=Pending`
 * returns HTTP 200 with the FULL unfiltered list (51k+ merchants), not an error. A
 * typo'd segment filter would therefore audit (and, outside dry-run, write to) the
 * wrong population. `loadSegment` verifies the returned rows actually carry the
 * requested status and aborts the run if they don't.
 *
 * Execution model (user-chosen): ONE-CLICK Audit + Fix, gated by a CAP (default 50
 * merchants/run) and a DRY-RUN toggle. Dry-run audits and reports "would fix N"
 * without writing; unticking it fires the real fixes on the first `cap` merchants.
 *
 * ── The retrigger guardrail (2026-09-03) ──────────────────────────────────────────────
 *
 * Onboarding-step writes no longer come from the rollup's step lists directly. Every
 * candidate passes `stepRetriggerDecision` in `retrigger-policy.ts` — the SAME function the
 * "Missing Steps (Action)" sheet reads, so the sheet cannot promise a write this tool
 * refuses. What that buys:
 *
 *   MISSING only        — a FAILED step already ran; it has an error to read and an owner to
 *                         bill, and the failure map is sticky across attempts. Never fired.
 *   Never-triggered only — ANY record, in the ledger OR the merchant's Discussion, at ANY
 *                         age, holds the step back. The 6h cooldown was a rate limit; this
 *                         is an absolute one-shot, because "tried and still missing" is a
 *                         human's call.
 *   Two sources          — `verifyHistory` (default ON) reads the Discussion, since the
 *                         ledger recorded nothing for onboarding steps before 2026-08-21.
 *                         An unreadable Discussion is UNKNOWN and denies the write.
 *   Enrichment           — queued / in progress is LEFT ALONE. A backlog is expected and
 *                         retriggering does not make it faster; only Failed, or stalled past
 *                         ENRICHMENT_STALL_HOURS (24), is fired.
 *   Priority scope       — P1 Live · P2 Merchant Testing · P3 Processing by default.
 *                         P4 (Blocked) and P5 (out of scope) are audited and reported with
 *                         their counts, never written unless explicitly ticked.
 *
 * The decision is asserted TWICE: once during detection (so the dry run tells the truth) and
 * again immediately before each POST (so a plan that went stale — the ledger grew during the
 * run — cannot slip a second write through). Every refusal is named on the row, in the log
 * and on the "Held by Guardrail" sheet; nothing is dropped silently.
 *
 * Routes:
 *   POST /mf/run     — { segment, dryRun, cap, priorities:[1,2,3], verifyHistory,
 *                        actions:{webhooks,brandVoice,onboarding,safety} }
 *   POST /mf/cancel  — cancel an in-progress run
 *
 * SSE events (ns = "mf"):
 *   { type:"log",      text, cls }
 *   { type:"list",     loaded, total }
 *   { type:"progress", done, total }
 *   { type:"merchant", index, total, adID, state, pri, priLabel, issues[], actions[],
 *                      held[]{step,code,reason}, historyVerified, dryRun, capped, error? }
 *   { type:"done",     summary }
 *   { type:"error",    message, fatal? }
 */

import * as http from "http";
import * as XLSX from "xlsx";
import { BroadcastFn, jsonRes, readBody, writeXlsx } from "./shared";
import {
  analyzeSteps, fetchWebhookStatuses, parseManualTriggers, platformLabel, pool, countBrandFilters, safetyRunState,
  type ManualTrigger,
} from "./product-index";
import { createRunGuard, loadRuns, loadLedger, RunGuard, stepCandidates, stepAction } from "./retrigger-guard";
import { idsToVerify, loadVerify, recordWebhookReadings, retriggerOutcomes, type OutcomeReport } from "./retrigger-outcomes";
import { allIssueSnaps } from "./issue-tracker";
import {
  stepRetriggerDecision, statePriority, priorityTag, priorityBreakdown, parsePriorities,
  DEFAULT_PRIORITIES, STATE_BANDS, UNKNOWN_BAND, enrichmentStallHours, ENRICHMENT_STEP_RE,
  type RetriggerDecision, type TriggerRecord, type EnrichmentState, type EnrichmentVerdict,
} from "./retrigger-policy";
import { chunk as splitParts, chunkNote, prependRunStatus, SPLIT_SIZE } from "./split-run";
import { isShopifyAd, noConfigGate, parseAdIdList, registerPlan, webhookCounts, webhookRows, type NoConfigGate, type WhRow } from "./webhook-list";
import { PORTAL_BASE, PORTAL_HOST, PORTAL_POST_HEADERS } from "./portal-host";

// ── Constants ─────────────────────────────────────────────────────────────────

const BASE          = PORTAL_BASE;
const PORTAL_URL    = `${BASE}/portal/brands`;
const BRANDS_API    = `${BASE}/api/brands`;
const READINESS_API = `${BASE}/api/brands/readiness?advertiserId=`;
const SUMMARY_API   = `${BASE}/api/brands/onboarding-summary?advertiserId=`;
const WEBHOOKS_API  = `${BASE}/api/brands/webhooks`;
const DISC_API      = `${BASE}/api/brands/discussion?advertiserId=`;   // hand-fired triggers live here
const RETRIGGER_BV  = `${BASE}/api/brands/retrigger-brand-voice`;
const RETRIGGER_ST  = `${BASE}/api/brands/retrigger-onboarding-step`;
const RETRIGGER_SC  = `${BASE}/api/brands/retrigger-safety-check`;   // confirmed in portal bundle
const CDP_URL       = "http://localhost:9222";

const PAGE_SIZE   = 100;
const DETECT_CONC = 5;      // concurrent readiness/summary fetches
const FIX_DELAY   = 300;    // ms between write calls — rate-limit the portal
const DEFAULT_CAP = 50;

/** Segment dropdown → live brand-list filter query string. `excludeMcp` drops any
 *  merchant whose Experience is MCP (client-side, since the list API has no "not"
 *  filter) — for targeting the non-MCP (Brand Agent) slice of a status/batch segment. */
export interface Segment {
  label: string; filter: string; excludeMcp?: boolean; requireExperience?: string;
  /**
   * Run the BULK throughput profile. Set ONLY on the segments measured large enough to
   * need it — the audit phase walks EVERY merchant in the segment (the cap limits WRITES,
   * not reads), so an 11k segment at the default settings is the ~26-minute grind the MCP
   * tab had before 2026-09-29. A segment without this flag issues exactly the requests it
   * always did.
   */
  bulk?: boolean;
}

const MT = encodeURIComponent("Merchant Testing");

/** Segment dropdown → live brand-list filter query string. */
export const SEGMENTS: Record<string, Segment> = {
  mcp:            { label: "MCP",                              filter: "experience=MCP" },
  // Processing, split by experience — NO batch filter (the Self-Serve-only scope was
  // dropped 2026-08-19), so these cover every batch.
  processing_mcp: { label: "Processing · MCP",                 filter: `status=${encodeURIComponent("Processing")}&experience=MCP`, requireExperience: "MCP" },
  processing_ba:  { label: "Processing · BA (non-MCP)",        filter: `status=${encodeURIComponent("Processing")}`, excludeMcp: true },
  // ── Merchant Testing (P2), split the same way (2026-09-30, ops) ───────────────
  // P2 is in the DEFAULT priority scope and its onboarding steps still gate the merchant,
  // so a missing step here is real work — but the fixer had no way to reach it: every
  // segment was MCP-wide, Processing, or a P4/P5 band. Measured 2026-09-30: Merchant
  // Testing is 12,490 merchants, of which 1,273 are MCP — so the BA half is ~11.2k and is
  // the one that needs the bulk profile.
  //
  // Enrichment is MISSING by design before Live (§2b/§4) and `stepRetriggerDecision`
  // already answers `enrichment_by_design` below P1, so the onboarding checks are the
  // actionable ones here and no per-segment check override is needed.
  merchant_testing_mcp: {
    label: "Merchant Testing · MCP", filter: `status=${MT}&experience=MCP`, requireExperience: "MCP",
  },
  merchant_testing_ba: {
    label: "Merchant Testing · BA (non-MCP)", filter: `status=${MT}`, excludeMcp: true, bulk: true,
  },
  waitlisted:     { label: "Waitlisted",                       filter: `status=${encodeURIComponent("Waitlisted")}` },
  blocked_safety: { label: "Blocked on Safety",               filter: `status=${encodeURIComponent("Blocked on Safety")}` },
  pending_analysis: { label: "Pending Analysis",              filter: `status=${encodeURIComponent("Pending Analysis")}` },
  // P5, MCP only (2026-11-12) — the write path for the MCP Bug Fixing run's RETRIGGER STEP rows.
  bug_fixing_mcp: {
    label: "Bug Fixing · MCP", filter: `status=${encodeURIComponent("Bug Fixing")}&experience=MCP`, requireExperience: "MCP",
  },
};

/**
 * Throughput for a `bulk` segment. Measured against the live portal 2026-09-29:
 * pageSize 500 is the cost knee (3.6 ms/brand vs 6.8 at 100), and the webhook batches were
 * a plain serial `for` — 248 chunks of 50 on an 11k segment.
 * Reads only: no verdict, no write path and no guard limit is touched by any of it.
 */
const BULK = { pageSize: 500, listConc: 10, detectConc: 10 } as const;

/**
 * Segments made ENTIRELY of one non-default band, and which band that is.
 *
 * Served with the segment list so the hub ticks it instead of keeping its own copy — the
 * client had the only copy, and a segment silently filtered to zero rows reads as
 * "nothing to do" (§2b). Merchant Testing is **P2 and therefore absent from this map on
 * purpose**: it is inside the default P1-P3 scope and must not tick anything extra.
 */
export const MF_SEG_BAND: Record<string, number> = {
  blocked_safety: 4, waitlisted: 5, pending_analysis: 5, bug_fixing_mcp: 5,
};

// STEP_KEYS / toStepKey now live in retrigger-guard.ts — the ledger keys history by step,
// so the valid-key list and the history have to agree by construction, not by two copies.

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

// ── Types ─────────────────────────────────────────────────────────────────────

/** A merchant as the brand list reports it — the adID AND the state its priority is cut from. */
interface SegmentMerchant {
  adID: string;
  state: string;
  /** The portal's own `Platform`, verbatim — "" when the list row carried none. Resolved
   *  for display through `platformLabel`, which proves Shopify from the adID and leaves
   *  WooCommerce vs WordPress UNKNOWN rather than guessing between them. */
  platform: string;
}

/** One step the guardrail refused, with the reason it refused — never a silent drop. */
interface HeldStep { step: string; code: string; reason: string; }

interface Issue {
  kind: "webhook" | "brandvoice" | "onboarding" | "safety";
  detail: string;
  /** Steps the guardrail CLEARED. Only these are ever POSTed. */
  stepKeys?: string[];
  /** Steps the guardrail refused, each with its named reason. Reported, never dropped. */
  held?: HeldStep[];
  /**
   * Everything `decideStep` needs to re-run the SAME decision immediately before the POST.
   * The audit and the write must not be two different judgements — they are one function
   * called twice, and the second call is what a concurrent write to the ledger runs into.
   */
  recheck?: { state: string; manual: ManualTrigger[] | undefined; enrichment: EnrichmentState | undefined; missingKeys?: string[] };
}
interface ActionResult { kind: string; ok: boolean; detail: string; }

interface MerchantResult {
  adID:    string;
  /** The merchant's portal Status — what the priority band is cut from. */
  state:   string;
  /** Shopify · WooCommerce · WordPress · "Non-Shopify (unknown)" — see `platformLabel`.
   *  Reported, never filtered on: the guardrail is platform-blind and must stay so. */
  platform: string;
  /** "P1" … "P5" · "—" for a state with no band. */
  pri:     string;
  priLabel: string;
  issues:  Issue[];
  actions: ActionResult[];   // fix outcomes (empty in dry-run)
  capped:  boolean;          // had issues but beyond the cap — not fixed
  isNew:   boolean;          // never submitted for a guarded retrigger before (ledger)
  /** Steps the guardrail refused across every issue on this merchant. */
  held:    HeldStep[];
  /**
   * Was the merchant's Discussion read for hand-fired triggers? `false` ⇒ every
   * "never triggered" verdict on this row is single-source and says so.
   */
  historyVerified: boolean;
  error?:  string;
}

/** Per-run write context carrying the throttle guard + live counters. */
interface FixCtx {
  guard:       RunGuard;
  dryRun:      boolean;
  /** The run's own options — the write-time re-decision needs the priority scope from here. */
  opts:        RunOpts;
  dailyBlocked: boolean;     // the once-per-day write-run guard tripped
  throttled:   boolean;      // a 429 stopped the run
  submitted:   number;       // guarded writes made
  skippedCooldown: number;
  deferredHourly:  number;
  deferredDaily:   number;
  /** Steps the retrigger guardrail refused at write time (any reason). */
  heldByGuard:     number;
}

interface RunOpts {
  segment:  string;
  dryRun:   boolean;
  cap:      number;
  actions:  { webhooks: boolean; brandVoice: boolean; onboarding: boolean; safety: boolean };
  /** Safety fix fires ONLY where the check has never run (default). Off = any non-Safe
   *  verdict, which is what the Blocked-on-Safety segment needs. */
  safetyOnlyNotRun: boolean;
  /**
   * State priority bands this run works. Default P1-P3 (Live · Merchant Testing ·
   * Processing). P4 (Blocked) and P5 (out of scope) are audited and reported with their
   * data when selected, but they are never in the default write scope.
   */
  priorities: number[];
  /**
   * Read each candidate merchant's Discussion before deciding "never triggered".
   *
   * ON by default and it is the point of the guardrail: the hub ledger recorded NOTHING
   * for onboarding steps before 2026-08-21, so a clean ledger alone is not proof a step was
   * never fired by hand. With it OFF the run still works, but every never-triggered verdict
   * comes back single-source and is labelled `(unverified)` everywhere it is shown.
   */
  verifyHistory: boolean;
}

// ── Step-name → candidate extraction ───────────────────────────────────────────
// REMOVED 2026-09-23 — the local `extractStepKeys`. It mapped the rollup's step names to
// valid keys and DROPPED everything else, so a merchant whose missing steps were all
// unmappable never reached the guardrail at all. `stepCandidates()` in retrigger-guard.ts
// is now the one canonicaliser, shared with the "Missing Steps (Action)" sheet, and it
// keeps an unmappable name with `stepKey: ""` for the guardrail to refuse BY NAME.

// ── Excel export ──────────────────────────────────────────────────────────────
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function buildMfExcel(results: MerchantResult[], summary: Record<string, any> | null, split?: { note: string; unchecked: string[] }): Buffer {
  const wb = XLSX.utils.book_new();
  if (split) prependRunStatus(wb, split.note, split.unchecked);
  const withIssues = results.filter(r => r.issues.length > 0);
  // Platform rides beside the adID on every sheet, as it does on every MCP sheet
  // (`withPlatformCol`). Reported, never filtered on — the guardrail is platform-blind.
  // Without it there was no way to tell from this workbook whether the WooCommerce and
  // WordPress merchants had been audited at all.
  const headers = ["Merchant (adID)", "Platform", "Pri", "Priority (state band)", "State",
                   "Issues", "Steps Cleared to Fire", "Steps Held Back", "History Verified", "New", "Fix Outcomes", "Result"];
  const cols: XLSX.ColInfo[] = [{ wch: 46 }, { wch: 22 }, { wch: 6 }, { wch: 32 }, { wch: 18 },
                                { wch: 60 }, { wch: 40 }, { wch: 90 }, { wch: 16 }, { wch: 6 }, { wch: 60 }, { wch: 14 }];
  const rowOf = (r: MerchantResult) => [
    r.adID, r.platform, r.pri, r.priLabel, r.state,
    r.issues.map(i => i.detail).join(" · "),
    r.issues.flatMap(i => i.stepKeys ?? []).join(", "),
    r.held.map(h => `${h.step}: ${h.code}`).join(" · "),
    // A blank cell here used to mean five things. It now says which.
    r.historyVerified ? "Yes — ledger + Discussion" : "NO — hub ledger only (single-source)",
    r.isNew ? "Yes" : "No",
    r.actions.map(a => `${a.kind}: ${a.detail}`).join(" · "),
    r.error ? "error" : r.capped ? "deferred (cap)"
      : (r.actions.length ? (r.actions.every(a => a.ok) ? "ok" : "partial/fail") : "audited"),
  ];

  const ws = XLSX.utils.aoa_to_sheet([headers, ...withIssues.map(rowOf)]);
  ws["!cols"] = cols;
  XLSX.utils.book_append_sheet(wb, ws, "Merchants with Issues");

  // New Only — merchants with a guarded (brand voice / safety) issue we have NEVER
  // submitted before: the fresh set to retrigger without re-hitting known stores.
  const guardedKinds = new Set(["brandvoice", "safety"]);
  const newOnly = withIssues.filter(r => r.isNew && r.issues.some(i => guardedKinds.has(i.kind)));
  const ws2 = XLSX.utils.aoa_to_sheet([headers, ...newOnly.map(rowOf)]);
  ws2["!cols"] = cols;
  XLSX.utils.book_append_sheet(wb, ws2, "New Only");

  // ── Held by Guardrail ────────────────────────────────────────────────────────
  // One row per step the guardrail REFUSED, with the reason verbatim. Written even when
  // empty: "no rows" must read as nothing was refused, never as the guardrail not running.
  // This is the sheet that answers "why didn't it retrigger X?" without reading the log.
  // Platform matters most on THIS sheet: `not_retriggerable` is where the portal's
  // non-Shopify step names land (`ProductIndexCreation` — 35 non-Shopify merchants vs 1
  // Shopify on the 2026-09-08 pull), so the column is what makes that pattern visible.
  const heldHead = ["Merchant (adID)", "Platform", "Pri", "State", "Step", "Refused Because", "Reason (verbatim)"];
  const heldRows = results.flatMap(r => r.held.map(h => [r.adID, r.platform, r.pri, r.state, h.step, h.code.replace(/_/g, " "), h.reason]));
  const wsHeld = XLSX.utils.aoa_to_sheet([heldHead, ...heldRows]);
  wsHeld["!cols"] = [{ wch: 46 }, { wch: 22 }, { wch: 6 }, { wch: 18 }, { wch: 34 }, { wch: 26 }, { wch: 120 }];
  XLSX.utils.book_append_sheet(wb, wsHeld, "Held by Guardrail");

  // ── Priority Bands ───────────────────────────────────────────────────────────
  // The band table itself, so a reader can see WHY a state was or was not worked without
  // going to the source. `byPriority` counts come from the segment BEFORE the filter, so
  // the removed merchants are named, not merely absent.
  const sel: number[] = Array.isArray(summary?.priorities) ? summary!.priorities : DEFAULT_PRIORITIES;
  const counts: Record<string, number> = (summary?.byPriority ?? {}) as Record<string, number>;
  const wsPri = XLSX.utils.aoa_to_sheet([
    ["Priority", "Band", "In this run?", "Merchants in segment", "Why"],
    ...[...STATE_BANDS, UNKNOWN_BAND].map(b => [
      b.pri === null ? "—" : `P${b.pri}`,
      b.label,
      b.pri !== null && sel.includes(b.pri) ? "Yes — worked" : "No — reported only",
      counts[b.key] ?? 0,
      b.note,
    ]),
    [],
    ["States per band", "", "", "", ""],
    ...STATE_BANDS.map(b => [b.pri === null ? "—" : `P${b.pri}`, b.states.join(" · "), "", "", ""]),
  ]);
  wsPri["!cols"] = [{ wch: 10 }, { wch: 34 }, { wch: 20 }, { wch: 22 }, { wch: 120 }];
  XLSX.utils.book_append_sheet(wb, wsPri, "Priority Bands");

  const s = summary ?? {};
  const ws3 = XLSX.utils.aoa_to_sheet([
    ["Merchant Fixer — Summary"],
    ["Segment", s.segment ?? ""],
    ["Dry run", s.dryRun ? "Yes" : "No"],
    ...(s.safetyScope ? [["Safety scope", s.safetyScope]] : []),
    [],
    ["RETRIGGER GUARDRAIL", ""],
    ["Priority scope", s.priorityScope ?? ""],
    ["Merchants in segment", s.loadedTotal ?? 0],
    ["  removed by priority", s.removedByPriority ?? 0],
    ["  band breakdown", s.priorityBreakdown ?? ""],
    ["Step rule", "MISSING steps only · never triggered only — a FAILED step already ran, and a step tried once is a human's call"],
    ["Enrichment rule", `queued / in progress is LEFT ALONE (backlog is expected); fired only when Failed, or stalled > ${s.enrichmentStallHours ?? 24}h`],
    ["History verification", s.verifyHistory ? "ON — hub ledger + the merchant's Discussion" : "OFF — hub ledger only (verdicts are single-source)"],
    ["  merchants with an unreadable Discussion", s.historyUnverified ?? 0],
    ["Steps cleared to fire", s.stepsCleared ?? 0],
    ["Steps held back", s.stepsHeld ?? 0],
    ...Object.entries((s.heldByCode ?? {}) as Record<string, number>)
      .sort((a, b) => b[1] - a[1])
      .map(([code, n]) => [`  ↳ ${code.replace(/_/g, " ")}`, n]),
    ["Held at write time (plan went stale)", s.heldAtWrite ?? 0],
    ["Webhooks not registered — \"No configurations found for the advertiser\"", s.webhookNoConfig ?? 0],
    [],
    ["Merchants audited", s.total ?? results.length],
    ["With issues", s.withIssues ?? withIssues.length],
    ["  New (never submitted)", newOnly.length],
    ["Guarded retriggers submitted", s.guardedSubmitted ?? 0],
    ["  of which New", s.newSubmitted ?? 0],
    ["Skipped (2h cooldown)", s.skippedCooldown ?? 0],
    ["Deferred (hourly cap)", s.deferredHourly ?? 0],
    ["Blocked (daily limit)", s.deferredDaily ?? 0],
    ["Throttled (429)", s.throttled ? "Yes" : "No"],
  ]);
  ws3["!cols"] = [{ wch: 32 }, { wch: 16 }];
  XLSX.utils.book_append_sheet(wb, ws3, "Summary");

  // Run Log — recent Hub runs for this tool (each Hub GUI run is tracked here).
  const runs = loadRuns().filter(r => r.tool === "merchant-fixer").slice(-50).reverse();
  const rlHead = ["When", "Segment", "Dry run", "Audited", "Eligible", "Submitted", "New", "Cooldown", "Hourly-capped", "Daily-blocked", "Throttled"];
  const ws4 = XLSX.utils.aoa_to_sheet([rlHead, ...runs.map(r => [
    r.ts, r.segment ?? "", r.dryRun ? "Yes" : "No", r.audited, r.eligible,
    r.submitted, r.newSubmitted, r.skippedCooldown, r.deferredHourly, r.deferredDaily, r.throttled ? "Yes" : "No",
  ])]);
  ws4["!cols"] = [{ wch: 26 }, { wch: 26 }, { wch: 8 }, { wch: 9 }, { wch: 9 }, { wch: 10 }, { wch: 6 }, { wch: 10 }, { wch: 13 }, { wch: 13 }, { wch: 10 }];
  XLSX.utils.book_append_sheet(wb, ws4, "Run Log");

  return writeXlsx(wb);
}

// ── Module factory ──────────────────────────────────────────────────────────────

export function createMfModule(broadcast: BroadcastFn) {
  let running    = false;
  let cancelFlag = false;
  let lastResults: MerchantResult[] = [];   // retained for /mf/export
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let lastSummary: Record<string, any> | null = null;
  /** Split-run status for the export ("" = not split) and the merchants not audited yet. */
  let lastSplit: { note: string; unchecked: string[] } = { note: "", unchecked: [] };
  /** Webhooks for a pasted list (`/mf/webhooks/*`) — its own busy flag and its own export. */
  let whBusy = false;
  let lastWh: WhRow[] = [];

  const log = (text: string, cls: "ok" | "err" | "info" | "warn" = "info") =>
    broadcast("mf", { type: "log", text, cls });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async function connectPage(): Promise<{ page: any; fatal?: string }> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let pw: any;
    try { pw = require("playwright-core"); } catch {
      try { pw = require("@playwright/test"); } catch (e) { return { page: null, fatal: "Playwright not available: " + String(e) }; }
    }
    try {
      const browser = await pw.chromium.connectOverCDP(CDP_URL);
      const ctx = browser.contexts()[0];
      if (!ctx) return { page: null, fatal: "no browser context" };
      const page = ctx.pages().find((p: { url: () => string }) => p.url().includes(PORTAL_HOST))
        ?? ctx.pages()[0] ?? await ctx.newPage();
      if (!page.url().includes(PORTAL_HOST)) {
        await page.goto(PORTAL_URL, { timeout: 20000, waitUntil: "domcontentloaded" });
        await page.waitForLoadState("networkidle", { timeout: 10000 }).catch(() => {});
      }
      return { page };
    } catch (e) {
      return { page: null, fatal: "Authentication/Debugging Port Connection Failed: " + String(e).split("\n")[0].slice(0, 140) };
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const getJson = async (page: any, url: string, timeout = 20000): Promise<any | null> => {
    try {
      const r = await page.request.fetch(url, { timeout });
      if (r.status() !== 200) return null;
      try { return JSON.parse(await r.text()); } catch { return null; }
    } catch { return null; }
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async function postJson(page: any, url: string, body: object, timeout = 35000): Promise<{ ok: boolean; status: number; json: any }> {
    const r = await page.request.fetch(url, {
      method: "POST",
      headers: PORTAL_POST_HEADERS,
      data: JSON.stringify(body),
      timeout,
    });
    let json: unknown = null;
    try { json = JSON.parse(await r.text()); } catch { /* non-JSON */ }
    return { ok: r.status() >= 200 && r.status() < 300, status: r.status(), json };
  }

  // ── Load every merchant in the segment ────────────────────────────────────────
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async function loadSegment(page: any, filter: string, excludeMcp = false, requireExperience = "", bulk = false): Promise<SegmentMerchant[]> {
    const pageSize = bulk ? BULK.pageSize : PAGE_SIZE;
    const listUrl = (p: number) => `${BRANDS_API}?${filter}&page=${p}&pageSize=${pageSize}`;
    const first = await getJson(page, listUrl(1), bulk ? 60000 : undefined);
    if (!first || !Array.isArray(first.items)) return [];
    const total = Number(first.totalCount) || first.items.length;

    // The list API silently drops an unrecognised `status` and returns EVERYTHING, so a
    // bad filter would quietly retarget the run at the whole portal. Verify page 1 really
    // carries the status we asked for before touching 50k merchants.
    const wantStatus = decodeURIComponent(/(?:^|&)status=([^&]*)/.exec(filter)?.[1] ?? "");
    if (wantStatus && first.items.length > 0) {
      const norm = (s: unknown) => String(s ?? "").trim().toLowerCase();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const matched = first.items.filter((it: any) => norm(it.Status ?? it.status) === norm(wantStatus)).length;
      if (matched === 0) {
        const msg = `Filter "status=${wantStatus}" was not honoured — the portal returned ${total} merchants of other statuses (unknown status values are ignored, not rejected). Segment aborted.`;
        log(msg, "err");
        broadcast("mf", { type: "error", fatal: true, message: msg });
        return [];
      }
    }

    const pages = Math.max(1, Math.ceil(total / pageSize));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const items: any[] = [...first.items];
    broadcast("mf", { type: "list", loaded: items.length, total });
    // Pages 2..N in a bounded pool. They are independent reads and every row is
    // re-filtered client-side below, so order never mattered — but 125 serial round trips
    // on an 11k segment did.
    //
    // A FAILED page is counted and reported. A short list must read as "we could not load
    // it all", never as a small segment: this run's audit is the basis for writes.
    let pageFails = 0;
    await pool(Math.max(0, pages - 1), bulk ? BULK.listConc : 1, () => cancelFlag, async (k) => {
      const j = await getJson(page, listUrl(k + 2), bulk ? 60000 : undefined);
      if (j && Array.isArray(j.items)) items.push(...j.items);
      else pageFails++;
      broadcast("mf", { type: "list", loaded: items.length, total });
    });
    if (pageFails > 0) {
      log(`⚠ ${pageFails} of ${pages} list page(s) FAILED — this segment is INCOMPLETE `
        + `(${items.length} of ${total} rows loaded). Merchants on those pages were NOT audited and NOT fixed.`, "err");
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const expOf = (it: any) => String(it.Experience ?? it.experience ?? "").trim().toUpperCase();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let kept: any[] = items;
    if (excludeMcp) {
      kept = kept.filter(it => expOf(it) !== "MCP");
      log(`Excluded ${items.length - kept.length} MCP-experience merchants → ${kept.length} non-MCP`, "info");
    }
    if (requireExperience) {
      // The SERVER filter is not trusted. `status=` is silently ignored when unknown (see
      // above) and `experience=` combined with `status=` is not documented to be honoured
      // at all — if it were dropped, "Processing · MCP" would quietly become "every
      // Processing merchant" and a write run would hit BA merchants. Enforce it here too.
      const want = requireExperience.toUpperCase();
      const before = kept.length;
      kept = kept.filter(it => expOf(it) === want);
      const dropped = before - kept.length;
      if (dropped > 0) {
        log(`⚠ The portal did NOT honour "experience=${requireExperience}" — ${dropped} of ${before} returned merchants had a different Experience. Filtered client-side → ${kept.length} kept.`, "warn");
      }
      if (kept.length === 0) {
        const msg = `No ${requireExperience}-experience merchants in this segment (portal returned ${before} rows, none matching). Segment aborted.`;
        log(msg, "err");
        broadcast("mf", { type: "error", fatal: true, message: msg });
        return [];
      }
    }
    // Carry each merchant's STATE out of the list, not just its adID — the priority band is
    // cut from it, and re-fetching a status we already had is how the band would end up
    // "unknown" for everyone.
    const seen = new Set<string>();
    const out: SegmentMerchant[] = [];
    for (const it of kept) {
      const adID = String(it.AdID ?? it.adID ?? "").trim();
      if (!adID || seen.has(adID)) continue;
      seen.add(adID);
      out.push({
        adID,
        state: String(it.Status ?? it.status ?? "").trim(),
        platform: String(it.Platform ?? it.platform ?? "").trim(),
      });
    }
    return out;
  }

  // ── Detection ─────────────────────────────────────────────────────────────────
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async function detect(page: any, m: SegmentMerchant, webhookVerdict: string | undefined, opts: RunOpts, guard: RunGuard): Promise<{ issues: Issue[]; held: HeldStep[]; historyVerified: boolean; error?: string }> {
    const adID = m.adID;
    const issues: Issue[] = [];
    /** Refusals that belong to no issue (a webhook register held by the No-configurations gate). */
    const held: HeldStep[] = [];
    let historyVerified = false;
    try {
      const whMissing   = opts.actions.webhooks && webhookVerdict === "missing";
      const needSummary = opts.actions.brandVoice || opts.actions.onboarding || whMissing;
      const summary  = needSummary ? await getJson(page, SUMMARY_API + encodeURIComponent(adID)) : null;
      // "No configurations found for the advertiser" on the Onboarding tab ⇒ never register
      // webhooks (neither the webhooks fix nor the WebhookRegistration step). Held + reported.
      const noCfg = needSummary ? noConfigGate(summary) : ({ state: "unknown" } as NoConfigGate);
      const webhookHold = (step: string): HeldStep | null =>
        noCfg.state === "found"
          ? { step, code: "no_configurations", reason: `Onboarding tab: "${noCfg.text}" — webhooks are never registered for a merchant with no configuration` }
          : noCfg.state === "unknown"
          ? { step, code: "onboarding_unread", reason: "Onboarding summary could not be read — the No-configurations check is UNKNOWN, so webhooks are not registered" }
          : null;

      // Phase 1a — Webhooks (batched verdict passed in; "missing" ⇒ register, unless held).
      if (whMissing) {
        const h = webhookHold("Webhooks (register)");
        if (h) held.push(h);
        else issues.push({ kind: "webhook", detail: "Webhooks missing → register" });
      }

      // Readiness — fetched once, shared by Brand Voice + Safety (both read it).
      const needReadiness = opts.actions.brandVoice || opts.actions.safety;
      const rd = needReadiness ? await getJson(page, READINESS_API + encodeURIComponent(adID), 15000) : null;

      // Phase 1b — Brand Voice. Missing when readiness says not enabled AND the
      // onboarding brandVoiceConfig step has not succeeded (both signals agree).
      if (opts.actions.brandVoice) {
        const enabled = rd?.isBrandVoiceEnabled === true;
        const step    = summary?.onboardingSummary?.steps?.brandVoiceConfig;
        const stepOk  = step?.success === true;
        if (!enabled && !stepOk) issues.push({ kind: "brandvoice", detail: "Brand Voice missing → retrigger" });
      }

      // Phase 1c — Safety. Two modes:
      //   safetyOnlyNotRun (default) — fire ONLY where the check has never run. A verdict
      //     that already came back (Unsafe / Inconclusive / SkipNoProducts / …) was
      //     evaluated; re-running it is not the gap.
      //   off — any non-Safe verdict, which is what Blocked-on-Safety targets.
      // Report the status + any reason the readiness payload carries so it can be triaged.
      if (opts.actions.safety) {
        const st = String(rd?.safetyCheckStatus ?? "").trim();
        if (opts.safetyOnlyNotRun) {
          // "Safety Check: Not Run" is a NULL safetyCheckStatus (+ null safetyCheckAt) —
          // the portal renders that as "Not Run"; there is no literal "Not Run" value.
          // `rd` must be a real payload: a failed readiness fetch returns null and would
          // otherwise look identical to a never-run check.
          // `safetyRunState` is the one rule — shared with the Safety Check export sheet.
          const sr = safetyRunState(rd?.safetyCheckStatus, !!rd && typeof rd === "object");
          if (sr === "not_run") {
            issues.push({ kind: "safety", detail: "Safety check: Not Run → retrigger" });
          } else if (sr === "unknown") {
            held.push({ step: "Safety Check", code: "readiness_unread",
              reason: "Readiness could not be read — Not Run vs ran is UNKNOWN, so the safety check is not retriggered" });
          }
        } else if (st && st.toLowerCase() !== "safe") {
          const reason = String(
            rd?.safetyCheckReason ?? rd?.safetyReason ?? rd?.safetyCheckDetails ??
            rd?.safetyStatusReason ?? rd?.safetyCheckMessage ?? "",
          ).replace(/\s+/g, " ").trim();
          issues.push({ kind: "safety", detail: `Safety: ${st}${reason ? " — " + reason.slice(0, 200) : ""} → retrigger` });
        }
      }

      // Phase 2 — Onboarding, through THE guardrail.
      //
      // The rollup publishes two lists and they are NOT equivalent:
      //   missingSteps — the step has no row at all. Nothing ran. This is the only kind a
      //                  retrigger can create, and it is the only kind fired here.
      //   failedSteps  — the step ran and broke. It has an error to read and an owner to
      //                  bill; the map is also STICKY across attempts, so a "failure" here
      //                  is routinely a step that has since succeeded. Firing it re-runs the
      //                  same broken thing. Detected, reported, never fired.
      //
      // Every candidate then goes through `stepRetriggerDecision`, which refuses anything
      // already triggered (ledger OR Discussion, at any age), anything outside the selected
      // priority bands, and any enrichment that is merely queued.
      if (opts.actions.onboarding) {
        const rollup = summary?.onboardingOverallStatus;
        const partial = rollup && rollup.isCompletedSuccessfully === false;
        // Read the payload through `analyzeSteps` — the SAME derivation the MCP export and
        // the Step Matrix use — rather than off the raw rollup, so this tool and the
        // "Missing Steps (Action)" sheet cannot disagree about which steps a merchant has.
        const a = analyzeSteps(summary);
        let cands = stepCandidates(a.missingRequired, a.failedSteps.map(s => s.stepName));
        // Webhook registration is handled by the dedicated webhooks fix when enabled —
        // don't double-fire it as an onboarding step.
        if (opts.actions.webhooks) cands = cands.filter(c => c.stepKey !== "WebhookRegistration");
        // …and with the webhooks fix off, the same No-configurations hold covers the step.
        else if (cands.some(c => c.stepKey === "WebhookRegistration")) {
          const h = webhookHold("WebhookRegistration");
          if (h) { held.push(h); cands = cands.filter(c => c.stepKey !== "WebhookRegistration"); }
        }

        // `cands.length`, not "any step that mapped to a key": a merchant whose every
        // missing step is unmappable still has work to show, and dropping it here is how
        // it used to read as clean (see `stepCandidates`).
        if (partial && cands.length) {
          // Hand-fired triggers live in the Discussion, not in our ledger. Read it ONCE per
          // candidate merchant (the pool is small by this point) so "never triggered" is a
          // two-source claim rather than a hopeful one.
          let manual: ManualTrigger[] | undefined;
          if (opts.verifyHistory) {
            const disc = await getJson(page, DISC_API + encodeURIComponent(adID), 20000);
            // A failed fetch is UNKNOWN, not an empty Discussion — leave `manual` undefined
            // and let the decision refuse on `history_unknown`.
            if (Array.isArray(disc?.items ?? disc)) {
              manual = parseManualTriggers(disc?.items ?? disc);
              historyVerified = true;
            }
          }

          const enrichment = enrichmentStateOf(summary);
          const cleared: string[] = [];
          const stepHeld: HeldStep[] = [];

          // EVERY candidate goes through the guardrail, including one with no valid key:
          // `stepRetriggerDecision` names the refusal (`not_retriggerable`) itself, so the
          // reason is never a second copy of the rule written out here.
          // The SAME missing-key list Missing Steps (Action) passes, so both apply G1 alike.
          const missingKeys = cands.filter(c => c.kind === "missing" && c.stepKey).map(c => c.stepKey);
          for (const c of cands) {
            const d = decideStep({ adID, state: m.state, stepKey: c.stepKey, kind: c.kind, opts, guard, manual, enrichment, missingKeys });
            // Two portal names can canonicalise to one key — fire it once.
            if (d.allow) { if (!cleared.includes(c.stepKey)) cleared.push(c.stepKey); }
            else stepHeld.push({ step: (c.stepKey || c.step).slice(0, 80), code: d.code, reason: d.reason });
          }

          if (cleared.length || stepHeld.length) {
            const detail = [
              `Partially onboarded — ${cleared.length} step(s) cleared to fire`,
              cleared.length ? `→ ${cleared.join(", ")}` : "",
              stepHeld.length ? `· ${stepHeld.length} held back (${[...new Set(stepHeld.map(h => h.code))].join(", ")})` : "",
              opts.verifyHistory && !historyVerified ? "· ⚠ Discussion unread — history UNVERIFIED" : "",
            ].filter(Boolean).join(" ");
            issues.push({ kind: "onboarding", detail, stepKeys: cleared, held: stepHeld,
                          recheck: { state: m.state, manual, enrichment, missingKeys } });
          }
        }
      }
    } catch (e) {
      return { issues, held, historyVerified, error: String(e).split("\n")[0].slice(0, 140) };
    }
    return { issues, held, historyVerified };
  }

  /**
   * The live enrichment state, read from the onboarding summary's own step table.
   *
   * This is what stops the sticky rollup from poking a healthy queue: the rollup may still
   * name Enrichment as failed from an earlier attempt while the step itself is Queued right
   * now. The STEP is authoritative for "is it processing?", and a processing enrichment is
   * left alone however loudly the rollup complains.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function enrichmentStateOf(summary: any): EnrichmentState | undefined {
    const steps = summary?.onboardingSummary?.steps;
    if (!steps || typeof steps !== "object") return undefined;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const entries = Object.entries(steps as Record<string, any>).filter(([k]) => ENRICHMENT_STEP_RE.test(k));
    if (entries.length === 0) return { verdict: "Missing", status: "(no enrichment step)", at: "" };
    // Worst-first: a Failed enrichment anywhere in the family is the verdict; otherwise a
    // running one; only an all-complete family reads Completed.
    const statusOf = (v: unknown): string =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      String((v as any)?.status ?? ((v as any)?.success === true ? "Completed" : (v as any)?.success === false ? "Failed" : "")).trim();
    const atOf = (v: unknown): string =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      String((v as any)?.completedAt ?? (v as any)?.updatedAt ?? (v as any)?.startedAt ?? (v as any)?.timestamp ?? "").trim();
    let verdict: EnrichmentVerdict = "Completed";
    let status = "", at = "";
    for (const [, v] of entries) {
      const st = statusOf(v);
      const isFail = /fail|error/i.test(st);
      const isDone = /^(completed|complete|succeeded|success)$/i.test(st);
      const here: EnrichmentVerdict = isFail ? "Failed" : isDone ? "Completed" : !st ? "Missing" : "InProgress";
      const rankOf = (x: EnrichmentVerdict) => ({ Failed: 0, InProgress: 1, Missing: 2, Completed: 3 }[x]);
      if (rankOf(here) < rankOf(verdict)) { verdict = here; status = st; at = atOf(v); }
      else if (!at && here === verdict) { status = status || st; at = atOf(v); }
    }
    return { verdict, status, at };
  }

  /**
   * THE gate, called in exactly two places: once in `detect` (so the dry run shows the truth)
   * and again in `applyFixes` immediately before the POST (so a stale plan cannot slip a
   * write past it). Both calls build the input identically — that is why this helper exists
   * rather than two hand-rolled call sites.
   */
  function decideStep(a: {
    adID: string; state: string; stepKey: string;
    kind: "missing" | "failed";
    opts: RunOpts; guard: RunGuard;
    manual: ManualTrigger[] | undefined;
    enrichment: EnrichmentState | undefined;
    /** Every MISSING key on the merchant — the upstream-first hold (G1). */
    missingKeys?: string[];
  }): RetriggerDecision {
    const ledger = a.guard.lastTriggered(a.adID, stepAction(a.stepKey));
    const forStep = (a.manual ?? []).filter(t => t.step === a.stepKey);
    const mLast = forStep[0]?.at ?? "";
    // Newest wins, and the source is named. An unattributed manual trigger (one naming no
    // step) is deliberately NOT counted here — suppressing the wrong step leaves a merchant
    // waiting on a trigger nobody sent.
    const useManual = Boolean(mLast) && (!ledger.last || Date.parse(mLast) > Date.parse(ledger.last));
    const history: TriggerRecord = {
      last:   useManual ? mLast : ledger.last,
      count:  ledger.count + forStep.length,
      source: !ledger.last && !mLast ? ""
            : ledger.count && forStep.length ? "hub ledger + discussion (manual)"
            : useManual ? "discussion (manual)" : "hub ledger",
      discussionRead: a.manual !== undefined,
      // verifyHistory was asked for but the Discussion could not be read ⇒ UNKNOWN ⇒ no write.
      unreadable: a.opts.verifyHistory && a.manual === undefined,
    };
    return stepRetriggerDecision({
      stepKey: a.stepKey, kind: a.kind, state: a.state,
      priorities: a.opts.priorities, history, enrichment: a.enrichment, missingKeys: a.missingKeys,
    });
  }

  // ── Fix (writes) ────────────────────────────────────────────────────────────
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async function applyFixes(page: any, adID: string, issues: Issue[], ctx: FixCtx): Promise<ActionResult[]> {
    const results: ActionResult[] = [];
    const { guard } = ctx;

    // Guarded retrigger (brandvoice/safety) — Shopify throttle protection:
    // once-per-day write-run gate, 2h/advertiser cooldown, hourly cap, min spacing,
    // and a hard stop on a 429.
    const guardedWrite = async (kind: "brandvoice" | "safety", url: string): Promise<void> => {
      const label = kind === "brandvoice" ? "brand voice" : "safety check";
      if (ctx.dailyBlocked) { results.push({ kind, ok: false, detail: "blocked (daily limit)" }); ctx.deferredDaily++; return; }
      const cd = guard.cooldown(adID, kind);
      if (cd.blocked) {
        results.push({ kind, ok: false, detail: `skipped (cooldown ${guard.config.cooldownHours}h · ${Math.round(cd.minsAgo)}m ago)` });
        ctx.skippedCooldown++; return;
      }
      if (guard.hourlyRemaining() <= 0) {
        results.push({ kind, ok: false, detail: `deferred (hourly cap ${guard.config.hourlyCap}/hr)` });
        ctx.deferredHourly++; return;
      }
      const r = await postJson(page, url, { advertiserId: adID });
      if (r.status === 429) { ctx.throttled = true; results.push({ kind, ok: false, detail: "THROTTLED (429) — paused" }); return; }
      if (r.ok) { guard.record(adID, kind); ctx.submitted++; results.push({ kind, ok: true, detail: `${label} retriggered` }); }
      else results.push({ kind, ok: false, detail: `retrigger failed (${r.json?.error ?? r.status})` });
      await sleep(Math.max(FIX_DELAY, guard.config.minDelayMs));
    };

    for (const issue of issues) {
      if (cancelFlag || ctx.throttled) break;
      try {
        if (issue.kind === "safety")     { await guardedWrite("safety", RETRIGGER_SC); continue; }
        if (issue.kind === "brandvoice") { await guardedWrite("brandvoice", RETRIGGER_BV); continue; }
        if (issue.kind === "webhook") {
          const r = await postJson(page, WEBHOOKS_API, { advertiserIds: [adID], operation: "register", webhookType: "All" });
          if (r.status === 429) { ctx.throttled = true; results.push({ kind: "webhook", ok: false, detail: "THROTTLED (429) — paused" }); break; }
          const one = r.json?.results?.[0];
          const bad = !r.ok || one?.status === "error" || one?.status === "failed";
          if (!bad) guard.record(adID, "webhooks");   // history only — not throttle-capped
          results.push({ kind: "webhook", ok: !bad, detail: bad ? `register failed (${one?.status ?? r.status})` : "webhooks registered" });
        } else if (issue.kind === "onboarding") {
          for (const stepKey of issue.stepKeys ?? []) {
            if (cancelFlag || ctx.throttled) break;
            // SECOND assertion of the same rule, immediately before the write.
            //
            // The audit ran minutes ago against a ledger that has since been appended to —
            // by an earlier merchant in this very run, or by another run. Re-deciding here
            // (not just checking a cooldown) means a step can never be fired twice because
            // a plan went stale between the audit and the POST.
            const rc = issue.recheck;
            const d = decideStep({
              adID, state: rc?.state ?? "", stepKey, kind: "missing", opts: ctx.opts, guard,
              manual: rc?.manual, enrichment: rc?.enrichment, missingKeys: rc?.missingKeys,
            });
            if (!d.allow) {
              results.push({ kind: "onboarding", ok: false, detail: `skipped ${stepKey} — ${d.code}: ${d.reason}` });
              ctx.heldByGuard++;
              if (d.code === "already_triggered") ctx.skippedCooldown++;
              continue;
            }
            const r = await postJson(page, RETRIGGER_ST, { advertiserId: adID, stepKey });
            if (r.status === 429) { ctx.throttled = true; results.push({ kind: "onboarding", ok: false, detail: `THROTTLED (429) on ${stepKey} — paused` }); break; }
            if (r.ok) {
              // Recorded so the NEXT run can see it — unguarded, so it does not consume the
              // brandvoice/safety hourly cap.
              guard.record(adID, stepAction(stepKey));
              // The guardrail only clears a NEVER-triggered step, so this is always the first
              // ever fire — and the decision's own words say on what evidence.
              results.push({ kind: "onboarding", ok: true,
                detail: `retriggered ${stepKey} — first ever${d.unverified ? " (history UNVERIFIED — hub ledger only)" : " (ledger + Discussion both clean)"}` });
            } else {
              results.push({ kind: "onboarding", ok: false, detail: `${stepKey} failed (${r.json?.error ?? r.status})` });
            }
            await sleep(FIX_DELAY);
          }
          continue;
        }
        await sleep(FIX_DELAY);
      } catch (e) {
        results.push({ kind: issue.kind, ok: false, detail: "exception: " + String(e).split("\n")[0].slice(0, 100) });
      }
    }
    return results;
  }

  // ── Webhooks for a pasted list ────────────────────────────────────────────────
  /** `operation:"missing"` over the Shopify ids — the MCP run's own check (`fetchWebhookStatuses`:
   *  one adID per request, retried, 2026-11-30). A failed id is named per id. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async function checkWebhookList(page: any, ids: string[], guard: RunGuard): Promise<WhRow[]> {
    const shopify = ids.filter(isShopifyAd);
    const results: unknown[] = [];
    const failed = new Map<string, string>();
    const wh = await fetchWebhookStatuses(page, shopify, { isCancelled: () => false, log });
    for (const a of shopify) {
      const s = wh.get(a);
      if (s?.raw) results.push(s.raw);
      else failed.set(a, s?.detail ?? "no webhook result");
    }
    const rows = webhookRows(ids, results, failed, a => guard.lastTriggered(a, "webhooks").last);
    // Every reading feeds the Report's "retriggered → resolved" count (retrigger-outcomes.ts).
    try { recordWebhookReadings(rows); } catch (e) { log(`Webhook readings not saved: ${String(e).split("\n")[0]}`, "warn"); }
    return rows;
  }

  function webhookExcel(rows: WhRow[]): Buffer {
    const wb = XLSX.utils.book_new();
    const c = webhookCounts(rows);
    const head = ["Merchant (adID)", "Webhooks", "Detail", "Register", "After Register", "Last Registered (hub ledger)"];
    const ws = XLSX.utils.aoa_to_sheet([head, ...rows.map(r => [
      r.adID, r.verdict, r.detail,
      r.register ? `${r.register.ok ? "OK" : "FAILED"} — ${r.register.detail}` : "not attempted",
      r.after ?? "", r.lastRegistered || "no record",
    ])]);
    ws["!cols"] = [{ wch: 46 }, { wch: 12 }, { wch: 70 }, { wch: 50 }, { wch: 14 }, { wch: 26 }];
    XLSX.utils.book_append_sheet(wb, ws, "Webhooks");
    const s = XLSX.utils.aoa_to_sheet([["Webhooks (pasted list)", ""], ["Checked", rows.length],
      ["Registered", c.registered], ["Missing", c.missing],
      ["UNKNOWN (not readable — never written)", c.unknown], ["Non-Shopify (N/A)", c.na],
      ["Register attempted", rows.filter(r => r.register).length],
      ["Register OK", rows.filter(r => r.register?.ok).length],
      ["Verified registered after", rows.filter(r => r.after === "registered").length]]);
    s["!cols"] = [{ wch: 40 }, { wch: 10 }];
    XLSX.utils.book_append_sheet(wb, s, "Summary");
    return writeXlsx(wb);
  }

  function outcomesExcel(r: OutcomeReport): Buffer {
    const wb = XLSX.utils.book_new();
    const label = { resolved: "Resolved", still_missing: "Still missing", left: "Left the pull (confirm)", not_verified: "NOT verified" } as const;
    const s = XLSX.utils.aoa_to_sheet([
      [`Retrigger outcomes ${r.from} → ${r.to}`, "", "", "", "", "", "", ""],
      ["Resolved = the NEXT RUN that read the merchant no longer has the issue the retrigger targeted (with no run since: webhooks verified registered after it). Left the pull = gone from that dataset — confirm, never counted as resolved. No reading after the trigger = NOT verified.", "", "", "", "", "", "", ""],
      [`Last webhook check: ${r.lastVerifiedAt || "never"}`, "", "", "", "", "", "", ""],
      [],
      ["Day", "Merchants retriggered", "Writes", "Webhooks", "BrandVoice", "Safety", "Resolved", "Still missing", "Left the pull", "NOT verified"],
      ...r.days.map(d => [d.day, d.merchants, d.writes, d.byKind.webhooks ?? 0, d.byKind.brandvoice ?? 0, d.byKind.safety ?? 0,
        d.resolved, d.stillMissing, d.left, d.notVerified]),
      ["TOTAL (unique merchants, judged by their latest retrigger)", r.total.merchants, r.total.writes, "", "", "",
        r.total.resolved, r.total.stillMissing, r.total.left, r.total.notVerified],
    ]);
    s["!cols"] = [{ wch: 14 }, { wch: 22 }, { wch: 8 }, { wch: 10 }, { wch: 11 }, { wch: 8 }, { wch: 10 }, { wch: 13 }, { wch: 13 }];
    XLSX.utils.book_append_sheet(wb, s, "By Day");
    const m = XLSX.utils.aoa_to_sheet([
      ["Day", "Merchant (adID)", "Retriggered", "Last retrigger", "Outcome", "Verdict", "Checked at", "Detail"],
      ...r.merchants.map(x => [x.day, x.adID, x.kinds.join(", "), x.lastTriggered, label[x.outcome], x.verdict || "—", x.verifiedAt || "—", x.detail]),
    ]);
    m["!cols"] = [{ wch: 11 }, { wch: 44 }, { wch: 16 }, { wch: 24 }, { wch: 13 }, { wch: 14 }, { wch: 24 }, { wch: 60 }];
    XLSX.utils.book_append_sheet(wb, m, "Merchants");
    return writeXlsx(wb);
  }

  // ── Orchestration ─────────────────────────────────────────────────────────────
  async function run(opts: RunOpts): Promise<void> {
    const seg = SEGMENTS[opts.segment];
    if (!seg) { broadcast("mf", { type: "error", fatal: true, message: `Unknown segment: ${opts.segment}` }); return; }
    const guard = createRunGuard("merchant-fixer");

    const { page, fatal } = await connectPage();
    if (fatal) { log(fatal, "err"); broadcast("mf", { type: "error", fatal: true, message: fatal }); return; }
    log(`Connected — segment "${seg.label}" (${seg.filter})`, "ok");
    if (opts.actions.safety) {
      log(opts.safetyOnlyNotRun
        ? "Safety scope: ONLY merchants whose safety check has never run (\"Not Run\")"
        : "Safety scope: any non-Safe verdict (Unsafe / Inconclusive / Skip* / Closed* …)", "info");
    }

    // Verify the session is really signed in (not an SSO redirect).
    const probe = await getJson(page, `${BRANDS_API}?page=1&pageSize=1`, 15000);
    if (!probe) { const m = "Session not authenticated — sign in to SemantIQ in the Chrome window, then re-run."; log(m, "err"); broadcast("mf", { type: "error", fatal: true, message: m }); return; }

    if (seg.bulk) {
      log(`Bulk throughput profile: ${BULK.pageSize}/list page · ${BULK.listConc} concurrent pages · `
        + `${BULK.detectConc} concurrent audits · webhooks 1/request × 32 (shared with the MCP run). `
        + `Reads only — no verdict, no write path and no guard limit changes.`, "info");
    }
    const loaded = await loadSegment(page, seg.filter, seg.excludeMcp, seg.requireExperience, seg.bulk);
    if (loaded.length === 0) { const m = "No merchants returned for this segment."; log(m, "warn"); broadcast("mf", { type: "done", summary: emptySummary(seg.label, opts) }); return; }
    log(`Loaded ${loaded.length} merchants in "${seg.label}"`, "ok");

    // ── Priority scope ──────────────────────────────────────────────────────────
    // Default P1-P3 (Live · Merchant Testing · Processing). P4 (Blocked) and P5 (out of
    // scope) are dropped from the run unless explicitly ticked — and they are COUNTED and
    // NAMED on the way out, never silently dropped. An unrecognised state is UNKNOWN: it
    // gets its own line and is likewise not worked.
    log(`Priority scope: ${opts.priorities.map(p => "P" + p).join(", ")}  →  ${priorityBreakdown(loaded.map(m => m.state), opts.priorities)}`, "info");
    const merchants = loaded.filter(m => {
      const b = statePriority(m.state);
      return b.pri !== null && opts.priorities.includes(b.pri);
    });
    const removedByPriority = loaded.length - merchants.length;
    if (removedByPriority > 0) {
      for (const b of [...STATE_BANDS, UNKNOWN_BAND]) {
        if (b.pri !== null && opts.priorities.includes(b.pri)) continue;
        const n = loaded.filter(m => statePriority(m.state).key === b.key).length;
        if (n > 0) log(`  ↳ removed ${n} × ${b.label} — ${b.note}`, "info");
      }
    }
    if (merchants.length === 0) {
      const m = `Every one of the ${loaded.length} merchants in this segment falls outside the selected priorities `
              + `(${opts.priorities.map(p => "P" + p).join(", ")}). Nothing to audit — widen the priority selection to work them.`;
      log(m, "warn");
      broadcast("mf", { type: "done", summary: emptySummary(seg.label, opts) });
      return;
    }
    log(`Working ${merchants.length} merchant(s) after the priority filter (${removedByPriority} removed)`, "ok");

    const adIds = merchants.map(m => m.adID);

    // ── Split (split-run.ts) ────────────────────────────────────────────────────
    // Past SPLIT_SIZE the webhook check + audit run per part of ≤ SPLIT_SIZE and the export
    // is updated after each part — a 13.6k segment no longer reads as a hang with nothing to
    // show. Phase B (writes) is UNCHANGED and runs once, after every part is audited, so the
    // cap, the once-a-day write guard and the guardrail mean exactly what they meant before.
    const parts = splitParts(merchants);
    if (parts.length > 1) log(`${merchants.length} merchants — over ${SPLIT_SIZE}, so audited in ${parts.length} parts; the export is ready after each part. Writes (if any) still happen once, after the last part.`, "info");
    lastSplit = { note: "", unchecked: [] };
    if (parts.length > 1) { lastResults = []; lastSummary = null; }

    const webhookVerdict = new Map<string, string>();
    const results: MerchantResult[] = new Array(merchants.length);
    let done = 0, partLo = 0;
    for (let p = 0; p < parts.length && !cancelFlag; p++) {
    const partHi = partLo + parts[p].length;
    if (parts.length > 1) log(`Part ${p + 1}/${parts.length} — ${parts[p].length} merchant(s)`, "info");

    // The webhook "missing" check up front (Shopify only) — the MCP run's own check
    // (`fetchWebhookStatuses`: one adID per request, retried, 2026-11-30). A merchant whose
    // check failed has no verdict here — never "missing", so nothing is registered on it.
    if (opts.actions.webhooks) {
      const shopify = parts[p].map(m => m.adID).filter(a => a.toLowerCase().includes("myshopify.com"));
      const wh = await fetchWebhookStatuses(page, shopify, {
        isCancelled: () => cancelFlag, log,
        // The phase reported nothing until it was entirely done; on 11k Shopify merchants
        // that is minutes of apparent silence before the audit even starts.
        onProgress: (done, total) => { if (done % 100 === 0 || done === total) broadcast("mf", { type: "list", loaded: done, total, phase: "webhooks" }); },
      });
      for (const [ad, s] of wh) if (s.raw) webhookVerdict.set(ad, s.verdict);
      log(`Webhook check done — ${[...webhookVerdict.values()].filter(v => v === "missing").length} missing (Shopify)`, "info");
    }

    // Phase A — audit all merchants (concurrent).
    let cursor = partLo;
    const worker = async () => {
      while (cursor < partHi && !cancelFlag) {
        const i = cursor++;
        const m = merchants[i];
        const { issues, held, historyVerified, error } = await detect(page, m, webhookVerdict.get(m.adID), opts, guard);
        results[i] = {
          adID: m.adID, state: m.state, platform: platformLabel(m.adID, m.platform),
          pri: priorityTag(m.state), priLabel: statePriority(m.state).label,
          issues, actions: [], capped: false, isNew: guard.isNew(m.adID),
          held: [...held, ...issues.flatMap(x => x.held ?? [])], historyVerified, error,
        };
        done++;
        if (done % 10 === 0 || done === merchants.length) broadcast("mf", { type: "progress", done, total: merchants.length });
      }
    };
    await Promise.all(Array.from({ length: Math.min(seg.bulk ? BULK.detectConc : DETECT_CONC, partHi - partLo) }, worker));
    partLo = partHi;
    if (parts.length > 1) {
      lastResults = results.filter(Boolean);
      lastSplit = { note: chunkNote(p + 1, parts.length, lastResults.length, merchants.length),
                    unchecked: merchants.filter((_, i) => !results[i]).map(m => m.adID) };
      log(lastSplit.note, p + 1 < parts.length ? "warn" : "ok");
      broadcast("mf", { type: "part", part: p + 1, parts: parts.length, checked: lastResults.length, total: merchants.length });
    }
    }

    const withIssues = results.filter(r => r && r.issues.length > 0);
    log(`Audit complete — ${withIssues.length}/${adIds.length} merchants have issues`, withIssues.length ? "warn" : "ok");

    // Guarded write-run? (brand voice / safety = Shopify-throttle-sensitive.) The
    // once-per-day guard applies only when this run would make such a write.
    const guardedRun = !opts.dryRun && (opts.actions.brandVoice || opts.actions.safety);
    const day = guardedRun ? guard.precheckDay(false) : { allowed: true, reason: "", priorToday: 0 };
    if (!day.allowed) log(day.reason, "err");
    const ctx: FixCtx = {
      guard, dryRun: opts.dryRun, opts,
      dailyBlocked: guardedRun && !day.allowed,
      throttled: false, submitted: 0,
      skippedCooldown: 0, deferredHourly: 0, deferredDaily: 0, heldByGuard: 0,
    };

    // Phase B — fix the first `cap` merchants-with-issues (unless dry-run).
    const cap = Math.max(0, opts.cap || DEFAULT_CAP);
    let fixedCount = 0;
    for (let i = 0; i < results.length; i++) {
      const r = results[i];
      if (!r || (r.issues.length === 0 && r.held.length === 0)) continue;
      // Held-only (e.g. webhooks refused on "No configurations found"): reported, never fixed.
      if (r.issues.length === 0) {
        broadcast("mf", {
          type: "merchant", index: i + 1, total: results.length,
          adID: r.adID, state: r.state, platform: r.platform, pri: r.pri, priLabel: r.priLabel,
          issues: [], actions: [], held: r.held, historyVerified: r.historyVerified,
          dryRun: opts.dryRun, capped: false, error: r.error,
        });
        log(`${r.pri} ${r.adID} — nothing fired, held:`, "info");
        for (const h of r.held) log(`      ✖ ${h.step} — ${h.reason}`, "info");
        continue;
      }
      const withinCap = fixedCount < cap;
      if (!withinCap) r.capped = true;
      if (!opts.dryRun && withinCap && !cancelFlag) {
        r.actions = await applyFixes(page, r.adID, r.issues, ctx);
        fixedCount++;
      } else if (withinCap) {
        fixedCount++;   // dry-run: count what WOULD be fixed
      }
      broadcast("mf", {
        type: "merchant", index: i + 1, total: results.length,
        adID: r.adID, state: r.state, platform: r.platform, pri: r.pri, priLabel: r.priLabel,
        issues: r.issues, actions: r.actions, held: r.held, historyVerified: r.historyVerified,
        dryRun: opts.dryRun, capped: r.capped, error: r.error,
      });
      const tag = opts.dryRun ? "would fire" : (r.capped ? "deferred (cap)" : "fired");
      log(`${r.pri} ${r.adID} — ${r.issues.map(x => x.detail).join(" · ")}  [${tag}]`, r.capped ? "warn" : "info");
      // Every refusal is spelled out. A held step that vanished into a count is exactly how
      // the same step got fired again next run.
      for (const h of r.held) log(`      ✖ ${h.step} — ${h.reason}`, "info");
    }

    const guardedKinds = new Set(["brandvoice", "safety"]);
    const newSubmitted = results.filter(
      r => r && r.isNew && r.actions.some(a => a.ok && guardedKinds.has(a.kind)),
    ).length;

    const errored = results.filter(r => r && r.error).length;
    const summary = {
      segment: seg.label, dryRun: opts.dryRun, cap,
      safetyScope: !opts.actions.safety ? "" : opts.safetyOnlyNotRun ? "Not Run only" : "any non-Safe",
      total: adIds.length, withIssues: withIssues.length,
      targeted: Math.min(withIssues.length, cap),
      remaining: Math.max(0, withIssues.length - cap),
      fixedMerchants: opts.dryRun ? 0 : Math.min(withIssues.length, cap),
      byKind: {
        webhook:    withIssues.filter(r => r.issues.some(i => i.kind === "webhook")).length,
        brandvoice: withIssues.filter(r => r.issues.some(i => i.kind === "brandvoice")).length,
        onboarding: withIssues.filter(r => r.issues.some(i => i.kind === "onboarding")).length,
        safety:     withIssues.filter(r => r.issues.some(i => i.kind === "safety")).length,
      },
      actionsOk:   results.reduce((n, r) => n + (r?.actions.filter(a => a.ok).length ?? 0), 0),
      actionsFail: results.reduce((n, r) => n + (r?.actions.filter(a => !a.ok).length ?? 0), 0),
      // Shopify-throttle guard telemetry
      guardedSubmitted: ctx.submitted, newSubmitted,
      skippedCooldown: ctx.skippedCooldown, deferredHourly: ctx.deferredHourly,
      deferredDaily: ctx.deferredDaily, throttled: ctx.throttled, dailyBlocked: ctx.dailyBlocked,
      errored, cancelled: cancelFlag,
      // ── Retrigger guardrail telemetry ──────────────────────────────────────────
      // The scope actually worked, what the priority filter removed (per band, so the
      // count reconciles against the segment), and every step the guardrail refused
      // grouped by the reason it refused. `stepsCleared + heldByCode = every candidate`.
      priorities:  opts.priorities,
      priorityScope: opts.priorities.map(p => "P" + p).join(", "),
      loadedTotal: loaded.length,
      removedByPriority,
      priorityBreakdown: priorityBreakdown(loaded.map(x => x.state), opts.priorities),
      byPriority: Object.fromEntries([...STATE_BANDS, UNKNOWN_BAND].map(b =>
        [b.key, loaded.filter(x => statePriority(x.state).key === b.key).length])),
      verifyHistory: opts.verifyHistory,
      historyUnverified: results.filter(r => r && !r.historyVerified && r.issues.some(i => i.kind === "onboarding")).length,
      stepsCleared: results.reduce((n, r) => n + (r?.issues.reduce((k, i) => k + (i.stepKeys?.length ?? 0), 0) ?? 0), 0),
      stepsHeld:    results.reduce((n, r) => n + (r?.held.length ?? 0), 0),
      heldByCode:   Object.fromEntries(
        [...new Set(results.flatMap(r => (r?.held ?? []).map(h => h.code)))]
          .map(c => [c, results.reduce((n, r) => n + (r?.held.filter(h => h.code === c).length ?? 0), 0)])),
      heldAtWrite:  ctx.heldByGuard,
      // Merchants whose webhooks were NOT registered because the Onboarding tab says
      // "No configurations found for the advertiser" (rows on Held by Guardrail).
      webhookNoConfig: results.filter(r => r?.held.some(h => h.code === "no_configurations")).length,
      enrichmentStallHours: enrichmentStallHours(),
    };

    // Persist EVERY run to the shared Hub run log (tracks each Hub GUI run).
    guard.recordRun({
      dryRun: opts.dryRun, segment: seg.label,
      audited: adIds.length, eligible: withIssues.length,
      submitted: ctx.submitted, newSubmitted,
      skippedCooldown: ctx.skippedCooldown, deferredHourly: ctx.deferredHourly,
      deferredDaily: ctx.deferredDaily, throttled: ctx.throttled,
    });
    lastResults = results.filter(Boolean);
    lastSummary = summary;

    if (cancelFlag) log("Run cancelled.", "warn");
    if (ctx.throttled) log("Run paused on Shopify 429 — remaining merchants were NOT written. Try again later.", "err");

    // The guardrail's own account of the run: what it cleared, and every reason it refused
    // the rest. Reported whether or not anything was written — a dry run is where this is
    // read, and a count with no reason beside it is not an answer.
    log(`Retrigger guardrail — ${summary.stepsCleared} step(s) cleared to fire · ${summary.stepsHeld} held back`
      + `  (scope ${summary.priorityScope} · MISSING + never-triggered only · enrichment stall ${summary.enrichmentStallHours}h)`,
      summary.stepsCleared > 0 ? "warn" : "ok");
    for (const [code, n] of Object.entries(summary.heldByCode)) log(`  ↳ held: ${String(code).replace(/_/g, " ")} — ${n}`, "info");
    if (summary.webhookNoConfig > 0)
      log(`  ⚠ ${summary.webhookNoConfig} merchant(s) show "No configurations found for the advertiser" on the Onboarding tab — webhooks NOT registered (see Held by Guardrail)`, "warn");
    if (summary.historyUnverified > 0) {
      log(`  ⚠ ${summary.historyUnverified} merchant(s) had no readable Discussion — their "never triggered" verdicts are `
        + `SINGLE-SOURCE (hub ledger only, which recorded nothing for onboarding steps before 2026-08-21). Confirm before escalating.`, "warn");
    }
    const guardTail = (ctx.skippedCooldown || ctx.deferredHourly || ctx.deferredDaily)
      ? `  [${ctx.skippedCooldown} cooldown · ${ctx.deferredHourly} hourly-capped · ${ctx.deferredDaily} daily-blocked]` : "";
    log(opts.dryRun
      ? `DRY RUN — would fix ${summary.targeted} of ${withIssues.length} (cap ${cap}, ${summary.remaining} remaining). No writes made.`
      : `Done — fixed ${summary.fixedMerchants} merchant(s): ${summary.actionsOk} action(s) OK · ${summary.actionsFail} failed. ${ctx.submitted} guarded retrigger(s) (${newSubmitted} new).${guardTail} ${summary.remaining} remaining (re-run to continue).`,
      (summary.actionsFail > 0 || ctx.throttled) ? "warn" : "ok");
    broadcast("mf", { type: "done", summary });
  }

  function emptySummary(label: string, opts: RunOpts) {
    return { segment: label, dryRun: opts.dryRun, cap: opts.cap, total: 0, withIssues: 0, targeted: 0, remaining: 0, fixedMerchants: 0, byKind: { webhook: 0, brandvoice: 0, onboarding: 0, safety: 0 }, actionsOk: 0, actionsFail: 0, errored: 0, cancelled: false,
      priorities: opts.priorities, priorityScope: opts.priorities.map(p => "P" + p).join(", "),
      loadedTotal: 0, removedByPriority: 0, priorityBreakdown: "no merchants", byPriority: {},
      verifyHistory: opts.verifyHistory, historyUnverified: 0,
      stepsCleared: 0, stepsHeld: 0, heldByCode: {}, heldAtWrite: 0,
      enrichmentStallHours: enrichmentStallHours() };
  }

  async function handleRoute(
    method:   string,
    pathname: string,
    req:      http.IncomingMessage,
    res:      http.ServerResponse,
  ): Promise<boolean> {
    // ── GET /mf/segments — the selectable segments ─────────────────────────────
    // The dropdown is rendered from this, so a segment cannot exist on the server and be
    // missing from the UI (Merchant Testing was reachable in neither until 2026-09-30).
    if (method === "GET" && pathname === "/mf/segments") {
      jsonRes(res, 200, {
        segments: Object.entries(SEGMENTS).map(([key, sg]) => ({
          key, label: sg.label, bulk: Boolean(sg.bulk),
          excludeMcp: Boolean(sg.excludeMcp), requireExperience: sg.requireExperience ?? "",
          band: MF_SEG_BAND[key] ?? null,
        })),
      });
      return true;
    }

    // ── GET /mf/segment-count?segment=… — PRE-FLIGHT size ──────────────────────
    // The audit phase walks EVERY merchant in the segment — the cap limits writes, not
    // reads — so the size is the run's cost and is worth one request before starting.
    // UPPER BOUND: the portal's count before the client-side excludeMcp / requireExperience
    // re-filter. `null` = unreadable, never 0.
    if (method === "GET" && pathname === "/mf/segment-count") {
      const key = new URL(req.url ?? "/", "http://x").searchParams.get("segment") || "mcp";
      const sg  = SEGMENTS[key];
      if (!sg) { jsonRes(res, 400, { error: `Unknown segment: ${key}` }); return true; }
      const { counts, fatal } = await countBrandFilters([{ key: "0", qs: sg.filter }]);
      const n = fatal ? null : counts["0"] ?? null;
      jsonRes(res, 200, {
        segment: key, label: sg.label, upperBound: n, bulk: Boolean(sg.bulk),
        excludeMcp: Boolean(sg.excludeMcp),
        note: n === null
          ? `UNKNOWN — the count could not be read${fatal ? ` (${fatal})` : ""}. This is not zero.`
          : sg.excludeMcp
            ? "Upper bound: includes MCP-experience rows, which are dropped client-side after loading."
            : "Upper bound: the portal's count for this segment's filter.",
      });
      return true;
    }

    if (method === "POST" && pathname === "/mf/run") {
      if (running) { jsonRes(res, 409, { error: "A run is already in progress" }); return true; }
      let body: Record<string, unknown> = {};
      try { body = (await readBody(req)) as Record<string, unknown>; } catch { /* empty body ok */ }
      const opts: RunOpts = {
        segment: String(body.segment ?? "mcp"),
        dryRun:  body.dryRun !== false,   // default TRUE (safe): must opt out to write
        cap:     Number(body.cap) > 0 ? Number(body.cap) : DEFAULT_CAP,
        actions: {
          webhooks:   (body.actions as { webhooks?: boolean })?.webhooks   !== false,
          brandVoice: (body.actions as { brandVoice?: boolean })?.brandVoice !== false,
          onboarding: (body.actions as { onboarding?: boolean })?.onboarding !== false,
          safety:     (body.actions as { safety?: boolean })?.safety === true,   // opt-in (audit-only)
        },
        safetyOnlyNotRun: body.safetyOnlyNotRun !== false,   // default TRUE — never-run checks only
        // Absent / empty ⇒ P1-P3. P4 and P5 are opt-in, never a default.
        priorities:    parsePriorities(body.priorities),
        verifyHistory: body.verifyHistory !== false,          // default TRUE — the point of the guardrail
      };
      if (!SEGMENTS[opts.segment]) { jsonRes(res, 400, { error: `Unknown segment: ${opts.segment}` }); return true; }

      running = true; cancelFlag = false;
      jsonRes(res, 200, { started: true, segment: SEGMENTS[opts.segment].label, dryRun: opts.dryRun, cap: opts.cap });
      run(opts)
        .catch(e => broadcast("mf", { type: "error", message: String(e).split("\n")[0] }))
        .finally(() => { running = false; });
      return true;
    }

    // ── POST /mf/webhooks/check  { ids }            — read only
    // ── POST /mf/webhooks/register { ids }          — re-check, register `missing` only, re-verify
    // A pasted list, not a segment. The register path RE-READS the verdict right before the
    // write (the list on screen may be minutes old) and fires `missing` only — UNKNOWN is never
    // written. A 429 stops the run; the rest are named "not attempted".
    if (method === "POST" && (pathname === "/mf/webhooks/check" || pathname === "/mf/webhooks/register")) {
      if (running || whBusy) { jsonRes(res, 409, { error: running ? "A Merchant Fixer run is in progress" : "A webhook check is already in progress" }); return true; }
      let body: Record<string, unknown> = {};
      try { body = (await readBody(req)) as Record<string, unknown>; } catch { /* empty body ok */ }
      const { ids, duplicates } = parseAdIdList(Array.isArray(body.ids) ? (body.ids as unknown[]).join("\n") : String(body.ids ?? ""));
      if (ids.length === 0) { jsonRes(res, 400, { error: "No adIDs supplied" }); return true; }
      if (ids.length > 20000) { jsonRes(res, 400, { error: `${ids.length} adIDs — over 20,000; paste a smaller list` }); return true; }
      const write = pathname === "/mf/webhooks/register";
      whBusy = true;
      try {
        const { page, fatal } = await connectPage();
        if (fatal) { jsonRes(res, 502, { error: fatal }); return true; }
        const probe = await getJson(page, `${BRANDS_API}?page=1&pageSize=1`, 15000);
        if (!probe) { jsonRes(res, 401, { error: "Session not authenticated — sign in to SemantIQ in the Chrome window, then retry." }); return true; }
        const guard = createRunGuard("webhook-list");
        log(`Webhooks: checking ${ids.length} pasted adID(s)${duplicates ? ` (${duplicates} duplicate(s) dropped)` : ""}`, "info");
        let rows = await checkWebhookList(page, ids, guard);
        let throttled = false;
        if (write) {
          const plan = registerPlan(rows);
          log(`Webhooks: registering ${plan.fire.length} missing · ${plan.skip.length} not written (registered / N/A / UNKNOWN)`, "info");
          const byAd = new Map(rows.map(r => [r.adID, r]));
          for (const adID of plan.fire) {
            const row = byAd.get(adID)!;
            if (throttled) { row.register = { ok: false, detail: "not attempted — stopped after a 429" }; continue; }
            try {
              // Same No-configurations gate as the segment audit: read the Onboarding tab first.
              const gate = noConfigGate(await getJson(page, SUMMARY_API + encodeURIComponent(adID)));
              if (gate.state !== "clean") {
                row.register = { ok: false, detail: gate.state === "found"
                  ? `NOT registered — Onboarding tab: "${gate.text}"`
                  : "NOT registered — Onboarding summary unreadable (No-configurations check UNKNOWN)" };
                log(`Webhooks: ${adID} held — ${row.register.detail}`, "warn");
                continue;
              }
              const r = await postJson(page, WEBHOOKS_API, { advertiserIds: [adID], operation: "register", webhookType: "All" });
              if (r.status === 429) { throttled = true; row.register = { ok: false, detail: "THROTTLED (429) — run stopped" }; continue; }
              const one = r.json?.results?.[0];
              const bad = !r.ok || one?.status === "error" || one?.status === "failed";
              if (!bad) guard.record(adID, "webhooks");
              row.register = { ok: !bad, detail: bad ? `register failed (${one?.message ?? one?.status ?? `HTTP ${r.status}`})` : "registered" };
            } catch (e) {
              row.register = { ok: false, detail: `register failed (${String(e).split("\n")[0].slice(0, 100)})` };
            }
            await sleep(FIX_DELAY);
          }
          // Verify: a 200 from register is a request, the re-read is the result.
          const tried = rows.filter(r => r.register?.ok).map(r => r.adID);
          if (tried.length) {
            const after = await checkWebhookList(page, tried, guard);
            for (const a of after) { const r = byAd.get(a.adID); if (r) { r.after = a.verdict; r.lastRegistered = a.lastRegistered; } }
          }
          rows = [...byAd.values()];
          if (throttled) log("Webhooks: Shopify throttled (429) — stopped; the rest are marked not attempted", "warn");
        }
        lastWh = rows;
        const counts = webhookCounts(rows);
        log(`Webhooks: ${counts.registered} registered · ${counts.missing} missing · ${counts.unknown} UNKNOWN · ${counts.na} N/A`
          + (write ? ` · register OK ${rows.filter(r => r.register?.ok).length}/${rows.filter(r => r.register).length}` : ""), "ok");
        jsonRes(res, 200, { rows, counts, duplicates, throttled, wrote: write });
      } catch (e) {
        jsonRes(res, 500, { error: String(e).split("\n")[0] });
      } finally { whBusy = false; }
      return true;
    }

    // ── Retrigger outcomes (Report) — how many merchants I fired per day, and how many it fixed.
    // GET  /mf/retrigger-outcomes?days=14         — ledger × stored readings, no portal call
    // POST /mf/retrigger-outcomes/verify {days}   — READ-ONLY re-check of their webhooks now
    // GET  /mf/retrigger-outcomes/export?days=14  — the same, as xlsx for the team
    const outDays = (v: unknown) => Math.max(1, Math.min(120, Number(v) || 14));
    if (method === "GET" && pathname === "/mf/retrigger-outcomes") {
      const days = outDays(new URL(req.url ?? "/", "http://x").searchParams.get("days"));
      jsonRes(res, 200, { ...retriggerOutcomes(loadLedger(), loadVerify(), days, undefined, allIssueSnaps()), merchants: undefined, verifying: whBusy });
      return true;
    }
    if (method === "POST" && pathname === "/mf/retrigger-outcomes/verify") {
      if (running || whBusy) { jsonRes(res, 409, { error: running ? "A Merchant Fixer run is in progress" : "A webhook check is already in progress" }); return true; }
      let body: Record<string, unknown> = {};
      try { body = (await readBody(req)) as Record<string, unknown>; } catch { /* empty body ok */ }
      const days = outDays(body.days);
      const ids = idsToVerify(loadLedger(), days);
      if (!ids.length) { jsonRes(res, 200, { checked: 0, ...retriggerOutcomes(loadLedger(), loadVerify(), days, undefined, allIssueSnaps()), merchants: undefined }); return true; }
      whBusy = true;
      try {
        const { page, fatal } = await connectPage();
        if (fatal) { jsonRes(res, 502, { error: fatal }); return true; }
        if (!await getJson(page, `${BRANDS_API}?page=1&pageSize=1`, 15000)) {
          jsonRes(res, 401, { error: "Session not authenticated — sign in to SemantIQ in the Chrome window, then retry." }); return true;
        }
        log(`Retrigger outcomes: re-checking webhooks of ${ids.length} retriggered merchant(s) (read-only)`, "info");
        const rows = await checkWebhookList(page, ids, createRunGuard("webhook-list"));
        const c = webhookCounts(rows);
        log(`Retrigger outcomes: ${c.registered} registered · ${c.missing} missing · ${c.unknown} UNKNOWN`, "ok");
        jsonRes(res, 200, { checked: ids.length, ...retriggerOutcomes(loadLedger(), loadVerify(), days, undefined, allIssueSnaps()), merchants: undefined });
      } catch (e) {
        jsonRes(res, 500, { error: String(e).split("\n")[0] });
      } finally { whBusy = false; }
      return true;
    }
    if (method === "GET" && pathname === "/mf/retrigger-outcomes/export") {
      const days = outDays(new URL(req.url ?? "/", "http://x").searchParams.get("days"));
      const buf = outcomesExcel(retriggerOutcomes(loadLedger(), loadVerify(), days, undefined, allIssueSnaps()));
      res.writeHead(200, {
        "Content-Type":        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename="${new Date().toISOString().slice(0, 10)}_Retrigger-Outcomes.xlsx"`,
        "Content-Length":      buf.length,
      });
      res.end(buf);
      return true;
    }

    if (method === "GET" && pathname === "/mf/webhooks/export") {
      if (!lastWh.length) { jsonRes(res, 404, { error: "No webhook check to export — run a check first" }); return true; }
      const now = new Date();
      const fn  = `${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}${now.getFullYear()}_Webhooks.xlsx`;
      const buf = webhookExcel(lastWh);
      res.writeHead(200, {
        "Content-Type":        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename="${fn}"`,
        "Content-Length":      buf.length,
      });
      res.end(buf);
      return true;
    }

    if (method === "POST" && pathname === "/mf/cancel") {
      cancelFlag = true;
      jsonRes(res, 200, { cancelled: true });
      return true;
    }

    // GET /mf/export — Excel of the last audit/fix run (adds a "New" column +
    // "New Only" sheet + a Run Log of every tracked Hub run).
    if (method === "GET" && pathname === "/mf/export") {
      if (lastResults.length === 0) { jsonRes(res, 404, { error: "No results to export — run an audit first" }); return true; }
      const now = new Date();
      const fn  = `${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}${now.getFullYear()}_Merchant_Fixer.xlsx`;
      const buf = buildMfExcel(lastResults, lastSummary, lastSplit.note.startsWith("PARTIAL") ? lastSplit : undefined);
      res.writeHead(200, {
        "Content-Type":        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename="${fn}"`,
        "Content-Length":      buf.length,
      });
      res.end(buf);
      return true;
    }

    return false;
  }

  return { handleRoute };
}
