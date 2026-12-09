/**
 * tools/modules/skip-list.ts
 *
 * Persistent skip list backed by a JSON file.
 * Location: tools/data/skip-list.json
 *
 * Safe for single-process use via an async write queue (no concurrent writes).
 * Atomic writes: write to .tmp then rename to prevent corruption on crash.
 */

import * as fs   from "fs";
import * as path from "path";

// ── Types ──────────────────────────────────────────────────────────────────────

export interface SkipEntry {
  domain:     string;   // normalized, primary key
  addedAt:    string;   // ISO timestamp
  reason:     string;
  notes?:     string;
  source:     "manual" | "auto_detected" | "csv_import";
  projectId?: string;
  platform?:  string;
  lastSeen?:  string;   // ISO timestamp of last encounter
  countSeen:  number;   // how many times we've hit this domain
}

// ── Storage path ───────────────────────────────────────────────────────────────

const DATA_DIR  = path.join(__dirname, "..", "data");
const SKIP_FILE = path.join(DATA_DIR, "skip-list.json");

// ── Domain normalization ───────────────────────────────────────────────────────

export function normalizeDomain(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//i, "")  // strip protocol
    .replace(/\/.*$/, "")           // strip path
    .replace(/\?.*$/, "")           // strip query
    .replace(/\s/g, "");            // strip spaces
}

// ── File I/O ───────────────────────────────────────────────────────────────────

function ensureDir(): void {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function load(): SkipEntry[] {
  ensureDir();
  if (!fs.existsSync(SKIP_FILE)) return [];
  try {
    return JSON.parse(fs.readFileSync(SKIP_FILE, "utf-8")) as SkipEntry[];
  } catch {
    return [];
  }
}

function save(entries: SkipEntry[]): void {
  ensureDir();
  const tmp = SKIP_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(entries, null, 2), "utf-8");
  fs.renameSync(tmp, SKIP_FILE);
}

// ── Async write lock (serializes writes in single-threaded Node.js) ────────────

let writeQueue: Promise<void> = Promise.resolve();

function withLock<T>(fn: () => T): Promise<T> {
  const p = writeQueue.then(() => fn());
  writeQueue = p.then(() => undefined as void, () => {});
  return p;
}

// ── Public API ─────────────────────────────────────────────────────────────────

/** Return all skip entries (read-only snapshot). */
export function getAll(): SkipEntry[] {
  return load();
}

/** Return true if the domain is in the skip list. */
export function has(domain: string): boolean {
  const nd = normalizeDomain(domain);
  return load().some(e => e.domain === nd);
}

/**
 * Add or update a skip entry.
 * If the domain already exists: bumps lastSeen + countSeen, updates optional fields.
 * If new: inserts with addedAt = now.
 */
export function upsert(
  domain:  string,
  reason:  string,
  source:  SkipEntry["source"] = "manual",
  extra?:  Partial<Pick<SkipEntry, "notes" | "projectId" | "platform">>,
): Promise<void> {
  const nd  = normalizeDomain(domain);
  const now = new Date().toISOString();
  return withLock(() => {
    const entries = load();
    const idx     = entries.findIndex(e => e.domain === nd);
    if (idx >= 0) {
      entries[idx].lastSeen  = now;
      entries[idx].countSeen = (entries[idx].countSeen ?? 1) + 1;
      if (extra?.notes     !== undefined) entries[idx].notes     = extra.notes;
      if (extra?.projectId !== undefined) entries[idx].projectId = extra.projectId;
      if (extra?.platform  !== undefined) entries[idx].platform  = extra.platform;
    } else {
      entries.push({
        domain:    nd,
        addedAt:   now,
        reason,
        source,
        countSeen: 1,
        ...(extra ?? {}),
      });
    }
    save(entries);
  });
}

/** Remove an entry by domain (no-op if not found). */
export function remove(domain: string): Promise<void> {
  const nd = normalizeDomain(domain);
  return withLock(() => {
    save(load().filter(e => e.domain !== nd));
  });
}

/** Import entries from parsed CSV rows. Returns counts of added/updated entries. */
export function importEntries(
  rows: Array<Partial<SkipEntry>>,
): Promise<{ added: number; updated: number }> {
  const counts = { added: 0, updated: 0 };
  return withLock(() => {
    const entries = load();
    for (const row of rows) {
      if (!row.domain) continue;
      const nd  = normalizeDomain(row.domain);
      const now = new Date().toISOString();
      const idx = entries.findIndex(e => e.domain === nd);
      if (idx >= 0) {
        if (row.reason)    entries[idx].reason    = row.reason;
        if (row.notes)     entries[idx].notes     = row.notes;
        if (row.projectId) entries[idx].projectId = row.projectId;
        if (row.platform)  entries[idx].platform  = row.platform;
        entries[idx].lastSeen  = now;
        entries[idx].countSeen = (entries[idx].countSeen ?? 1) + 1;
        counts.updated++;
      } else {
        entries.push({
          domain:    nd,
          addedAt:   row.addedAt ?? now,
          reason:    row.reason  ?? "imported",
          source:    (row.source as SkipEntry["source"]) ?? "csv_import",
          countSeen: Number(row.countSeen) || 1,
          notes:     row.notes,
          projectId: row.projectId,
          platform:  row.platform,
        });
        counts.added++;
      }
    }
    save(entries);
  }).then(() => counts);
}

/** Export all entries as a CSV string. */
export function exportCsv(): string {
  const entries = load();
  const header  = "domain,addedAt,reason,source,projectId,platform,lastSeen,countSeen,notes";
  const rows    = entries.map(e =>
    [
      cell(e.domain),
      cell(e.addedAt),
      cell(e.reason),
      cell(e.source),
      cell(e.projectId  ?? ""),
      cell(e.platform   ?? ""),
      cell(e.lastSeen   ?? ""),
      String(e.countSeen ?? 1),
      cell(e.notes      ?? ""),
    ].join(",")
  );
  return [header, ...rows].join("\r\n");
}

function cell(v: string): string {
  if (/[",\r\n]/.test(v)) return `"${v.replace(/"/g, '""')}"`;
  return v;
}
