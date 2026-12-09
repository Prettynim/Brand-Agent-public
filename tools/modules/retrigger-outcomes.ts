/**
 * tools/modules/retrigger-outcomes.ts
 *
 * "How many merchants did I retrigger, and did it fix them?" — per day (2026-11-09, ops).
 *
 * Two sources, never mixed:
 *   WRITES   — the retrigger ledger (`retrigger-ledger.json`): who was fired, when, for what.
 *   READINGS — `webhook-verify.json`: the latest webhook verdict per merchant, written by EVERY
 *              webhook check the hub makes (the after-register re-read, a pasted-list check,
 *              and Verify on the Report). A reading only counts for a trigger it POSTDATES.
 *
 *   resolved      — webhooks verified `registered` after the retrigger (register only ever fires
 *                   `missing`, so this is missing → registered)
 *   still missing — verified `missing` after the retrigger
 *   not verified  — no reading after the retrigger, or the reading was UNKNOWN (§0: never
 *                   rounded into resolved). BrandVoice / Safety writes have no reader here, so
 *                   they are ALWAYS not verified and say so.
 *
 * THE NEXT RUN OUTRANKS BOTH (2026-11-11, ops: "after I retrigger I want to see it gone on the
 * next run"). `issue-tracker.ts` snapshots every complete live run; the first run after the
 * trigger that READ the merchant answers: the targeted issue gone ⇒ resolved, still there ⇒
 * still missing, merchant gone from that dataset's pull ⇒ `left` (confirm — never resolved).
 * Only with no run since does the webhook re-check speak.
 */

import * as fs   from "fs";
import * as path from "path";
import { isoNow } from "./case-log";
import type { LedgerEntry } from "./retrigger-guard";
import type { WhRow } from "./webhook-list";
import { judgeByRuns, type IssueSnap } from "./issue-tracker";

const DATA_DIR    = path.join(__dirname, "..", "data");
const VERIFY_FILE = path.join(DATA_DIR, "webhook-verify.json");

export interface WhReading { verdict: string; at: string; detail?: string }
export type VerifyStore = Record<string, WhReading>;   // adID (lower) → latest reading

export type Outcome = "resolved" | "still_missing" | "left" | "not_verified";

// ── Store ─────────────────────────────────────────────────────────────────────

export function loadVerify(file = VERIFY_FILE): VerifyStore {
  if (!fs.existsSync(file)) return {};
  try { return JSON.parse(fs.readFileSync(file, "utf-8")) as VerifyStore; } catch { return {}; }
}

/** Fold one webhook check into the store. UNKNOWN is recorded too — it is a reading that failed. */
export function recordWebhookReadings(rows: Pick<WhRow, "adID" | "verdict" | "detail">[], at = new Date().toISOString(), file = VERIFY_FILE): number {
  const store = loadVerify(file);
  let n = 0;
  for (const r of rows) {
    if (r.verdict === "na") continue;
    const k = r.adID.toLowerCase();
    // An UNKNOWN never overwrites a real verdict — it says nothing about the merchant.
    if (r.verdict === "unknown" && store[k] && store[k].verdict !== "unknown") continue;
    store[k] = { verdict: r.verdict, at, ...(r.detail ? { detail: r.detail.slice(0, 200) } : {}) };
    n++;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(store), "utf-8");
  fs.renameSync(tmp, file);
  return n;
}

// ── Pure logic (pinned by tests/retrigger-outcomes.spec.ts) ───────────────────

const kindOf = (action: string) => action.split(":")[0];   // webhooks · brandvoice · safety · onboarding
const localDay = (ts: string) => isoNow(new Date(ts)).slice(0, 10);

/** One trigger's outcome, judged only by a reading taken AFTER it. */
export function outcomeOf(kind: string, triggeredAt: string, reading: WhReading | undefined): Outcome {
  if (kind !== "webhooks" || !reading) return "not_verified";
  if (Date.parse(reading.at) < Date.parse(triggeredAt)) return "not_verified";
  if (reading.verdict === "registered") return "resolved";
  if (reading.verdict === "missing")    return "still_missing";
  return "not_verified";
}

export interface DayOutcome {
  day: string;
  merchants: number;                        // unique merchants retriggered that day
  writes: number;
  byKind: Record<string, number>;           // unique merchants per kind
  resolved: number; stillMissing: number; left: number; notVerified: number;
}

export interface MerchantOutcome {
  adID: string; day: string; kinds: string[]; lastTriggered: string;
  outcome: Outcome; verdict: string; verifiedAt: string; detail: string;
}

export interface OutcomeReport {
  days: DayOutcome[];                       // newest first; a day with no write is absent, not 0
  total: { merchants: number; writes: number; resolved: number; stillMissing: number; left: number; notVerified: number };
  merchants: MerchantOutcome[];             // one row per (day, merchant)
  lastVerifiedAt: string;                   // newest reading in the store, "" = never verified
  from: string; to: string;
}

/**
 * A merchant fired twice in one day is ONE merchant that day, judged by its LAST trigger.
 * A merchant fired on two days is counted on both days; the window total is de-duplicated
 * and judged by its most recent trigger.
 */
export function retriggerOutcomes(ledger: LedgerEntry[], verify: VerifyStore, days = 14, today = isoNow().slice(0, 10), snaps: IssueSnap[] = []): OutcomeReport {
  const fromD = new Date(`${today}T00:00:00`); fromD.setDate(fromD.getDate() - (days - 1));
  const from = isoNow(fromD).slice(0, 10);

  // day → adID → { kinds, last ts, writes }
  const grid = new Map<string, Map<string, { kinds: Set<string>; last: string; whLast: string; writes: number; acts: Map<string, string> }>>();
  for (const e of ledger) {
    if (!e?.adID || !e.ts) continue;
    const day = localDay(e.ts);
    if (day < from || day > today) continue;
    const ad = e.adID.toLowerCase();
    const m = grid.get(day) ?? new Map(); grid.set(day, m);
    const r = m.get(ad) ?? { kinds: new Set<string>(), last: "", whLast: "", writes: 0, acts: new Map<string, string>() }; m.set(ad, r);
    if (e.ts > (r.acts.get(e.action) ?? "")) r.acts.set(e.action, e.ts);
    const k = kindOf(e.action);
    r.kinds.add(k); r.writes++;
    if (e.ts > r.last) r.last = e.ts;
    if (k === "webhooks" && e.ts > r.whLast) r.whLast = e.ts;
  }

  const out: DayOutcome[] = [];
  const merchants: MerchantOutcome[] = [];
  const latest = new Map<string, MerchantOutcome>();
  for (const day of [...grid.keys()].sort().reverse()) {
    const d: DayOutcome = { day, merchants: 0, writes: 0, byKind: {}, resolved: 0, stillMissing: 0, left: 0, notVerified: 0 };
    for (const [ad, r] of grid.get(day)!) {
      const rd = verify[ad];
      // The next run first: every action that day, judged by the first run that read the merchant after it.
      const runs = [...r.acts].map(([action, ts]) => ({ action, ...judgeByRuns(ad, action, ts, snaps) }))
        .filter(j => j.verdict !== "no_run_since");
      const byRun: Outcome | null = !runs.length ? null
        : runs.some(j => j.verdict === "still_there") ? "still_missing"
        : runs.every(j => j.verdict === "resolved") ? "resolved"
        : runs.some(j => j.verdict === "left") ? "left" : "resolved";
      // No run since — the webhook re-check, the only kind we can read back on demand.
      const o = byRun ?? (r.whLast ? outcomeOf("webhooks", r.whLast, rd) : "not_verified");
      const run0 = runs.sort((a, b) => a.at.localeCompare(b.at)).pop();
      d.merchants++; d.writes += r.writes;
      for (const k of r.kinds) d.byKind[k] = (d.byKind[k] ?? 0) + 1;
      if (o === "resolved") d.resolved++; else if (o === "still_missing") d.stillMissing++; else if (o === "left") d.left++; else d.notVerified++;
      const row: MerchantOutcome = {
        adID: ad, day, kinds: [...r.kinds].sort(), lastTriggered: r.last, outcome: o,
        verdict: run0 ? `run: ${run0.verdict}` : rd?.verdict ?? "", verifiedAt: run0 ? run0.at : rd?.at ?? "",
        detail: run0 ? `judged by the run of "${run0.dataset}" at ${run0.at.slice(0, 16).replace("T", " ")} UTC — `
            + (o === "resolved" ? "the issue is gone" : o === "still_missing" ? "the issue is STILL THERE" : "the merchant left that pull — confirm it moved forward")
          : !r.whLast ? `${[...r.kinds].join(", ")} — no run has read this merchant since; NOT verified`
          : !rd ? "no webhook check since the retrigger — NOT verified"
          : Date.parse(rd.at) < Date.parse(r.whLast) ? "last check predates the retrigger — NOT verified"
          : rd.detail ?? rd.verdict,
      };
      merchants.push(row);
      if (!latest.has(ad)) latest.set(ad, row);   // days walk newest first
    }
    out.push(d);
  }
  const lat = [...latest.values()];
  const lastVerifiedAt = Object.values(verify).reduce((m, r) => (r.at > m ? r.at : m), "");
  return {
    days: out, merchants, lastVerifiedAt, from, to: today,
    total: {
      merchants: lat.length, writes: out.reduce((n, d) => n + d.writes, 0),
      resolved: lat.filter(r => r.outcome === "resolved").length,
      stillMissing: lat.filter(r => r.outcome === "still_missing").length,
      left: lat.filter(r => r.outcome === "left").length,
      notVerified: lat.filter(r => r.outcome === "not_verified").length,
    },
  };
}

/** Every webhook-retriggered merchant in the window — what Verify re-reads (read-only). */
export function idsToVerify(ledger: LedgerEntry[], days = 14, today = isoNow().slice(0, 10)): string[] {
  return [...new Set(retriggerOutcomes(ledger, {}, days, today).merchants
    .filter(m => m.kinds.includes("webhooks")).map(m => m.adID))];
}
