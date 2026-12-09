/**
 * tools/modules/discussion-scraper.ts  (ns = "ds")
 *
 * SemantIQ Discussion Scraper
 *
 * Accepts a CSV/XLSX upload, auto-detects the adID column, then connects to
 * an already-open Chrome instance via CDP (localhost:9222) and scrapes each
 * brand's Discussion tab on the portal to determine:
 *   - Whether mcp_to_ba_upgrade_processor was triggered
 *   - If not, what text in the discussion might explain the stuck email
 *
 * Routes:
 *   POST /ds/upload   — upload CSV/XLSX, detect adIDs, return preview
 *   POST /ds/run      — start scraping (brands list in body, or from last upload)
 *   POST /ds/cancel   — cancel in-progress run
 *   GET  /ds/export   — download Excel of last completed run
 *
 * SSE events (ns = "ds"):
 *   { type:"log",      text, cls }
 *   { type:"row",      index, total, brand, mcp, status, processors, reason }
 *   { type:"done",     stats }
 *   { type:"error",    message }
 *   { type:"cancelled" }
 */

import * as http from "http";
import * as cp   from "child_process";
import * as fs   from "fs";
import * as os   from "os";
import * as path from "path";
import * as XLSX from "xlsx";
import { BroadcastFn, jsonRes, writeXlsx } from "./shared";
import { statePriority } from "./retrigger-policy";
import { CdpTab } from "./cdp-raw";
import { PORTAL_BASE, PORTAL_HOST } from "./portal-host";

// ── Constants ─────────────────────────────────────────────────────────────────

const BASE       = PORTAL_BASE;
const PORTAL_URL = `${BASE}/portal/brands`;
const DISC_API   = `${BASE}/api/brands/discussion?advertiserId=`;
const BRANDS_API = `${BASE}/api/brands`;

const CDP_URL = "http://localhost:9222";

const AD_ID_CANDIDATES = [
  "adid", "adID", "Ad ID", "advertiserid", "Advertiser ID", "AdvertiserId",
  "shop", "shopdomain", "Shop Domain", "ShopDomain", "brand", "Brand",
  "store", "Store", "domain", "Domain", "myshopify",
];

// ── Types ─────────────────────────────────────────────────────────────────────

interface DiscItem {
  id:        number;
  text:      string;
  user:      string;
  timestamp: string;
  type:      "comment" | "status_change";
}

export interface DsRow {
  brand:       string;
  mcp:         "Yes" | "No" | "Error";
  category:    string;
  goLive:      string;  // "Email sent: go_live" timestamp, or ""
  agentReady:  string;  // "Email sent: agent_ready" timestamp, or ""
  baReady:     string;  // "Notification Sent: ba_ready" timestamp, or ""
  processors:  string;
  reason:      string;
  context:     string;
  stateTimeline: string;  // "From→To (when)" for every status_change, oldest-first
  mtEnteredAt:   string;  // when the brand entered "Merchant Testing" (last entry), or ""
  mtDwell:       string;  // how long it stayed there — "2d 4h (current)" / "5h 12m → Flighting"
  blockState:    string;  // the P4 block it last entered — "Blocked on Merchant" / "never blocked"
  blockedAt:     string;  // when it entered that block
  unblockedAt:   string;  // when it came back OUT — the Blocked→Shipped timestamp, or "still blocked"
  blockedDwell:  string;  // "3d 4h (still blocked)" / "5h 12m → Shipped"
  blockedReason: string;  // WHY — "No JS" / "ProductIngestion (WooCommerce credentials not found…)"
  revertCount:     number | string;  // EVERY fall into a block; "unknown" if not read
  regressionCount: number | string;  // …of which had reached P1/P2 first — the worklist
  lastRevertAt:  string;  // newest reversion timestamp
  lastRevert:    string;  // "Shipped→Blocked on Merchant [regression] — No JS"
  reversionList: Reversion[];  // every reversion — the State Reversions sheet, one row each
}

// ── Module state ──────────────────────────────────────────────────────────────

let dsRunning    = false;
let dsCancelFlag = false;
let dsResults:   DsRow[] = [];
let dsBrands:    string[] = [];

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

function findAdIdKey(headers: string[]): string {
  const normCandidates = AD_ID_CANDIDATES.map(norm);
  for (const h of headers) {
    if (normCandidates.includes(norm(h))) return h;
  }
  return headers[0] ?? "";
}

function fmtTs(isoTs: string): string {
  try {
    const dt = new Date(isoTs);
    const m  = dt.getMonth() + 1;
    const d  = dt.getDate();
    const y  = dt.getFullYear();
    const h  = dt.getHours() % 12 || 12;
    const mi = String(dt.getMinutes()).padStart(2, "0");
    const s  = String(dt.getSeconds()).padStart(2, "0");
    const ap = dt.getHours() < 12 ? "AM" : "PM";
    return `${m}/${d}/${y}, ${h}:${mi}:${s} ${ap}`;
  } catch {
    return isoTs;
  }
}

/** Compact timestamp for the state timeline: "M/D h:mmAM". "" if unparseable. */
function fmtShort(isoTs: string): string {
  const dt = new Date(isoTs);
  if (isNaN(dt.getTime())) return "";
  const h  = dt.getHours() % 12 || 12;
  const mi = String(dt.getMinutes()).padStart(2, "0");
  const ap = dt.getHours() < 12 ? "AM" : "PM";
  return `${dt.getMonth() + 1}/${dt.getDate()} ${h}:${mi}${ap}`;
}

export interface StateChange {
  from:   string;
  to:     string;
  via:    string;
  /** The em-dash explanation the portal appends — "No JS", "ProductIngestion (…)". */
  reason: string;
  user:   string;
  ts:     string;
}

/**
 * Structured status-change events from a Discussion, oldest-first. The API tags these
 * as `type:"status_change"`, and the portal writes the SAME event four ways:
 *
 *   Status changed from "Processing" to "Merchant Testing" (via rai_callback)
 *   Status changed from "Processing" to "Merchant Testing" (rai_callback_received)
 *   Status changed from ReadyForMerchant to MerchantTesting                  ← unquoted, no trigger
 *   Status changed from "Shipped" to "Blocked on Merchant" — ProductIngestion (…)
 *
 * The fourth form is the one that matters and the one that used to be LOST. The old
 * pattern anchored the destination state to end-of-string, so anything trailing an
 * em-dash reason failed to match and the event was dropped by the `.filter` below —
 * silently, with no count anywhere. Every interesting transition carries a reason
 * ("— No JS", "— ProductIngestion (WooCommerce credentials not found…)", "— Unsafe"),
 * so a merchant's Discussion would show the exits from Blocked on Merchant while
 * every entry into it was invisible. That is not a narrower timeline; it is a false one.
 *
 * Parsed positionally instead: find `from X to Y` wherever it sits, then read whatever
 * follows as the trigger and/or the reason. The reason is NEVER stripped as if it were
 * a trigger — "— ProductIngestion (WooCommerce credentials not found for advertiser)"
 * ends in a paren and used to be read as `via`.
 */
export function parseStatusChanges(items: DiscItem[]): StateChange[] {
  return [...(items ?? [])]
    .filter(it => it?.type === "status_change")
    .reverse()                                   // API is newest-first → chronological
    .map(it => {
      const raw = String(it.text ?? "");
      // Quoted form first; the portal also writes bare CamelCase states with no quotes.
      const m = /from\s+"([^"]*)"\s+to\s+"([^"]*)"/i.exec(raw)
             ?? /from\s+([A-Za-z][A-Za-z ]*?)\s+to\s+([A-Za-z][A-Za-z ]*?)\s*$/i.exec(raw);
      if (!m) return { from: "", to: "", via: "", reason: "", user: String(it.user ?? ""), ts: String(it.timestamp ?? "") };

      let tail = raw.slice(m.index + m[0].length).trim();
      // "(via flighting_sync)" / "(rai_callback_received)" — only when it leads the tail.
      const paren = /^\(([^)]*)\)/.exec(tail);
      const via   = paren ? paren[1].replace(/^via\s+/i, "").trim() : "";
      if (paren) tail = tail.slice(paren[0].length).trim();
      // "— No JS" / "— ProductIngestion (…)". Em/en dash only: a plain hyphen appears
      // INSIDE reasons ("Enrichment Stage 2: Completed - Sanity Passed").
      const dash   = /^[—–]\s*([\s\S]+)$/.exec(tail);
      const reason = dash ? dash[1].trim() : "";

      return {
        from: m[1].trim(),
        to:   m[2].trim(),
        via,
        reason,
        user: String(it.user ?? ""),
        ts:   String(it.timestamp ?? ""),
      };
    })
    .filter(sc => sc.to);                         // drop anything unparseable
}

/** Human duration from ms: "2d 4h" / "5h 12m" / "34m" / "0m". "" if invalid. */
export function formatDuration(ms: number): string {
  if (!isFinite(ms) || ms < 0) return "";
  const mins = Math.floor(ms / 60000);
  const d = Math.floor(mins / 1440);
  const h = Math.floor((mins % 1440) / 60);
  const m = mins % 60;
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

export interface MtStay {
  enteredAt:  string;   // ISO ts of the transition INTO Merchant Testing
  via:        string;   // trigger, e.g. "rai_callback_received"
  leftAt:     string;   // ISO ts of the next transition out (or "" if still there)
  toState:    string;   // state it moved to (or "" if still there)
  durationMs: number;   // enteredAt → (leftAt | now)
  ongoing:    boolean;  // true = still in Merchant Testing
}

const isMerchantTesting = (s: string) => norm(s) === "merchanttesting";
/** A `brand_data_sql_sync` / `flighting_sync` reconciliation, not a real move. `via`
 *  is "flighting_sync" for both the Shipped↔Merchant-Testing bounce directions. */
const isSyncVia = (via: string) => /sync/i.test(via);

/**
 * The brand's stay in "Merchant Testing":
 *  - entered = the FIRST *genuine* transition into Merchant Testing (rai_callback /
 *    manual / bulk) — `flighting_sync` / `brand_data_sql_sync` re-entries are ignored
 *    (a merchant that already Shipped and got flipped back is reconciliation noise,
 *    not a fresh testing cycle).
 *  - still there = the most recent status change still lands on Merchant Testing →
 *    dwell runs to `nowMs`; otherwise dwell runs to the final departure FROM Merchant
 *    Testing (last MT→non-MT transition), so sync bounces in between don't end it.
 * Returns null if it never genuinely entered.
 */
export function merchantTestingStay(changes: StateChange[], nowMs: number = Date.now()): MtStay | null {
  const entry = changes.find(c => isMerchantTesting(c.to) && !isSyncVia(c.via));   // earliest genuine entry
  if (!entry) return null;
  const enteredMs = new Date(entry.ts).getTime();
  if (isNaN(enteredMs)) return null;

  // Current state = destination of the newest status change (sync flips included, so
  // a sync bounce back to Merchant Testing still reads as "currently in testing").
  const last = changes[changes.length - 1];
  if (last && isMerchantTesting(last.to)) {
    return { enteredAt: entry.ts, via: entry.via, leftAt: "", toState: "", durationMs: nowMs - enteredMs, ongoing: true };
  }

  // Left Merchant Testing — anchor the end at the final MT→non-MT transition.
  let leftAt = "", toState = "", leftMs = nowMs;
  for (let i = changes.length - 1; i >= 0; i--) {
    const c = changes[i];
    if (isMerchantTesting(c.from) && !isMerchantTesting(c.to)) {
      const t = new Date(c.ts).getTime();
      if (!isNaN(t)) { leftAt = c.ts; toState = c.to; leftMs = t; break; }
    }
  }
  return { enteredAt: entry.ts, via: entry.via, leftAt, toState, durationMs: leftMs - enteredMs, ongoing: false };
}

/** "2d 4h (current)" while still in Merchant Testing, else "5h 12m → Flighting". "" if never entered. */
export function formatMtDwell(stay: MtStay | null): string {
  if (!stay) return "";
  const dur = formatDuration(stay.durationMs) || "0m";
  return stay.ongoing ? `${dur} (current)` : `${dur}${stay.toState ? ` → ${stay.toState}` : ""}`;
}

// ── Blocked-on-* episodes and reversions ──────────────────────────────────────
//
// The Discussion is the ONLY place a state transition carries a timestamp — the
// portal's list payload has just the *current* status, so "when did this merchant
// come back out of Blocked on Merchant, and when did it fall back in" cannot be
// answered anywhere else.
//
// What counts as "blocked" and what counts as "progressed" is NOT re-declared here:
// both go through `statePriority()`, the single definition of the bands, so this
// module cannot drift from the retrigger scope (one rule, two surfaces).

/** P4 — Blocked on Merchant · Blocked on Safety. */
const isBlockedState = (s: string): boolean => statePriority(s).key === "p4";

/**
 * Every fall into a block is KEPT and classified (see `reversionKind`) rather than
 * filtered: on a live sample of 80 blocked merchants only 1 came straight from P1/P2,
 * so a regression-only list reads as "nothing happened" while 2,844 merchants sit
 * blocked. The distinction is named on the row instead of deciding what to show.
 */

export interface BlockedStay {
  blockState:  string;   // the P4 state it is (or was) in — "Blocked on Merchant"
  fromState:   string;   // what it was immediately before the block
  enteredAt:   string;   // ISO ts of the transition INTO the block
  via:         string;   // trigger, e.g. "manual" / "rai_callback_received"
  reason:      string;   // WHY — "No JS" / "ProductIngestion (WooCommerce credentials not found…)"
  unblockedAt: string;   // ISO ts of the transition back OUT ("" = still blocked)
  toState:     string;   // where it went — "Shipped" ("" = still blocked)
  durationMs:  number;   // enteredAt → (unblockedAt | now). NaN = a ts could not be read
  ongoing:     boolean;  // true = still blocked
  blockedBy:   string;   // who moved it IN — "operator" / a processor name ("" = not stated)
  unblockedBy: string;   // who moved it OUT ("" = still blocked / not stated)
  unblockVia:  string;   // trigger on the way out — "tests_finished_pass"
}

/**
 * The merchant's LAST blocked episode — the one ops is working.
 *
 *  - entered = the most recent genuine transition from a non-blocked state INTO a P4
 *    state. `flighting_sync` / `brand_data_sql_sync` flips are reconciliation noise
 *    and never open an episode (same rule as `merchantTestingStay`).
 *  - a Blocked-on-Merchant→Blocked-on-Safety hop does not end the episode; it only
 *    updates which block it is sitting in.
 *  - left = the first transition out of a blocked state after that. None ⇒ still
 *    blocked and the dwell runs to `nowMs`.
 *
 * Returns null when the merchant has never been blocked — which is NOT the same as
 * "blocked for 0m", and the caller must render it as its own answer.
 */
export function blockedStay(changes: StateChange[], nowMs: number = Date.now()): BlockedStay | null {
  return stateStay(changes, isBlockedState, nowMs);
}

/**
 * The LAST stay in the states `isState` names — `blockedStay`'s rule for any state set
 * (2026-11-12: Bug Fixing reads its entry / mover / dwell with it). Sync flips never open a
 * stay; a hop between two member states continues it. null = never entered (NOT "0m").
 */
export function stateStay(changes: StateChange[], isState: (s: string) => boolean, nowMs: number = Date.now()): BlockedStay | null {
  const list = changes ?? [];
  let i = -1;
  for (let k = list.length - 1; k >= 0; k--) {
    const c = list[k];
    if (isState(c.to) && !isState(c.from) && !isSyncVia(c.via)) { i = k; break; }
  }
  if (i < 0) return null;

  const entry     = list[i];
  const enteredMs = new Date(entry.ts).getTime();
  let blockState  = entry.to;

  for (let k = i + 1; k < list.length; k++) {
    const c = list[k];
    if (isState(c.to)) { blockState = c.to; continue; }   // member → member, still in
    if (isState(c.from)) {
      const leftMs = new Date(c.ts).getTime();
      return {
        blockState, fromState: entry.from, enteredAt: entry.ts, via: entry.via, reason: entry.reason,
        unblockedAt: c.ts, toState: c.to, durationMs: leftMs - enteredMs, ongoing: false,
        blockedBy: entry.user, unblockedBy: c.user, unblockVia: c.via,
      };
    }
  }
  return {
    blockState, fromState: entry.from, enteredAt: entry.ts, via: entry.via, reason: entry.reason,
    unblockedAt: "", toState: "", durationMs: nowMs - enteredMs, ongoing: true,
    blockedBy: entry.user, unblockedBy: "", unblockVia: "",
  };
}

export interface Reversion { at: string; from: string; to: string; via: string; reason: string; user: string; kind: ReversionKind; }

/**
 * Not every fall into a block is the same event, and collapsing them loses the one
 * ops actually chases. Named on the row rather than filtered out (§8: worst first,
 * and the ordering is stated).
 */
export type ReversionKind = "regression" | "demotion" | "pre-onboarding";

export const REVERSION_KIND_ORDER: ReversionKind[] = ["regression", "demotion", "pre-onboarding"];

/** P1/P2 fell back = regression · P3 = demotion mid-onboarding · anything else = never progressed. */
function reversionKind(from: string): ReversionKind {
  const p = statePriority(from).pri;
  if (p !== null && p <= 2) return "regression";
  if (p === 3)              return "demotion";
  return "pre-onboarding";
}

/**
 * Every REGRESSION — a progressed merchant (P1/P2) falling back into a P4 block —
 * oldest-first. A sync bounce is not a reversion, and neither is a first block out
 * of Processing; both would report a regression that never happened.
 */
export function reversions(changes: StateChange[]): Reversion[] {
  return (changes ?? [])
    .filter(c => isBlockedState(c.to) && !isBlockedState(c.from) && !isSyncVia(c.via))
    .map(c => ({ at: c.ts, from: c.from, to: c.to, via: c.via, reason: c.reason, user: c.user, kind: reversionKind(c.from) }));
}

/** Only the true regressions — a merchant that had reached P1/P2 and fell back. */
export const regressions = (revs: Reversion[]): Reversion[] => revs.filter(r => r.kind === "regression");

/** A timestamp, or the reason it is not one. Never silently blank. */
function tsOrUnknown(iso: string): string {
  if (!iso) return "unknown — no timestamp";
  const t = new Date(iso).getTime();
  return isNaN(t) ? "unknown — timestamp unreadable" : fmtTs(iso);
}

/** "3d 4h (still blocked)" / "5h 12m → Shipped" / the reason there is no number. */
export function formatBlockedDwell(stay: BlockedStay | null): string {
  if (!stay) return "n/a — never blocked";
  const dur = formatDuration(stay.durationMs);
  if (!dur) return "unknown — timestamp unreadable";
  return stay.ongoing ? `${dur} (still blocked)` : `${dur} → ${stay.toState || "?"}`;
}

export type BlockedCells = Pick<DsRow, "blockState" | "blockedAt" | "unblockedAt" | "blockedDwell" | "blockedReason">;

/** The five block columns. "Never blocked" and "not read" are different answers. */
export function blockedCells(stay: BlockedStay | null, read: boolean = true): BlockedCells {
  if (!read) return {
    blockState: "unknown — Discussion not read", blockedAt: "unknown",
    unblockedAt: "unknown", blockedDwell: "unknown — Discussion not read",
    blockedReason: "unknown — Discussion not read",
  };
  if (!stay) return {
    blockState: "never blocked", blockedAt: "n/a — never blocked",
    unblockedAt: "n/a — never blocked", blockedDwell: "n/a — never blocked",
    blockedReason: "n/a — never blocked",
  };
  return {
    blockState:   stay.blockState,
    blockedAt:    tsOrUnknown(stay.enteredAt),
    unblockedAt:  stay.ongoing ? "still blocked" : tsOrUnknown(stay.unblockedAt),
    blockedDwell: formatBlockedDwell(stay),
    // The portal states the reason two ways; neither is guaranteed, so say which is missing.
    blockedReason: stay.reason || (stay.via ? `(no reason given; via ${stay.via})` : "none stated"),
  };
}

export type ReversionCells = Pick<DsRow, "revertCount" | "regressionCount" | "lastRevertAt" | "lastRevert">;

/**
 * The reversion columns. Two counts, because they answer different questions:
 * `revertCount` is every fall into a block; `regressionCount` is only the ones that
 * had already reached P1/P2 — the worklist. An unread Discussion is UNKNOWN in both,
 * never a count of 0.
 */
export function reversionCells(revs: Reversion[], read: boolean = true): ReversionCells {
  if (!read) return {
    revertCount: "unknown", regressionCount: "unknown", lastRevertAt: "unknown",
    lastRevert: "unknown — Discussion not read",
  };
  if (!revs.length) return {
    revertCount: 0, regressionCount: 0, lastRevertAt: "n/a — never blocked",
    lastRevert: "n/a — never blocked",
  };
  const last = revs[revs.length - 1];
  return {
    revertCount:     revs.length,
    regressionCount: regressions(revs).length,
    lastRevertAt:    tsOrUnknown(last.at),
    lastRevert:      `${last.from || "?"}→${last.to} [${last.kind}]`
                   + (last.via ? ` (via ${last.via})` : "")
                   + (last.reason ? ` — ${last.reason}` : ""),
  };
}

/**
 * A row for a brand whose Discussion could not be read. Every derived column says
 * UNKNOWN in words — an unread Discussion is not a clean slate, and a 0 in the
 * reversion count would read as "never reverted".
 */
function errorRow(brand: string, err: string): DsRow {
  return {
    brand, mcp: "Error", category: "Error", goLive: "", agentReady: "", baReady: "",
    processors: "", reason: err, context: "", stateTimeline: "", mtEnteredAt: "", mtDwell: "",
    ...blockedCells(null, false), ...reversionCells([], false), reversionList: [],
  };
}

/** Render the state changes as "From→To (M/D h:mmAM)" segments joined by "  |  ". */
export function formatStateTimeline(changes: StateChange[]): string {
  return changes
    .map(c => `${c.from || "?"}→${c.to}${c.ts && fmtShort(c.ts) ? ` (${fmtShort(c.ts)})` : ""}`)
    .join("  |  ");
}

function goLiveSentAt(items: DiscItem[]): string {
  for (const item of [...items].reverse()) {
    if (item.user === "email_sent_notification_processor" &&
        item.text.toLowerCase().includes("go_live") && item.timestamp) {
      return fmtTs(item.timestamp);
    }
  }
  return "";
}

function agentReadySentAt(items: DiscItem[]): string {
  for (const item of [...items].reverse()) {
    if (item.user === "email_sent_notification_processor" &&
        item.text.toLowerCase().includes("agent_ready") && item.timestamp) {
      return fmtTs(item.timestamp);
    }
  }
  return "";
}

function baReadySentAt(items: DiscItem[]): string {
  for (const item of [...items].reverse()) {
    if (item.user === "notification_service" &&
        item.text.toLowerCase().includes("ba_ready") && item.timestamp) {
      return fmtTs(item.timestamp);
    }
  }
  return "";
}

/**
 * Derive category from structured API items (newest-first array).
 */
function deriveCategory(items: DiscItem[]): { mcp: "Yes" | "No"; category: string; reason: string } {
  if (!items.length) {
    return { mcp: "No", category: "No Activity Found", reason: "Discussion is empty — no entries found." };
  }

  const uniqueUsers   = new Set(items.map(it => it.user));
  const hasMcp        = uniqueUsers.has("mcp_to_ba_upgrade_processor");
  const hasEmailSent  = uniqueUsers.has("email_sent_notification_processor");

  // Status changes in chronological order (items are newest-first)
  const statusChanges = items.filter(it => it.type === "status_change").reverse();
  const currentStatus = (() => {
    if (!statusChanges.length) return "";
    const m = statusChanges[statusChanges.length - 1].text.match(/to "([^"]+)"/);
    return m ? m[1] : "";
  })();

  const wasUninstalled = items.some(
    it => it.type === "status_change" && /merchant uninstalled/i.test(it.text),
  );
  const wasReinstalled = items.some(it => /reinstall_check/i.test(it.text));

  // Unique processors list (preserving first-seen order, oldest-first = reversed)
  const seen = new Set<string>();
  const processors: string[] = [];
  for (const it of [...items].reverse()) {
    if (it.user && !seen.has(it.user)) { seen.add(it.user); processors.push(it.user); }
  }

  const scTimeline = statusChanges.map(it => it.text).join(" | ");

  if (hasMcp) {
    return { mcp: "Yes", category: "MCP Triggered",
      reason: `mcp_to_ba_upgrade_processor was triggered. Current status: "${currentStatus}".` };
  }

  if (hasEmailSent && wasUninstalled && wasReinstalled) {
    return { mcp: "No", category: "Sent → Uninstalled → Reinstalled, No Re-trigger",
      reason: `Email sent (email_sent_notification_processor), then merchant uninstalled, then reinstalled via reinstall_check. ` +
              `mcp_to_ba_upgrade_processor was NOT re-triggered. Current status: "${currentStatus}".` };
  }

  if (hasEmailSent && wasUninstalled && !wasReinstalled) {
    return { mcp: "No", category: "Sent → Uninstalled (No Reinstall)",
      reason: `Email sent, then merchant uninstalled. No reinstall detected. Current status: "${currentStatus}".` };
  }

  if (hasEmailSent && !wasUninstalled) {
    const hasBulkChange = statusChanges.some(it => /bulk_status_change/i.test(it.text));
    if (hasBulkChange) {
      return { mcp: "No", category: "go_live Sent → Bulk Status Change (No MCP)",
        reason: `go_live email was sent (email_sent_notification_processor), then brand was manually moved ` +
                `to Merchant Testing via bulk_status_change, bypassing mcp_to_ba_upgrade_processor. ` +
                `Current status: "${currentStatus}".` };
    }
    if (["Merchant Testing", "Flighting", "Shipped"].includes(currentStatus)) {
      return { mcp: "No", category: `go_live Sent → ${currentStatus} (No MCP)`,
        reason: `go_live email was sent (email_sent_notification_processor). Brand reached "${currentStatus}" ` +
                `but mcp_to_ba_upgrade_processor was never triggered.` };
    }
    const sentBy = processors.filter(p => p.includes("email_sent"));
    return { mcp: "No", category: `go_live Sent, No MCP (Status: ${currentStatus || "?"})`,
      reason: `Email sent by: ${sentBy.join(", ")}. mcp_to_ba_upgrade_processor not triggered. Current status: "${currentStatus}".` };
  }

  if (wasUninstalled && wasReinstalled && !hasEmailSent) {
    return { mcp: "No", category: "Reinstalled, No Email Sent",
      reason: `Merchant reinstalled (reinstall_check) but no email was ever sent. Current status: "${currentStatus}".` };
  }

  if (wasUninstalled && !wasReinstalled) {
    return { mcp: "No", category: "App Uninstalled",
      reason: `Merchant uninstalled and has not reinstalled. Current status: "${currentStatus}".` };
  }

  if (processors.length > 0) {
    const hasTestsPass  = statusChanges.some(it => /tests_finished_pass/i.test(it.text));
    const hasBulkChange = statusChanges.some(it => /bulk_status_change/i.test(it.text));
    if (hasTestsPass && hasBulkChange) {
      return { mcp: "No", category: "Tests Passed → Bulk Status Change (No Email)",
        reason: `Tests passed (tests_finished_pass) but no email was ever sent. ` +
                `Brand was manually moved via bulk_status_change. Current status: "${currentStatus}".` };
    }
    if (hasTestsPass) {
      return { mcp: "No", category: "Tests Passed, No Email Sent",
        reason: `Tests passed (tests_finished_pass) but no email_sent_notification_processor found — ` +
                `email was never sent. Current status: "${currentStatus}".` };
    }
    if (hasBulkChange) {
      return { mcp: "No", category: "Bulk Status Change Only (No Email, No MCP)",
        reason: `Brand was manually moved via bulk_status_change. No email sent and MCP not triggered. ` +
                `Current status: "${currentStatus}".` };
    }
    return { mcp: "No", category: `Automation Only, No Email/MCP (Status: ${currentStatus || "?"})`,
      reason: `Processors fired but no email sent and no MCP triggered. ` +
              `Processors: ${processors.slice(0, 5).join(", ")}. Current status: "${currentStatus}".` };
  }

  return { mcp: "No", category: "No Activity Found",
    reason: `No recognizable automation in discussion. Current status: "${currentStatus}".` };
}

function parseCsvOrXlsx(buf: Buffer): { headers: string[]; rows: Record<string, string>[] } {
  const wb = XLSX.read(buf, { type: "buffer" });
  const ws = wb.Sheets[wb.SheetNames[0]];
  const rows = XLSX.utils.sheet_to_json<Record<string, string>>(ws, { defval: "" });
  return { headers: rows.length ? Object.keys(rows[0]) : [], rows };
}

// ── Scraper core ──────────────────────────────────────────────────────────────

async function runScraper(
  brands:    string[],
  broadcast: BroadcastFn,
): Promise<void> {
  const log = (text: string, cls: "ok" | "err" | "info" | "warn" = "info") =>
    broadcast("ds", { type: "log", text, cls });

  // Use `any` for Playwright types to avoid version-mismatch TS errors
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let pw: any;
  try { pw = require("playwright-core"); } catch {
    try { pw = require("@playwright/test"); } catch (e) {
      throw new Error("Playwright not available: " + String(e));
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let browser: any = null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let page: any    = null;

  const connect = async () => {
    browser = await pw.chromium.connectOverCDP(CDP_URL);
    const ctx = browser.contexts()[0];
    // Reuse the tab Chrome opened at launch; only create a new one if none exist
    page = ctx.pages()[0] ?? await ctx.newPage();
    if (page.url() === "about:blank" || !page.url().includes(PORTAL_HOST)) {
      await page.goto(PORTAL_URL, { timeout: 15000, waitUntil: "domcontentloaded" });
      await page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => {});
    }
    log("Connected to Chrome (session ready)", "ok");
  };

  try {
    await connect();
  } catch (e) {
    const msg = String(e).split("\n")[0].slice(0, 200);
    log(`Cannot connect to Chrome: ${msg}`, "err");
    log("Start Chrome with --remote-debugging-port=9222 and try again", "warn");
    broadcast("ds", { type: "error", message: "Chrome not reachable on port 9222" });
    return;
  }

  const fetchDiscussion = async (brand: string): Promise<DiscItem[]> => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const resp: any = await page.request.fetch(DISC_API + brand, { timeout: 15000 });
    if (resp.status() === 200) return resp.json() as Promise<DiscItem[]>;
    if (resp.status() === 404) return [];
    throw new Error(`API ${resp.status()} for ${brand}`);
  };

  const results: DsRow[] = [];
  const total = brands.length;

  for (let i = 0; i < brands.length; i++) {
    if (dsCancelFlag) {
      log("Run cancelled by user", "warn");
      broadcast("ds", { type: "cancelled" });
      break;
    }

    const brand = brands[i];
    log(`[${i + 1}/${total}] ${brand}`);

    // Reconnect if page dropped
    try {
      if (!page || page.isClosed()) throw new Error("page closed");
    } catch {
      try {
        log("Page closed — reconnecting…", "warn");
        await connect();
      } catch (e) {
        const err = String(e).split("\n")[0].slice(0, 120);
        log(`Reconnect failed: ${err}`, "err");
        const row = errorRow(brand, err);
        results.push(row);
        broadcast("ds", { type: "row", index: i + 1, total, ...row });
        continue;
      }
    }

    try {
      const items = await fetchDiscussion(brand);
      const { mcp, category, reason } = deriveCategory(items);
      const goLive     = goLiveSentAt(items);
      const agentReady = agentReadySentAt(items);
      const baReady    = baReadySentAt(items);

      // Build processors list (unique users, chronological order)
      const seen = new Set<string>();
      const procs: string[] = [];
      for (const it of [...items].reverse()) {
        if (it.user && !seen.has(it.user)) { seen.add(it.user); procs.push(it.user); }
      }

      // Raw verbose timeline (context) + clean From→To (when) state timeline
      const timeline = items
        .filter(it => it.type === "status_change")
        .reverse()
        .map(it => it.text)
        .join(" | ");
      const changes       = parseStatusChanges(items);
      const stateTimeline = formatStateTimeline(changes);
      const mt            = merchantTestingStay(changes);
      const blocked       = blockedStay(changes);
      const revs          = reversions(changes);

      const row: DsRow = {
        brand,
        mcp,
        category,
        goLive,
        agentReady,
        baReady,
        processors: procs.length > 0 ? procs.join(", ") : "none",
        reason,
        context:    timeline.slice(0, 500) || "none",
        stateTimeline: stateTimeline || "none",
        mtEnteredAt:   mt ? fmtTs(mt.enteredAt) : "",
        mtDwell:       formatMtDwell(mt),
        ...blockedCells(blocked),
        ...reversionCells(revs),
        reversionList: revs,
      };
      results.push(row);
      broadcast("ds", { type: "row", index: i + 1, total, ...row });
      log(`  [${category}]`, mcp === "Yes" ? "ok" : "warn");

    } catch (e) {
      const err = String(e).split("\n")[0].slice(0, 120);
      log(`  ERROR: ${err}`, "err");
      const row = errorRow(brand, err);
      results.push(row);
      broadcast("ds", { type: "row", index: i + 1, total, ...row });
    }
  }

  dsResults = results;

  const stats = {
    total,
    mcp:    results.filter(r => r.mcp === "Yes").length,
    noMcp:  results.filter(r => r.mcp === "No").length,
    errors: results.filter(r => r.mcp === "Error").length,
  };

  log(`Done — ${stats.mcp} MCP  |  ${stats.noMcp} No MCP  |  ${stats.errors} Errors`, "ok");
  broadcast("ds", { type: "done", stats });
}

// ── Excel builder ─────────────────────────────────────────────────────────────

export function buildDsExcel(results: DsRow[]): Buffer {
  const wb = XLSX.utils.book_new();

  // ── Sheet 1: All results ───────────────────────────────────────────────────
  const fields: (keyof DsRow)[] = ["brand", "mcp", "category", "stateTimeline", "mtEnteredAt", "mtDwell",
    "blockState", "blockedAt", "unblockedAt", "blockedDwell", "blockedReason",
    "revertCount", "regressionCount", "lastRevertAt", "lastRevert",
    "goLive", "agentReady", "baReady", "processors", "reason", "context"];
  const headers = ["Brand", "MCP", "Category", "State Timeline", "Merchant Testing Since", "Time in Merchant Testing",
    "Block State", "Blocked Since", "Unblocked At", "Time Blocked", "Why Blocked",
    "Blocks (all)", "…of which regressions", "Last Blocked At", "Last Block Event",
    "Email Sent (go_live)", "Email Sent (agent_ready)", "BA Ready Notif.", "Processors Found", "Root Cause / Reason", "Processor Context"];

  const aoa = [
    headers,
    ...results.map(r => fields.map(f => r[f])),
  ];
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  ws["!cols"] = [{ wch: 45 }, { wch: 6 }, { wch: 28 }, { wch: 70 }, { wch: 24 }, { wch: 24 },
    { wch: 26 }, { wch: 24 }, { wch: 24 }, { wch: 24 }, { wch: 55 },
    { wch: 12 }, { wch: 20 }, { wch: 24 }, { wch: 60 },
    { wch: 22 }, { wch: 22 }, { wch: 22 }, { wch: 45 }, { wch: 70 }, { wch: 80 }];
  XLSX.utils.book_append_sheet(wb, ws, "All Results");

  // ── Sheet 2: No MCP only (the stuck ones) ─────────────────────────────────
  const noMcpRows = results.filter(r => r.mcp === "No");
  const ws2 = XLSX.utils.aoa_to_sheet([
    headers,
    ...noMcpRows.map(r => fields.map(f => r[f])),
  ]);
  ws2["!cols"] = ws["!cols"] as XLSX.ColInfo[];
  XLSX.utils.book_append_sheet(wb, ws2, "Stuck (No MCP)");


  // ── Sheet 3: State Reversions ─────────────────────────────────────────────
  // One row per fall into a P4 block, with its timestamp and the portal's own reason.
  // Written even when EMPTY, so "no rows" reads as *nothing was blocked*, not *the
  // scan never ran*.
  //
  // Every event is LISTED and CLASSIFIED rather than filtered (§8: worst first, and
  // the ordering is stated). Filtering to regressions only was measured against 80
  // live blocked merchants and showed 1 row — a sheet that reads "nothing happened"
  // while 2,844 merchants sit blocked is worse than no sheet.
  //   regression     — had reached Shipped / Flighting / Merchant Testing (P1/P2)
  //   demotion       — was mid-onboarding in Processing (P3)
  //   pre-onboarding — never progressed (Waitlisted · Pending Analysis · Bug Fixing …)
  const kindRank = (k: ReversionKind) => REVERSION_KIND_ORDER.indexOf(k);
  const revHeaders = ["Brand", "Kind", "#", "Blocked From", "Blocked Into", "When", "Why (portal)", "Via", "By",
                      "Block State (now)", "Blocked Since", "Unblocked At", "Time Blocked", "Blocks (all)", "…regressions"];
  const revRows: (string | number)[][] = [];
  for (const r of results) {
    (r.reversionList ?? []).forEach((rv, idx) => {
      revRows.push([
        r.brand, rv.kind, idx + 1, rv.from || "?", rv.to, fmtTs(rv.at),
        rv.reason || (rv.via ? `(no reason given; via ${rv.via})` : "none stated"), rv.via || "—", rv.user || "—",
        r.blockState, r.blockedAt, r.unblockedAt, r.blockedDwell, r.revertCount, r.regressionCount,
      ]);
    });
  }
  // Worst first: regression → demotion → pre-onboarding, then newest event first.
  revRows.sort((a, b) =>
    kindRank(a[1] as ReversionKind) - kindRank(b[1] as ReversionKind) ||
    String(b[5]).localeCompare(String(a[5])));

  const byKind = (k: ReversionKind) => revRows.filter(x => x[1] === k).length;
  const blockedBrands = results.filter(r => (r.reversionList ?? []).length > 0).length;
  const blockedNoEvent = results.filter(
    r => (r.reversionList ?? []).length === 0 && r.blockState !== "never blocked" && !/^unknown/.test(r.blockState),
  ).length;
  const notRead = results.filter(r => /^unknown/.test(r.blockState)).length;

  const ws3 = XLSX.utils.aoa_to_sheet([
    revHeaders,
    ...revRows,
    [],
    [`${revRows.length} block event(s) across ${blockedBrands} brand(s) — ${byKind("regression")} regression, ${byKind("demotion")} demotion, ${byKind("pre-onboarding")} pre-onboarding.`],
    [`Kind = the band the merchant was in BEFORE the block. "regression" (was Shipped / Flighting / Merchant Testing) is the worklist; the other two are listed so a count is never silently dropped.`],
    [`A flighting_sync / brand_data_sql_sync flip into a block is reconciliation noise, NOT a block event, and is excluded. The exit back out is never filtered — a merchant is routinely un-blocked by flighting_sync.`],
    [`${blockedNoEvent} brand(s) show a block state with no parseable transition — see All Results → Block State. Their Discussion recorded no status_change for it.`],
    [`${notRead} brand(s) had an unreadable Discussion — UNKNOWN, not "never blocked". They are on All Results with the reason.`],
  ]);
  ws3["!cols"] = [{ wch: 45 }, { wch: 16 }, { wch: 4 }, { wch: 20 }, { wch: 22 }, { wch: 24 }, { wch: 60 }, { wch: 26 }, { wch: 30 },
                  { wch: 26 }, { wch: 24 }, { wch: 24 }, { wch: 24 }, { wch: 12 }, { wch: 14 }];
  XLSX.utils.book_append_sheet(wb, ws3, "State Reversions");

  // ── Sheet 4: Category breakdown ────────────────────────────────────────────
  const categoryCounts: Record<string, number> = {};
  for (const r of results) {
    categoryCounts[r.category] = (categoryCounts[r.category] ?? 0) + 1;
  }
  const now     = new Date();
  const dateStr = `${String(now.getMonth() + 1).padStart(2,"0")}${String(now.getDate()).padStart(2,"0")}${now.getFullYear()}`;
  const mcp     = results.filter(r => r.mcp === "Yes").length;
  const noMcp   = results.filter(r => r.mcp === "No").length;
  const errors  = results.filter(r => r.mcp === "Error").length;

  const ws4 = XLSX.utils.aoa_to_sheet([
    ["SemantIQ Discussion Scraper — Summary"],
    ["Generated", dateStr],
    [],
    ["Total brands",   results.length],
    ["MCP triggered",  mcp],
    ["No MCP (stuck)", noMcp],
    ["Errors",         errors],
    [],
    ["Root Cause Category", "Count"],
    ...Object.entries(categoryCounts).sort((a, b) => b[1] - a[1]).map(([k, v]) => [k, v]),
  ]);
  ws4["!cols"] = [{ wch: 40 }, { wch: 10 }];
  XLSX.utils.book_append_sheet(wb, ws4, "Summary");

  return writeXlsx(wb);
}

// ── Realtime brand list (Ready for Merchant, optional Self Serve) ─────────────
// Pages /api/brands?status=Ready for Merchant[&batch=Self Serve] over the
// authenticated CDP session — same rule as the MCP live load.
async function fetchRfmBrands(
  selfServe: boolean,
  broadcast: BroadcastFn,
): Promise<{ brands: string[]; fatal?: string }> {
  const log = (text: string, cls: "ok" | "err" | "info" | "warn" = "info") =>
    broadcast("ds", { type: "log", text, cls });

  // Raw CDP into the signed-in portal tab — Playwright's connectOverCDP hangs on this
  // Chrome's Gemini targets (cdp-raw.ts), which is how Load Live came back with nothing.
  let tab: CdpTab;
  try {
    tab = await CdpTab.attachOrOpen(PORTAL_HOST, PORTAL_URL);
    if (tab.owned) {   // a fresh tab: let the SPA establish its session first
      for (let i = 0; i < 30; i++) {
        if (await tab.eval<boolean>(`document.readyState === "complete"`).catch(() => false)) break;
        await new Promise(r => setTimeout(r, 500));
      }
    }
    log("Connected to authenticated Chrome session (port 9222)", "ok");
  } catch (e) {
    const msg = "Authentication/Debugging Port Connection Failed";
    log(`${msg}: ${String(e).split("\n")[0].slice(0, 160)}`, "err");
    broadcast("ds", { type: "error", message: msg });
    return { brands: [], fatal: msg };
  }
  try {

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const getJson = (url: string): Promise<any | null> => tab.fetchJson(url);

  const PAGE_SIZE = 100;
  const filter = `status=${encodeURIComponent("Ready for Merchant")}${selfServe ? `&batch=${encodeURIComponent("Self Serve")}` : ""}`;
  const listUrl = (p: number) => `${BRANDS_API}?${filter}&page=${p}&pageSize=${PAGE_SIZE}`;

  const first = await getJson(listUrl(1));
  if (!first || !Array.isArray(first.items)) {
    const msg = "Brand list fetch failed — sign in to SemanticIQ in the Chrome window, then re-run.";
    log(msg, "err");
    broadcast("ds", { type: "error", message: msg });
    return { brands: [], fatal: msg };
  }
  const totalCount = Number(first.totalCount) || first.items.length;
  const pages = Math.max(1, Math.ceil(totalCount / PAGE_SIZE));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const items: any[] = [...first.items];
  broadcast("ds", { type: "live_list", loaded: items.length, total: totalCount });
  const failedPages: number[] = [];
  for (let p = 2; p <= pages; p++) {
    const j = await getJson(listUrl(p));
    if (j && Array.isArray(j.items)) items.push(...j.items); else failedPages.push(p);
    broadcast("ds", { type: "live_list", loaded: items.length, total: totalCount });
  }
  // §6: a filter the portal did not understand answers 200 with the whole fleet — re-assert.
  const norm2 = (s: unknown) => String(s ?? "").replace(/\s+/g, "").toLowerCase();
  const kept = items.filter(it => norm2(it.Status ?? it.status) === "readyformerchant"
    && (!selfServe || norm2(it.Batch ?? it.batch) === "selfserve"));
  if (kept.length < items.length) log(`Dropped ${items.length - kept.length} row(s) outside Ready for Merchant${selfServe ? " / Self Serve" : ""} — the portal ignored part of the filter`, "warn");
  const brands = [...new Set(kept.map(it => String(it.AdID ?? it.adID ?? "").trim()).filter(Boolean))];
  if (failedPages.length) log(`INCOMPLETE: ${failedPages.length} page(s) failed (${failedPages.join(", ")}) — ${brands.length} of ${totalCount} loaded`, "err");
  log(`Loaded ${brands.length} of ${totalCount} Ready for Merchant brands${selfServe ? " (Self Serve)" : ""}`, brands.length === totalCount ? "ok" : "warn");
  return { brands };
  } finally { await tab.close(); }
}

// ── Module factory ────────────────────────────────────────────────────────────

export function createDsModule(broadcast: BroadcastFn) {

  async function handleRoute(
    method:   string,
    pathname: string,
    req:      http.IncomingMessage,
    res:      http.ServerResponse,
  ): Promise<boolean> {

    // POST /ds/upload — parse CSV/XLSX, detect adID column, return brand list.
    // ?selfServe=1 filters to rows whose Batch column == "Self Serve".
    if (method === "POST" && pathname === "/ds/upload") {
      try {
        const selfServe = /[?&]selfServe=1(\b|&|$)/.test(req.url ?? "");
        const buf = await readBodyBuffer(req);
        const { headers, rows } = parseCsvOrXlsx(buf);
        if (rows.length === 0) { jsonRes(res, 400, { error: "File has no data rows" }); return true; }

        const adIdKey  = findAdIdKey(headers);
        const batchKey = headers.find(h => norm(h) === "batch") ?? "";
        const total    = rows.length;
        const selfServeCount = batchKey
          ? rows.filter(r => norm(String(r[batchKey] ?? "")) === "selfserve").length
          : 0;

        const used = (selfServe && batchKey)
          ? rows.filter(r => norm(String(r[batchKey] ?? "")) === "selfserve")
          : rows;

        const brands = used
          .map(r => String(r[adIdKey] ?? "").trim())
          .filter(Boolean);

        dsBrands = brands;
        jsonRes(res, 200, {
          headers, adIdKey, batchKey, brands, count: brands.length,
          total, selfServeCount,
          hasBatchCol:  !!batchKey,
          selfServeOnly: selfServe && !!batchKey,
        });
      } catch (e) {
        jsonRes(res, 400, { error: String(e instanceof Error ? e.message : e) });
      }
      return true;
    }

    // POST /ds/live — pull Ready-for-Merchant brands live from the API.
    // ?selfServe=1 adds the Self Serve batch filter. Sets dsBrands (the scraper
    // then runs over them, same as an uploaded list).
    if (method === "POST" && pathname === "/ds/live") {
      if (dsRunning) { jsonRes(res, 409, { error: "Run already in progress" }); return true; }
      const selfServe = /[?&]selfServe=1(\b|&|$)/.test(req.url ?? "");
      jsonRes(res, 200, { started: true });

      fetchRfmBrands(selfServe, broadcast)
        .then(({ brands, fatal }) => {
          if (fatal) return;   // error already broadcast
          dsBrands = brands;
          broadcast("ds", { type: "live_done", brands, count: brands.length, selfServe });
        })
        .catch(e => broadcast("ds", { type: "error", message: String(e).split("\n")[0] }));
      return true;
    }

    // POST /ds/run — start scraping
    if (method === "POST" && pathname === "/ds/run") {
      if (dsRunning) { jsonRes(res, 409, { error: "Run already in progress" }); return true; }

      let brands = dsBrands;
      try {
        const body = await new Promise<unknown>((resolve, reject) => {
          const chunks: Buffer[] = [];
          req.on("data", c => chunks.push(c as Buffer));
          req.on("end",  () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString())); } catch { resolve({}); }});
          req.on("error", reject);
        }) as { brands?: string[] };
        if (body.brands && Array.isArray(body.brands)) brands = body.brands;
      } catch { /* use dsBrands */ }

      if (brands.length === 0) { jsonRes(res, 400, { error: "No brands to scan" }); return true; }

      dsRunning    = true;
      dsCancelFlag = false;
      dsResults    = [];
      jsonRes(res, 200, { started: true, count: brands.length });

      runScraper(brands, broadcast)
        .catch(e => broadcast("ds", { type: "error", message: String(e).split("\n")[0] }))
        .finally(() => { dsRunning = false; });
      return true;
    }

    // POST /ds/cancel
    if (method === "POST" && pathname === "/ds/cancel") {
      dsCancelFlag = true;
      jsonRes(res, 200, { cancelled: true });
      return true;
    }

    // GET /ds/export — return Excel
    if (method === "GET" && pathname === "/ds/export") {
      if (dsResults.length === 0) { jsonRes(res, 404, { error: "No results to export" }); return true; }
      const now = new Date();
      const fn  = `${String(now.getMonth()+1).padStart(2,"0")}${String(now.getDate()).padStart(2,"0")}${now.getFullYear()}_SemantIQ_Discussion.xlsx`;
      const buf = buildDsExcel(dsResults);
      res.writeHead(200, {
        "Content-Type":        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename="${fn}"`,
        "Content-Length":      buf.length,
      });
      res.end(buf);
      return true;
    }

    // GET /ds/status
    if (method === "GET" && pathname === "/ds/status") {
      jsonRes(res, 200, { running: dsRunning, count: dsResults.length });
      return true;
    }

    // GET /ds/check-cdp — returns { ready: bool }
    if (method === "GET" && pathname === "/ds/check-cdp") {
      const ready = await new Promise<boolean>(resolve => {
        http.get("http://localhost:9222/json/version", r => {
          resolve(r.statusCode === 200);
          r.resume();
        }).on("error", () => resolve(false));
      });
      jsonRes(res, 200, { ready });
      return true;
    }

    // POST /ds/launch-chrome — open Chrome with --remote-debugging-port=9222
    if (method === "POST" && pathname === "/ds/launch-chrome") {
      // Check if CDP is already available
      const cdpReady = await new Promise<boolean>(resolve => {
        http.get("http://localhost:9222/json/version", r => {
          resolve(r.statusCode === 200);
          r.resume();
        }).on("error", () => resolve(false));
      });

      if (cdpReady) {
        jsonRes(res, 200, { launched: false, reason: "already_running" });
        return true;
      }

      const chromePaths = [
        "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
        "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
        "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
        "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
      ];

      // Dedicated profile dir so this instance is separate from the user's running Chrome
      const debugProfileDir = path.join(os.tmpdir(), "chrome-debug-rfm");

      let launched = false;
      for (const chromePath of chromePaths) {
        if (fs.existsSync(chromePath)) {
          cp.spawn(chromePath, [
            "--remote-debugging-port=9222",
            `--user-data-dir=${debugProfileDir}`,
            PORTAL_URL,
          ], {
            detached: true,
            stdio: "ignore",
            windowsHide: false,
          }).unref();
          launched = true;
          break;
        }
      }

      if (!launched) {
        cp.exec(
          `start chrome "--remote-debugging-port=9222" "--user-data-dir=${debugProfileDir}" "${PORTAL_URL}"`,
          { windowsHide: false },
        );
        launched = true;
      }

      jsonRes(res, 200, { launched });
      return true;
    }

    return false;
  }

  return { handleRoute };
}
