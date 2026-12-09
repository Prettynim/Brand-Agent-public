/**
 * tools/modules/csv-runner.ts  (ns = "csv")
 *
 * Bulk screenshot runner driven by an advertiser CSV.
 *
 * CSV columns: #, Advertiser ID, Project ID, Platform, Screenshot
 *
 * Processing rule:
 *   Run screenshot for rows where Screenshot == "No" AND domain NOT in skip list.
 *
 * Live-reload:
 *   After the initial queue drains, the loop polls for newly appended rows
 *   (added via POST /ss/csv/append while running) and keeps processing until
 *   no eligible items remain or the user stops the run.
 *
 * Skip-list auto-detection:
 *   If the API returns an "already flighting" error, the domain is automatically
 *   upserted into the persistent skip list and marked as skipped_new.
 */

import * as http from "http";
import * as fs   from "fs";
import * as path from "path";
import * as os   from "os";
import {
  ScreenshotApi,
  ApiCheckOptions,
} from "../../src/helpers/ScreenshotApi";
import * as skipList from "./skip-list";
import { BroadcastFn, readBody, jsonRes } from "./shared";

// ── Types ─────────────────────────────────────────────────────────────────────

export interface CsvRow {
  no:           string;
  advertiserId: string;   // raw column value from CSV
  projectId:    string;
  platform:     string;
  screenshot:   string;   // "Yes" | "No" (raw, case-insensitive)
  domain:       string;   // normalized advertiserId
}

export type RowStatus =
  | "pending"
  | "running"
  | "done"
  | "failed"
  | "skipped_existing"  // in skip list before run started
  | "skipped_new"       // auto-added to skip list during run (already flighting)
  | "skipped_today";    // screenshot file already on disk for today

export interface RowResult extends CsvRow {
  status:      RowStatus;
  error?:      string;
  failReason?: string;
  durationMs?: number;
}

export interface RunSummary {
  total:           number;  // all CSV rows
  screenshotNo:    number;  // rows with Screenshot == No
  skippedExisting: number;  // filtered by skip list before run
  skippedNew:      number;  // auto-added during run
  skippedToday:    number;  // already captured today
  succeeded:       number;
  failedOther:     number;
}

// ── "Already flighting" detection ────────────────────────────────────────────

const FLIGHTING_PATTERNS = [
  /already\s+flighting/i,
  /cannot\s+send\s+off.waitlist\s+email/i,
  /off.waitlist\s+email/i,
];

function isAlreadyFlighting(msg: string): boolean {
  return FLIGHTING_PATTERNS.some(re => re.test(msg));
}

// ── Factory ───────────────────────────────────────────────────────────────────

export function createCsvModule(broadcast: BroadcastFn) {
  const DESKTOP     = path.join(os.homedir(), "Desktop");
  const CONCURRENCY = 4;
  const POLL_MS     = 2_000;   // ms to wait after queue drain before declaring done

  // ── In-memory state ────────────────────────────────────────────────────────
  let csvRows:        CsvRow[]    = [];
  let results:        RowResult[] = [];
  let running         = false;
  let stopRequested   = false;
  let skipExistCount  = 0;
  let skipNewCount    = 0;
  let platformFilter: string | null = null;  // null = all platforms

  // ── Platform normalisation ─────────────────────────────────────────────────

  function normalizePlatform(row: CsvRow): string {
    const pl = (row.platform ?? "").trim().toLowerCase();
    if (pl.includes("shopify") || row.domain.includes("myshopify.com")) return "Shopify";
    // Three platforms, not two. WordPress is NOT WooCommerce: it runs the content agent,
    // WooCommerce runs commerce. Check "woo" FIRST — "woocommerce" also contains neither
    // "wordpress" nor "wp", but a value like "WordPress + WooCommerce" is a Woo store.
    if (pl.includes("woo")) return "WooCommerce";
    if (pl.includes("wordpress") || /wp/.test(pl)) return "WordPress";
    if (row.platform.trim()) return row.platform.trim();
    return "Unknown";
  }

  // ── Helpers ────────────────────────────────────────────────────────────────

  function existsToday(domain: string): boolean {
    const today = new Date().toISOString().slice(0, 10);
    return fs.existsSync(path.join(DESKTOP, today, domain, "after.png"));
  }

  function getProcessedDomains(): Set<string> {
    return new Set(results.map(r => r.domain));
  }

  /** Returns rows eligible for this run: Screenshot=No, not processed, not in skip list, matching platform filter. */
  function getEligible(): CsvRow[] {
    const processed = getProcessedDomains();
    const skip      = new Set(skipList.getAll().map(e => e.domain));
    return csvRows.filter(row =>
      row.screenshot.toLowerCase() === "no" &&
      !processed.has(row.domain) &&
      !skip.has(row.domain) &&
      (platformFilter === null || normalizePlatform(row) === platformFilter)
    );
  }

  function broadcastProgress(): void {
    const noCount = csvRows.filter(r => r.screenshot.toLowerCase() === "no").length;
    broadcast("csv", {
      progress: {
        done:  results.length,
        total: noCount,
        skipExist: skipExistCount,
        skipNew:   skipNewCount,
      },
    });
  }

  // ── CSV parser ─────────────────────────────────────────────────────────────

  function parseCsv(raw: string): CsvRow[] {
    const lines = raw.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    if (lines.length < 2) return [];

    // Detect delimiter
    const header = lines[0];
    const delim  = header.includes("\t") ? "\t" : header.includes(";") ? ";" : ",";

    // Map column names to indices (normalise: lowercase, letters only)
    const cols  = splitLine(header, delim).map(c => c.toLowerCase().replace(/[^a-z]/g, ""));
    const colIdx = (pred: (c: string) => boolean) => cols.findIndex(pred);

    const noIdx   = colIdx(c => c === "" || c === "no" || c === "num");
    const adIdx   = colIdx(c => c.includes("advertiser"));
    const prIdx   = colIdx(c => c.includes("project"));
    const plIdx   = colIdx(c => c.includes("platform"));
    const ssIdx   = colIdx(c => c.includes("screenshot"));

    if (adIdx < 0) throw new Error('CSV missing "Advertiser ID" column');

    const rows: CsvRow[] = [];
    for (let i = 1; i < lines.length; i++) {
      const cells = splitLine(lines[i], delim);
      const ad    = cells[adIdx]?.trim() ?? "";
      if (!ad) continue;
      rows.push({
        no:           noIdx >= 0 ? (cells[noIdx]?.trim() ?? String(i)) : String(i),
        advertiserId: ad,
        projectId:    prIdx  >= 0 ? (cells[prIdx]?.trim()  ?? "") : "",
        platform:     plIdx  >= 0 ? (cells[plIdx]?.trim()  ?? "") : "",
        screenshot:   ssIdx  >= 0 ? (cells[ssIdx]?.trim()  ?? "") : "",
        domain:       skipList.normalizeDomain(ad),
      });
    }
    return rows;
  }

  function splitLine(line: string, delim: string): string[] {
    const result: string[] = [];
    let cur = ""; let inQ = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        if (inQ && line[i + 1] === '"') { cur += '"'; i++; }
        else inQ = !inQ;
      } else if (ch === delim && !inQ) {
        result.push(cur); cur = "";
      } else {
        cur += ch;
      }
    }
    result.push(cur);
    return result;
  }

  // ── Single-site worker ─────────────────────────────────────────────────────

  async function runOne(row: CsvRow, opts: ApiCheckOptions): Promise<RowResult> {
    broadcast("csv", {
      line:      `[→] ${row.domain}`,
      domain:    row.domain,
      rowStatus: "running",
    });
    const t0 = Date.now();
    const r  = await ScreenshotApi.fetchResult(row.domain, opts);
    const ms = Date.now() - t0;

    const result: RowResult = { ...row, durationMs: ms, status: "pending" };

    if (r.ok) {
      result.status = "done";
      broadcast("csv", {
        line:      `[✔] ${row.domain} — ${(ms / 1000).toFixed(1)}s`,
        domain:    row.domain,
        rowStatus: "done",
      });
    } else {
      const reason = r.failReason ?? r.error ?? "Unknown";
      result.failReason = reason;

      if (isAlreadyFlighting(reason)) {
        result.status = "skipped_new";
        skipNewCount++;
        await skipList.upsert(row.domain, reason, "auto_detected", {
          projectId: row.projectId || undefined,
          platform:  row.platform  || undefined,
        });
        broadcast("csv", {
          line:      `[⚡] ${row.domain} — skip-listed: ${reason}`,
          domain:    row.domain,
          rowStatus: "skipped_new",
          skipAdded: { domain: row.domain, reason },
        });
      } else {
        result.status = "failed";
        broadcast("csv", {
          line:      `[✖] ${row.domain} — ${reason}`,
          domain:    row.domain,
          rowStatus: "failed",
        });
      }
    }

    return result;
  }

  // ── Run loop ───────────────────────────────────────────────────────────────

  async function runLoop(opts: ApiCheckOptions): Promise<void> {
    while (!stopRequested) {
      const eligible = getEligible();

      if (!eligible.length) {
        // Poll once: wait POLL_MS then check again for newly appended rows
        await sleep(POLL_MS);
        if (stopRequested || !getEligible().length) break;
        continue;
      }

      // Filter out already-captured-today (fast local disk check)
      const toRun: CsvRow[] = [];
      for (const row of eligible) {
        if (existsToday(row.domain)) {
          results.push({ ...row, status: "skipped_today" });
          broadcast("csv", {
            line:      `[⏭] ${row.domain} — captured today`,
            domain:    row.domain,
            rowStatus: "skipped_today",
          });
        } else {
          toRun.push(row);
        }
      }

      if (!toRun.length) continue;

      // Run concurrent workers
      const queue = [...toRun];
      await Promise.all(
        Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
          while (queue.length > 0 && !stopRequested) {
            const row = queue.shift()!;
            const res = await runOne(row, opts);
            results.push(res);
            broadcastProgress();
          }
        })
      );
    }
  }

  // ── Public run entry point ─────────────────────────────────────────────────

  async function runJob(opts: ApiCheckOptions): Promise<void> {
    if (running) {
      broadcast("csv", { line: "[CSV] Already running — please wait." });
      return;
    }
    running = true; stopRequested = false;
    results.length = 0; skipExistCount = 0; skipNewCount = 0;

    // Pre-classify skip-list matches before the run (respects platform filter)
    const skip    = new Set(skipList.getAll().map(e => e.domain));
    const noRows  = csvRows.filter(r =>
      r.screenshot.toLowerCase() === "no" &&
      (platformFilter === null || normalizePlatform(r) === platformFilter)
    );
    const preSkip = noRows.filter(r => skip.has(r.domain));

    for (const row of preSkip) {
      results.push({ ...row, status: "skipped_existing" });
      skipExistCount++;
      broadcast("csv", {
        line:      `[⊘] ${row.domain} — in skip list`,
        domain:    row.domain,
        rowStatus: "skipped_existing",
      });
    }

    const eligibleCount = noRows.length - preSkip.length;
    broadcast("csv", {
      line:     `[CSV] Starting — ${eligibleCount} eligible of ${csvRows.length} rows (${preSkip.length} pre-skipped)`,
      eligible: eligibleCount,
    });

    try {
      await runLoop(opts);
    } catch (e) {
      broadcast("csv", { line: `[CSV] Fatal error: ${e}` });
    } finally {
      running = false;
    }

    const s = buildSummary();
    broadcast("csv", {
      line:    `[CSV] Done — ${s.succeeded} captured · ${s.failedOther} failed · ${s.skippedExisting + s.skippedNew} skipped`,
      done:    true,
      success: s.failedOther === 0,
      summary: s,
    });
  }

  // ── Summary & export ───────────────────────────────────────────────────────

  function buildSummary(): RunSummary {
    return {
      total:           csvRows.length,
      screenshotNo:    csvRows.filter(r => r.screenshot.toLowerCase() === "no").length,
      skippedExisting: results.filter(r => r.status === "skipped_existing").length,
      skippedNew:      results.filter(r => r.status === "skipped_new").length,
      skippedToday:    results.filter(r => r.status === "skipped_today").length,
      succeeded:       results.filter(r => r.status === "done").length,
      failedOther:     results.filter(r => r.status === "failed").length,
    };
  }

  function exportResultsCsv(): string {
    const TODAY_LOCAL = new Date().toISOString().slice(0, 10);
    const header = "#,domain,advertiserId,projectId,platform,status,failReason,durationMs";
    const rows   = results.map((r, i) =>
      [
        String(i + 1),
        cell(r.domain),
        cell(r.advertiserId),
        cell(r.projectId),
        cell(r.platform),
        cell(r.status),
        cell(r.failReason  ?? ""),
        String(r.durationMs ?? ""),
      ].join(",")
    );
    return [header, ...rows].join("\r\n");
  }

  function cell(v: string): string {
    if (/[",\r\n]/.test(v)) return `"${v.replace(/"/g, '""')}"`;
    return v;
  }

  // ── Route handler ──────────────────────────────────────────────────────────

  async function handleRoute(
    method:   string,
    pathname: string,
    req:      http.IncomingMessage,
    res:      http.ServerResponse,
  ): Promise<boolean> {

    // ── CSV upload ────────────────────────────────────────────────────────────

    if (method === "POST" && pathname === "/ss/csv/upload") {
      try {
        const raw    = await readRawBody(req);
        const parsed = parseCsv(raw);
        csvRows        = parsed;
        results.length = 0;
        skipExistCount = 0; skipNewCount = 0;
        platformFilter = null;  // reset on new upload

        const skip      = new Set(skipList.getAll().map(e => e.domain));
        const noRows    = parsed.filter(r => r.screenshot.toLowerCase() === "no");
        const eligible  = noRows.filter(r => !skip.has(r.domain));

        // Platform counts across ALL rows
        const platforms: Record<string, number> = {};
        for (const r of parsed) {
          const label = normalizePlatform(r);
          platforms[label] = (platforms[label] ?? 0) + 1;
        }

        // Eligible counts per platform (Screenshot=No and not in skip list)
        const platformEligible: Record<string, number> = {};
        for (const r of eligible) {
          const label = normalizePlatform(r);
          platformEligible[label] = (platformEligible[label] ?? 0) + 1;
        }

        jsonRes(res, 200, {
          ok:              true,
          total:           parsed.length,
          screenshotNo:    noRows.length,
          skippedExisting: noRows.length - eligible.length,
          eligible:        eligible.length,
          platforms,
          platformEligible,
          preview:         parsed.slice(0, 300),
        });
      } catch (e) { jsonRes(res, 400, { error: String(e) }); }
      return true;
    }

    // ── Append more rows while running ────────────────────────────────────────

    if (method === "POST" && pathname === "/ss/csv/append") {
      try {
        const raw    = await readRawBody(req);
        const parsed = parseCsv(raw);

        const existing = new Set(csvRows.map(r => r.domain));
        const newRows  = parsed.filter(r => !existing.has(r.domain));
        csvRows.push(...newRows);

        const skip     = new Set(skipList.getAll().map(e => e.domain));
        const noRows   = newRows.filter(r => r.screenshot.toLowerCase() === "no");
        const eligible = noRows.filter(r => !skip.has(r.domain));

        broadcast("csv", {
          line:     `[CSV] Appended ${newRows.length} rows — ${eligible.length} newly eligible`,
          appended: { total: newRows.length, eligible: eligible.length },
        });
        jsonRes(res, 200, { ok: true, appended: newRows.length, eligible: eligible.length });
      } catch (e) { jsonRes(res, 400, { error: String(e) }); }
      return true;
    }

    // ── Start run ─────────────────────────────────────────────────────────────

    if (method === "POST" && pathname === "/ss/csv/run") {
      try {
        if (!csvRows.length) { jsonRes(res, 400, { error: "No CSV uploaded" }); return true; }
        const b = await readBody(req) as { options?: ApiCheckOptions; platformFilter?: string };
        platformFilter = b.platformFilter ?? null;
        jsonRes(res, 200, { ok: true });
        runJob(b.options ?? {}).catch(e =>
          broadcast("csv", { line: `[CSV] Fatal: ${e}`, done: true, success: false })
        );
      } catch (e) { jsonRes(res, 400, { error: String(e) }); }
      return true;
    }

    // ── Stop run ──────────────────────────────────────────────────────────────

    if (method === "POST" && pathname === "/ss/csv/stop") {
      stopRequested = true;
      jsonRes(res, 200, { ok: true });
      return true;
    }

    // ── Results ───────────────────────────────────────────────────────────────

    if (method === "GET" && pathname === "/ss/csv/results") {
      jsonRes(res, 200, {
        results,
        summary: buildSummary(),
        running,
        csvRows: csvRows.length,
      } as unknown as object);
      return true;
    }

    if (method === "GET" && pathname === "/ss/csv/export") {
      const csv = exportResultsCsv();
      const ts  = new Date().toISOString().slice(0, 10);
      res.writeHead(200, {
        "Content-Type":        "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="screenshot-results-${ts}.csv"`,
      });
      res.end(csv);
      return true;
    }

    // ── Skip list CRUD ────────────────────────────────────────────────────────

    if (method === "GET" && pathname === "/ss/skiplist") {
      jsonRes(res, 200, { entries: skipList.getAll() } as object);
      return true;
    }

    if (method === "POST" && pathname === "/ss/skiplist/add") {
      try {
        const b = await readBody(req) as Partial<import("./skip-list").SkipEntry> & { domain: string };
        if (!b.domain) { jsonRes(res, 400, { error: "domain required" }); return true; }
        await skipList.upsert(
          b.domain,
          b.reason    ?? "Manual entry",
          (b.source as import("./skip-list").SkipEntry["source"]) ?? "manual",
          { notes: b.notes, projectId: b.projectId, platform: b.platform },
        );
        jsonRes(res, 200, { ok: true, entries: skipList.getAll() });
      } catch (e) { jsonRes(res, 400, { error: String(e) }); }
      return true;
    }

    if (method === "POST" && pathname === "/ss/skiplist/remove") {
      try {
        const b = await readBody(req) as { domain: string };
        if (!b.domain) { jsonRes(res, 400, { error: "domain required" }); return true; }
        await skipList.remove(b.domain);
        jsonRes(res, 200, { ok: true, entries: skipList.getAll() });
      } catch (e) { jsonRes(res, 400, { error: String(e) }); }
      return true;
    }

    if (method === "GET" && pathname === "/ss/skiplist/export") {
      const csv = skipList.exportCsv();
      const ts  = new Date().toISOString().slice(0, 10);
      res.writeHead(200, {
        "Content-Type":        "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="skip-list-${ts}.csv"`,
      });
      res.end(csv);
      return true;
    }

    if (method === "POST" && pathname === "/ss/skiplist/import") {
      try {
        const raw  = await readRawBody(req);
        const rows = parseSkipCsv(raw);
        const r    = await skipList.importEntries(rows);
        jsonRes(res, 200, { ok: true, added: r.added, updated: r.updated, entries: skipList.getAll() });
      } catch (e) { jsonRes(res, 400, { error: String(e) }); }
      return true;
    }

    return false;
  }

  // ── Skip list CSV parser ───────────────────────────────────────────────────

  function parseSkipCsv(raw: string): Array<Partial<import("./skip-list").SkipEntry>> {
    const lines  = raw.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    if (lines.length < 2) return [];
    const header = splitLine(lines[0], ",").map(c => c.toLowerCase().trim());
    return lines.slice(1).map(line => {
      const cells = splitLine(line, ",");
      const obj: Record<string, string> = {};
      header.forEach((h, i) => { obj[h] = cells[i]?.trim() ?? ""; });
      return obj as unknown as Partial<import("./skip-list").SkipEntry>;
    }).filter(r => (r as any).domain);
  }

  return { handleRoute, parseCsv };
}

// ── Utilities ──────────────────────────────────────────────────────────────────

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function readRawBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data",  c  => chunks.push(c as Buffer));
    req.on("end",   () => resolve(Buffer.concat(chunks).toString("utf-8")));
    req.on("error", reject);
  });
}
