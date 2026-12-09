/**
 * tools/modules/issue-tracker.ts
 *
 * "Did my retrigger work?" — judged by the NEXT RUN (2026-11-11, ops): "if there is a
 * missing / failed step, a Product Index or ProductIngestion block, or a webhook issue, then
 * after I retrigger I want to see it GONE on the next run. If the merchant no longer appears
 * in the export, I expect I retriggered or it resolved."
 *
 * Every finished, complete live run writes one snapshot per dataset:
 *
 *   tools/data/issue-snapshots/<dataset-slug>/<ts>.json   IssueSnap
 *
 * and the run is diffed against the PREVIOUS run of the SAME dataset (§7f: a baseline about
 * another population is no baseline). Each (merchant, issue) of the previous run lands in
 * exactly one bucket:
 *
 *   RESOLVED       — merchant read this run, the issue is gone
 *   STILL THERE    — the same issue again
 *   LEFT SCOPE     — still in the pull, no longer in scope (state moved) — confirm
 *   LEFT THE PULL  — not in the pull at all (upgraded / moved state) — confirm, never "resolved"
 *   UNKNOWN        — in scope but its payload was not read this run (§0: never resolved) —
 *                    or the issue's CATEGORY was not read for it (webhook check skipped /
 *                    timed out: `unreadCats`)
 *
 * plus NEW — an issue this run that the previous run did not have on a merchant it READ.
 * Every row says whether it was retriggered BETWEEN the two runs — the hub ledger and the
 * merchant's own Discussion ("… triggered manually"), matched to the issue's step.
 */

import * as fs   from "fs";
import * as path from "path";
import type { PiRow } from "./product-index";
import {
  verifiedFailedSteps, isFullyOnboarded, isMerchantBlocked, merchantIngestLabel, FLEET_WIDE_MISSING_PCT, isNotTestable, webhookRead,
} from "./product-index";
import { toStepKey, type LedgerEntry } from "./retrigger-guard";

const ROOT = path.join(__dirname, "..", "data", "issue-snapshots");
const KEEP = 40;   // snapshots kept per dataset

export const ISSUE_CATS = ["Missing Step", "Failed Step", "Product Index", "Merchant-Side Ingestion", "Webhook", "Enrichment", "Test"] as const;
/** What a snapshot written before `cats` existed tracked — "Test" arrived 2026-11-12. */
const CATS_V1: readonly string[] = ISSUE_CATS.filter(c => c !== "Test");
export type IssueCat = typeof ISSUE_CATS[number];

export interface IssueSnap {
  ts: string;
  dataset: string;
  population: string;
  /** adID → state, every merchant in the pull (in scope or not). */
  pulled: Record<string, string>;
  /** In-scope adIDs whose onboarding payload was READ — only these can be judged. */
  read: string[];
  /** In-scope adIDs that were NOT read (no PiRow / unreadable) — UNKNOWN. */
  unread: string[];
  /** adID → issue keys `<cat>|<detail>`; a read merchant with no issue has no key. */
  issues: Record<string, string[]>;
  /** The categories this snapshot tracked. Absent = an older snapshot (CATS_V1): a category it
   *  did not track is no baseline for NEW. */
  cats?: string[];
  /** adID → categories NOT read for that (otherwise read) merchant this run — e.g. Webhook
   *  when the check was skipped / timed out. An issue in such a category is UNKNOWN, never
   *  RESOLVED, and is no baseline for NEW. Absent = an older snapshot (every category read). */
  unreadCats?: Record<string, string[]>;
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "dataset";
const dirOf = (dataset: string, root = ROOT) => path.join(root, slug(dataset));
export const issueKey = (cat: IssueCat, detail: string) => `${cat}|${detail}`;
export const splitKey = (k: string): { cat: IssueCat; detail: string } => {
  const i = k.indexOf("|");
  return { cat: k.slice(0, i) as IssueCat, detail: k.slice(i + 1) };
};

// ── What counts as an issue ───────────────────────────────────────────────────

/**
 * Rollup missing-step names MISSING for ≥ FLEET_WIDE_MISSING_PCT of the read merchants — a
 * stale expectation (§4b), not anybody's issue. Computed over THIS vocabulary (the portal's
 * rollup names), which is not `stepGaps`' EXPECTED_STEPS labels.
 */
export function fleetWideRollupMissing(rows: PiRow[]): Set<string> {
  const read = rows.filter(r => Array.isArray(r.missingRequired));
  const n = new Map<string, number>();
  for (const r of read) for (const s of new Set(r.missingRequired)) n.set(s, (n.get(s) ?? 0) + 1);
  const out = new Set<string>();
  if (read.length < 20) return out;   // too few to call anything fleet-wide
  for (const [s, c] of n) if (c / read.length >= FLEET_WIDE_MISSING_PCT) out.add(s);
  return out;
}

/** Issue keys for one READ merchant. Mirrors the sheets' gates: Fully Onboarded makes
 *  onboarding errors stale (§4), verified-FALSE failures do not count (§3), enrichment
 *  Missing is by design (§4) — only enrichment FAILED is an issue. */
export function issueKeysOf(r: PiRow, fleetWide: ReadonlySet<string>, jsDisabled = false): string[] {
  const out = new Set<string>();
  // A test that RAN and failed. JS disabled never ran (§2); Not Run is never Test Failed.
  if (r.testStatus === "fail" && !r.testUnavailable && !jsDisabled && !isNotTestable(r)) out.add(issueKey("Test", "failed"));
  if (r.verdict === "failed")      out.add(issueKey("Product Index", "failed"));
  if (r.verdict === "not_reached") out.add(issueKey("Product Index", "not reached — ingestion blocked"));
  if (isMerchantBlocked(r))        out.add(issueKey("Merchant-Side Ingestion", merchantIngestLabel(r) || "blocked"));
  if (r.webhookVerdict === "missing") out.add(issueKey("Webhook", "missing"));
  if (/fail/i.test(r.readinessEnrichmentStatus ?? "")) out.add(issueKey("Enrichment", "Failed"));
  if (!isFullyOnboarded(r)) {
    for (const s of verifiedFailedSteps(r)) if (s.verified !== "stale") out.add(issueKey("Failed Step", s.stepName));
    for (const m of r.missingRequired ?? []) {
      if (fleetWide.has(m) || /^enrichment/i.test(m.replace(/\s/g, ""))) continue;
      out.add(issueKey("Missing Step", m));
    }
  }
  return [...out].sort();
}

const isRead = (r: PiRow | undefined) => !!r && r.verdict !== "unknown" && r.verdict !== "fetch_error";

/** Build this run's snapshot. `inScope` = the export's in-scope adIDs; `pulled` = every adID → state. */
export function buildIssueSnap(
  dataset: string, population: string, pulled: Record<string, string>, inScope: string[], pi: PiRow[], ts = new Date().toISOString(),
  /** The portal's IsJSEnabled=false merchants (`jsDisabledReason` needs the export row). */
  jsDisabled: ReadonlySet<string> = new Set(),
): IssueSnap {
  const byAd = new Map(pi.map(r => [r.adID, r]));
  const fw = fleetWideRollupMissing(inScope.map(a => byAd.get(a)).filter(isRead) as PiRow[]);
  const read: string[] = [], unread: string[] = [];
  const issues: Record<string, string[]> = {};
  const unreadCats: Record<string, string[]> = {};
  for (const ad of new Set(inScope)) {
    const r = byAd.get(ad);
    if (!isRead(r)) { unread.push(ad); continue; }
    read.push(ad);
    const k = issueKeysOf(r!, fw, jsDisabled.has(ad));
    if (k.length) issues[ad] = k;
    if (!webhookRead(r)) unreadCats[ad] = ["Webhook"];
  }
  return { ts, dataset, population, pulled, read, unread, issues, cats: [...ISSUE_CATS], unreadCats };
}

// ── Store ─────────────────────────────────────────────────────────────────────

export function writeIssueSnap(s: IssueSnap, root = ROOT): void {
  const d = dirOf(s.dataset, root);
  fs.mkdirSync(d, { recursive: true });
  const f = path.join(d, `${s.ts.replace(/[:.]/g, "-")}.json`);
  fs.writeFileSync(f + ".tmp", JSON.stringify(s));
  fs.renameSync(f + ".tmp", f);
  const old = fs.readdirSync(d).filter(n => n.endsWith(".json")).sort();
  for (const n of old.slice(0, Math.max(0, old.length - KEEP))) { try { fs.unlinkSync(path.join(d, n)); } catch { /* keep going */ } }
}

/** Every snapshot of one dataset, oldest first. */
export function listIssueSnaps(dataset: string, root = ROOT): IssueSnap[] {
  const d = dirOf(dataset, root);
  if (!fs.existsSync(d)) return [];
  return fs.readdirSync(d).filter(n => n.endsWith(".json")).sort().flatMap(n => {
    try { return [JSON.parse(fs.readFileSync(path.join(d, n), "utf8")) as IssueSnap]; } catch { return []; }
  });
}

/** Every snapshot of EVERY dataset, oldest first — what the Report judges a retrigger with. */
export function allIssueSnaps(root = ROOT): IssueSnap[] {
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root).flatMap(d => {
    const full = path.join(root, d);
    if (!fs.statSync(full).isDirectory()) return [];
    return fs.readdirSync(full).filter(n => n.endsWith(".json")).flatMap(n => {
      try { return [JSON.parse(fs.readFileSync(path.join(full, n), "utf8")) as IssueSnap]; } catch { return []; }
    });
  }).sort((a, b) => a.ts.localeCompare(b.ts));
}

/** The newest snapshot of `dataset` strictly before `ts`. */
export function previousIssueSnap(dataset: string, ts: string, root = ROOT): IssueSnap | undefined {
  return listIssueSnaps(dataset, root).filter(s => s.ts < ts).pop();
}

// ── Retriggers between two runs ───────────────────────────────────────────────

export interface Trigger { at: string; what: string; source: "hub ledger" | "Discussion"; by?: string }

/** Step keys a retrigger of this issue would carry. "" = matches any step on the merchant. */
function stepKeysFor(cat: IssueCat, detail: string): string[] {
  switch (cat) {
    case "Missing Step": case "Failed Step": { const k = toStepKey(detail); return k ? [k] : []; }
    case "Product Index": case "Merchant-Side Ingestion": return ["ProductIngestion", "MilvusProductIndexCreation"];
    case "Webhook": return ["WebhookRegistration"];
    case "Enrichment": return ["Enrichment"];
    case "Test": return [];   // the portal test is re-run by hand — no ledger action targets it
  }
}

/** Ledger action ↔ issue: `webhooks` and `onboarding:<StepKey>`. */
export function actionMatches(action: string, cat: IssueCat, detail: string): boolean {
  if (cat === "Webhook" && action === "webhooks") return true;
  const m = /^onboarding:(.+)$/.exec(action);
  return !!m && stepKeysFor(cat, detail).some(k => k.toLowerCase() === m[1].toLowerCase());
}

/**
 * Triggers for one merchant in (from, to]: the hub ledger plus the Discussion's manual triggers.
 * `matched` = aimed at THIS issue's step; `other` = something else on the same merchant.
 */
export function triggersBetween(
  adID: string, cat: IssueCat, detail: string, from: string, to: string, ledger: LedgerEntry[], pr: PiRow | undefined,
): { matched: Trigger[]; other: Trigger[] } {
  const ad = adID.toLowerCase();
  const inWin = (t: string) => t > from && t <= to;
  const matched: Trigger[] = [], other: Trigger[] = [];
  for (const e of ledger) {
    if (e.adID?.toLowerCase() !== ad || !inWin(e.ts)) continue;
    (actionMatches(e.action, cat, detail) ? matched : other).push({ at: e.ts, what: e.action, source: "hub ledger" });
  }
  for (const t of pr?.manualTriggers ?? []) {
    if (!Number.isFinite(Date.parse(t.at))) continue;
    const at = new Date(t.at).toISOString();
    if (!inWin(at)) continue;
    const hit = t.step && stepKeysFor(cat, detail).some(k => k.toLowerCase() === t.step.toLowerCase());
    (hit ? matched : other).push({ at, what: t.step || "(step not named)", source: "Discussion", by: t.user });
  }
  return { matched, other };
}

// ── The diff ──────────────────────────────────────────────────────────────────

export type IssueOutcome = "RESOLVED" | "STILL THERE" | "LEFT SCOPE" | "LEFT THE PULL" | "UNKNOWN" | "NEW";
export const OUTCOME_ORDER: IssueOutcome[] = ["RESOLVED", "LEFT THE PULL", "LEFT SCOPE", "STILL THERE", "UNKNOWN", "NEW"];

export interface IssueDiffRow {
  adID: string; cat: IssueCat; detail: string; outcome: IssueOutcome;
  stateBefore: string; stateNow: string;
  retriggered: "YES — this step" | "other step only" | "no";
  triggers: string;   // human-readable list
  meaning: string;
}

export interface IssueDiff {
  dataset: string; prevTs: string; curTs: string;
  rows: IssueDiffRow[];
  /** cat → outcome → count */
  counts: Record<string, Partial<Record<IssueOutcome, number>>>;
  resolvedAfterRetrigger: number;
  stillAfterRetrigger: number;
}

const MEANING: Record<IssueOutcome, string> = {
  "RESOLVED":      "Gone — merchant read this run and the issue is no longer there",
  "STILL THERE":   "Same issue on this run",
  "LEFT SCOPE":    "Still in the pull but out of scope now (state moved) — confirm it moved forward, not back",
  "LEFT THE PULL": "Not in this run's pull at all — upgraded or moved state; confirm, never counted as resolved",
  "UNKNOWN":       "In scope but NOT read this run — UNKNOWN, never counted as resolved",
  "NEW":           "Not on the previous run (merchant was read then) — arrived since",
};

export function diffIssueSnaps(prev: IssueSnap, cur: IssueSnap, ledger: LedgerEntry[], pi: PiRow[] = []): IssueDiff {
  const byAd = new Map(pi.map(r => [r.adID, r]));
  const curRead = new Set(cur.read), curUnread = new Set(cur.unread), prevRead = new Set(prev.read);
  const rows: IssueDiffRow[] = [];
  const push = (adID: string, key: string, outcome: IssueOutcome) => {
    const { cat, detail } = splitKey(key);
    const t = triggersBetween(adID, cat, detail, prev.ts, cur.ts, ledger, byAd.get(adID));
    const fmt = (x: Trigger) => `${x.at.slice(0, 16).replace("T", " ")} ${x.what} (${x.source}${x.by ? `, ${x.by}` : ""})`;
    rows.push({
      adID, cat, detail, outcome,
      stateBefore: prev.pulled[adID] ?? "", stateNow: cur.pulled[adID] ?? "(not in pull)",
      retriggered: t.matched.length ? "YES — this step" : t.other.length ? "other step only" : "no",
      triggers: [...t.matched, ...t.other].map(fmt).join("\n"),
      meaning: MEANING[outcome],
    });
  };
  const catUnread = (s: IssueSnap, ad: string, k: string) => (s.unreadCats?.[ad] ?? []).includes(splitKey(k).cat);
  for (const [ad, keys] of Object.entries(prev.issues)) {
    const now = new Set(cur.issues[ad] ?? []);
    for (const k of keys) {
      const o: IssueOutcome = now.has(k) ? "STILL THERE"
        : !(ad in cur.pulled) ? "LEFT THE PULL"
        : curRead.has(ad) && catUnread(cur, ad, k) ? "UNKNOWN"
        : curRead.has(ad) ? "RESOLVED"
        : curUnread.has(ad) ? "UNKNOWN"
        : "LEFT SCOPE";
      push(ad, k, o);
    }
  }
  const prevCats = new Set(prev.cats ?? CATS_V1);
  for (const [ad, keys] of Object.entries(cur.issues)) {
    if (!prevRead.has(ad)) continue;   // not read last run — nothing to call "new" against
    const before = new Set(prev.issues[ad] ?? []);
    // A category the previous run did not track is no baseline — not NEW.
    for (const k of keys) if (!before.has(k) && prevCats.has(splitKey(k).cat) && !catUnread(prev, ad, k)) push(ad, k, "NEW");
  }
  rows.sort((a, b) => OUTCOME_ORDER.indexOf(a.outcome) - OUTCOME_ORDER.indexOf(b.outcome)
    || ISSUE_CATS.indexOf(a.cat) - ISSUE_CATS.indexOf(b.cat) || a.adID.localeCompare(b.adID));
  const counts: IssueDiff["counts"] = {};
  for (const r of rows) { const c = (counts[r.cat] ??= {}); c[r.outcome] = (c[r.outcome] ?? 0) + 1; }
  return {
    dataset: cur.dataset, prevTs: prev.ts, curTs: cur.ts, rows, counts,
    resolvedAfterRetrigger: rows.filter(r => r.outcome === "RESOLVED" && r.retriggered === "YES — this step").length,
    stillAfterRetrigger:    rows.filter(r => r.outcome === "STILL THERE" && r.retriggered === "YES — this step").length,
  };
}

// ── A retrigger judged by the runs after it (the Report's card) ──────────────

export type RunVerdict = "resolved" | "still_there" | "left" | "no_run_since";

/**
 * The first run (any dataset) AFTER `triggeredAt` that READ this merchant: was the issue this
 * action targets gone? Only issues the ledger action can target are asked about.
 * `left` = absent from the pull of a run that read the same dataset before the trigger.
 */
export function judgeByRuns(adID: string, action: string, triggeredAt: string, snaps: IssueSnap[]): { verdict: RunVerdict; at: string; dataset: string } {
  const ad = adID.toLowerCase();
  const find = (s: IssueSnap) => Object.keys(s.pulled).find(k => k.toLowerCase() === ad);
  for (const s of snaps) {
    if (s.ts <= triggeredAt) continue;
    const key = find(s);
    if (!key) continue;
    if (!s.read.includes(key)) continue;   // in the pull but not read (or out of scope) — try a later run
    // The category this action targets was not read for the merchant this run — try a later run.
    if ((s.unreadCats?.[key] ?? []).some(c => ISSUE_CATS.some(ic => ic === c && actionMatches(action, ic, "")))) continue;
    const hit = (s.issues[key] ?? []).some(k => { const { cat, detail } = splitKey(k); return actionMatches(action, cat, detail); });
    return { verdict: hit ? "still_there" : "resolved", at: s.ts, dataset: s.dataset };
  }
  // A dataset that had the merchant before the trigger and no longer has it after.
  const before = snaps.filter(s => s.ts <= triggeredAt && find(s)).pop();
  const after  = before && snaps.find(s => s.ts > triggeredAt && s.dataset === before.dataset);
  if (after && !find(after)) return { verdict: "left", at: after.ts, dataset: after.dataset };
  return { verdict: "no_run_since", at: "", dataset: "" };
}
