/**
 * tools/modules/run-journal.ts
 *
 * The day's work, ACROSS datasets (2026-10-14, ops): "I want all of day work including
 * non-MCP as well." The hub holds ONE dataset in memory — every pull replaces the last — so
 * the Report could only ever show whichever run finished most recently. Every finished index
 * run now appends its headline numbers here, one file per day:
 *
 *   tools/data/run-journal/<YYYY-MM-DD>.json   { entries: JournalEntry[] }
 *
 * One entry per DATASET per day — a re-run of the same dataset replaces its earlier entry
 * (the numbers describe the latest reading, `runs` counts how many there were).
 *
 * Numbers are COPIED from what the run already computed (`summarize` · the index-run stats ·
 * `buildTriage`) — this module derives no verdict (§5). A number the run could not answer is
 * `null` and renders as UNKNOWN, never 0 (§0).
 *
 * Populations OVERLAP (the full MCP pull covers what the MCP split runs cover), so per-run
 * numbers are NEVER summed into a day total. The one day-level count is `uniqueMerchants`:
 * the de-duplicated union of every run's in-scope adIDs, split by experience.
 */

import * as fs from "fs";
import * as path from "path";

const DIR = path.join(__dirname, "..", "data", "run-journal");
const fileOf = (day: string) => path.join(DIR, `${day}.json`);

export interface JournalNumbers {
  pulled: number | null; inScope: number | null; removed: number | null; merchantBlocked: number | null;
  testPass: number | null; testFail: number | null; testNotRun: number | null;
  tfV1: number | null; tfV2: number | null; tfJsDisabled: number | null;
  enrFailed: number | null; liveEnrIssues: number | null; piFailed: number | null;
  stepFailures: number | null; missingStepMerchants: number | null; stepsToFire: number | null;
  baReady: number | null; webhookMissing: number | null; vFalse: number | null; vDisputed: number | null;
  safetyCleared: number | null;
}

export interface JournalToday {
  /** False ⇒ this population keeps no baseline: NEW / RESOLVED are null (UNKNOWN), never 0. */
  baselineKnown: boolean;
  newToday: number | null; carried: number | null; resolved: number | null;
  fireNow: number | null; held: number | null; notIndexed: number | null;
}

export interface JournalEntry {
  ts: string;
  dataset: string;          // the dataset label — the key
  population: string;       // what was pulled, in words (incl. a part run's loaded/unloaded parts)
  /** Experience mix of the in-scope rows; `unknown` = no Experience column (UNVERIFIABLE). */
  experience: { mcp: number; nonMcp: number; unknown: number };
  runs: number;             // how many times this dataset finished today
  n: JournalNumbers;
  today: JournalToday;
  /** In-scope adIDs by experience — kept for the de-duplicated day count, never served raw. */
  ids?: { mcp: string[]; nonMcp: string[]; unknown: string[] };
}

export function readJournal(day: string): JournalEntry[] {
  try { return (JSON.parse(fs.readFileSync(fileOf(day), "utf8")).entries ?? []) as JournalEntry[]; }
  catch { return []; }
}

/** Add or replace this dataset's entry for the day. Never throws — a journal is a report. */
export function recordJournal(day: string, e: Omit<JournalEntry, "runs">): void {
  try {
    const entries = readJournal(day);
    const i = entries.findIndex(x => x.dataset === e.dataset);
    const runs = i >= 0 ? (entries[i].runs ?? 1) + 1 : 1;
    if (i >= 0) entries[i] = { ...e, runs }; else entries.push({ ...e, runs });
    fs.mkdirSync(DIR, { recursive: true });
    fs.writeFileSync(fileOf(day), JSON.stringify({ entries }));
  } catch { /* the run itself already succeeded; a failed journal write must not undo it */ }
}

/** What `/mcp/journal` serves: the entries without their id lists, plus the de-duplicated day count. */
export function journalView(entries: JournalEntry[]) {
  const mcp = new Set<string>(), non = new Set<string>(), unk = new Set<string>();
  for (const e of entries) {
    e.ids?.mcp.forEach(a => mcp.add(a));
    e.ids?.nonMcp.forEach(a => non.add(a));
    e.ids?.unknown.forEach(a => unk.add(a));
  }
  for (const a of mcp) { non.delete(a); unk.delete(a); }
  for (const a of non) unk.delete(a);
  return {
    entries: entries.map(({ ids: _ids, ...rest }) => rest)
      .sort((a, b) => a.ts.localeCompare(b.ts)),
    uniqueMerchants: { total: mcp.size + non.size + unk.size, mcp: mcp.size, nonMcp: non.size, unknown: unk.size },
  };
}
