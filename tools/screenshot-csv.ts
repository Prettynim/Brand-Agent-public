#!/usr/bin/env ts-node
/**
 * tools/screenshot-csv.ts — CLI bulk screenshot runner
 *
 * Usage:
 *   npm run screenshot:csv -- --file=batch.csv
 *   npm run screenshot:csv -- --file=batch.csv --force-refresh --email-assets
 *   npm run screenshot:csv -- --file=batch.csv --out=./reports/run-2026-04-15.csv
 *
 * Reads the same skip-list as the GUI (tools/data/skip-list.json).
 * Outputs a results CSV to --out (default: reports/screenshot-csv-<date>.csv).
 *
 * Flags:
 *   --file=<path>      Required. Path to the advertiser CSV.
 *   --force-refresh    Bypass 24h API cache.
 *   --email-assets     Upload PNG+GIF to email asset storage.
 *   --no-screenshot    Skip PNG capture (faster, presence-check only).
 *   --out=<path>       Output CSV path. Default: reports/screenshot-csv-<date>.csv
 *   --dry-run          Preview eligible rows without running.
 *   --skip-today       Skip sites already captured today (default: true).
 */

import * as fs   from "fs";
import * as path from "path";
import * as os   from "os";
import { ScreenshotApi, ApiCheckOptions } from "../src/helpers/ScreenshotApi";
import * as skipList from "./modules/skip-list";

// ── Parse CLI args ─────────────────────────────────────────────────────────────

const args = process.argv.slice(2);
function flag(name: string): boolean { return args.some(a => a === `--${name}`); }
function opt(name: string): string | undefined {
  const a = args.find(a => a.startsWith(`--${name}=`));
  return a ? a.split("=").slice(1).join("=") : undefined;
}

const csvFile     = opt("file");
const outFile     = opt("out");
const dryRun      = flag("dry-run");
const forceRefresh = flag("force-refresh");
const emailAssets  = flag("email-assets");
const noScreenshot = flag("no-screenshot");
const skipToday    = !flag("no-skip-today");

if (!csvFile) {
  console.error("Usage: npm run screenshot:csv -- --file=batch.csv [--force-refresh] [--email-assets] [--out=report.csv]");
  process.exit(1);
}

// ── Types ──────────────────────────────────────────────────────────────────────

interface CsvRow {
  no:           string;
  advertiserId: string;
  projectId:    string;
  platform:     string;
  screenshot:   string;
  domain:       string;
}

type RowStatus = "done" | "failed" | "skipped_existing" | "skipped_new" | "skipped_today";

interface RowResult extends CsvRow {
  status:      RowStatus;
  failReason?: string;
  durationMs?: number;
}

// ── CSV parser ─────────────────────────────────────────────────────────────────

function splitLine(line: string, delim: string): string[] {
  const result: string[] = []; let cur = ""; let inQ = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQ && line[i + 1] === '"') { cur += '"'; i++; } else inQ = !inQ;
    } else if (ch === delim && !inQ) { result.push(cur); cur = ""; }
    else cur += ch;
  }
  result.push(cur); return result;
}

function parseCsv(raw: string): CsvRow[] {
  const lines = raw.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (lines.length < 2) return [];
  const header = lines[0];
  const delim  = header.includes("\t") ? "\t" : header.includes(";") ? ";" : ",";
  const cols   = splitLine(header, delim).map(c => c.toLowerCase().replace(/[^a-z]/g, ""));
  const fi     = (pred: (c: string) => boolean) => cols.findIndex(pred);

  const noIdx = fi(c => c === "" || c === "no" || c === "num");
  const adIdx = fi(c => c.includes("advertiser"));
  const prIdx = fi(c => c.includes("project"));
  const plIdx = fi(c => c.includes("platform"));
  const ssIdx = fi(c => c.includes("screenshot"));
  if (adIdx < 0) throw new Error('CSV missing "Advertiser ID" column');

  return lines.slice(1).map((line, i) => {
    const cells = splitLine(line, delim);
    const ad    = cells[adIdx]?.trim() ?? "";
    if (!ad) return null;
    return {
      no:           noIdx >= 0 ? (cells[noIdx]?.trim() ?? String(i + 1)) : String(i + 1),
      advertiserId: ad,
      projectId:    prIdx >= 0 ? (cells[prIdx]?.trim() ?? "") : "",
      platform:     plIdx >= 0 ? (cells[plIdx]?.trim() ?? "") : "",
      screenshot:   ssIdx >= 0 ? (cells[ssIdx]?.trim() ?? "") : "",
      domain:       skipList.normalizeDomain(ad),
    };
  }).filter(Boolean) as CsvRow[];
}

// ── Already-flighting detection ────────────────────────────────────────────────

const FLIGHTING_PATTERNS = [/already\s+flighting/i, /cannot\s+send\s+off.waitlist\s+email/i];
function isAlreadyFlighting(msg: string): boolean {
  return FLIGHTING_PATTERNS.some(re => re.test(msg));
}

// ── CSV cell helper ────────────────────────────────────────────────────────────

function cell(v: string): string {
  return /[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

// ── Main ───────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const raw     = fs.readFileSync(path.resolve(csvFile!), "utf-8");
  const allRows = parseCsv(raw);
  const skip    = new Set(skipList.getAll().map(e => e.domain));
  const TODAY   = new Date().toISOString().slice(0, 10);
  const DESKTOP = path.join(os.homedir(), "Desktop");

  const noRows      = allRows.filter(r => r.screenshot.toLowerCase() === "no");
  const preSkipped  = noRows.filter(r => skip.has(r.domain));
  const eligible    = noRows.filter(r => !skip.has(r.domain));

  console.log(`\n  Screenshot CSV Runner`);
  console.log(`  ─────────────────────`);
  console.log(`  Total rows      : ${allRows.length}`);
  console.log(`  Screenshot = No : ${noRows.length}`);
  console.log(`  Pre-skipped     : ${preSkipped.length}`);
  console.log(`  Eligible        : ${eligible.length}\n`);

  if (dryRun) {
    console.log("  [Dry run] Eligible domains:");
    eligible.forEach(r => console.log(`    • ${r.domain}`));
    console.log("\n  [Dry run] Pre-skipped domains:");
    preSkipped.forEach(r => console.log(`    • ${r.domain} — ${skip.has(r.domain) ? "in skip list" : ""}`));
    return;
  }

  if (!eligible.length) {
    console.log("  Nothing to run.\n");
    return;
  }

  const opts: ApiCheckOptions = {
    autoQuery:    true,
    forceRefresh: forceRefresh,
    screenshot:   !noScreenshot,
    emailAssets:  emailAssets,
    device:       "desktop",
    headless:     true,
  };

  const results: RowResult[] = [
    ...preSkipped.map(r => ({ ...r, status: "skipped_existing" as RowStatus })),
  ];

  const CONCURRENCY = 4;
  const queue       = [...eligible];
  let done = 0;

  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
      while (queue.length > 0) {
        const row = queue.shift()!;

        // Skip if already captured today
        if (skipToday && fs.existsSync(path.join(DESKTOP, TODAY, row.domain, "after.png"))) {
          results.push({ ...row, status: "skipped_today" });
          done++;
          process.stdout.write(`  [⏭] ${row.domain} — today\n`);
          continue;
        }

        process.stdout.write(`  [→] ${row.domain}\n`);
        const t0 = Date.now();
        const r  = await ScreenshotApi.fetchResult(row.domain, opts);
        const ms = Date.now() - t0;
        done++;

        if (r.ok) {
          results.push({ ...row, status: "done", durationMs: ms });
          process.stdout.write(`  [✔] ${row.domain} — ${(ms / 1000).toFixed(1)}s\n`);
        } else {
          const reason = r.failReason ?? r.error ?? "Unknown";
          if (isAlreadyFlighting(reason)) {
            results.push({ ...row, status: "skipped_new", failReason: reason, durationMs: ms });
            await skipList.upsert(row.domain, reason, "auto_detected", {
              projectId: row.projectId || undefined,
              platform:  row.platform  || undefined,
            });
            process.stdout.write(`  [⚡] ${row.domain} — skip-listed: ${reason}\n`);
          } else {
            results.push({ ...row, status: "failed", failReason: reason, durationMs: ms });
            process.stdout.write(`  [✖] ${row.domain} — ${reason}\n`);
          }
        }

        const pct = Math.round((done / eligible.length) * 100);
        process.stdout.write(`  Progress: ${done}/${eligible.length} (${pct}%)\r`);
      }
    })
  );

  // ── Summary ──────────────────────────────────────────────────────────────────
  const succeeded     = results.filter(r => r.status === "done").length;
  const failed        = results.filter(r => r.status === "failed").length;
  const skipExist     = results.filter(r => r.status === "skipped_existing").length;
  const skipNew       = results.filter(r => r.status === "skipped_new").length;
  const skipToday_cnt = results.filter(r => r.status === "skipped_today").length;

  console.log(`\n\n  ── Results ────────────────`);
  console.log(`  Succeeded    : ${succeeded}`);
  console.log(`  Failed       : ${failed}`);
  console.log(`  Skip (list)  : ${skipExist}`);
  console.log(`  Skip (new)   : ${skipNew}`);
  console.log(`  Skip (today) : ${skipToday_cnt}`);
  console.log(`  ───────────────────────────`);
  console.log(`  Total        : ${results.length}\n`);

  // ── Write output CSV ──────────────────────────────────────────────────────────
  const ts      = new Date().toISOString().slice(0, 10);
  const outPath = outFile
    ? path.resolve(outFile)
    : path.join(process.cwd(), "reports", `screenshot-csv-${ts}.csv`);

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const csvOut = [
    "#,domain,advertiserId,projectId,platform,status,failReason,durationMs",
    ...results.map((r, i) =>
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
    ),
  ].join("\r\n");
  fs.writeFileSync(outPath, csvOut, "utf-8");
  console.log(`  Report saved: ${outPath}\n`);
}

main().catch(e => { console.error("Fatal:", e); process.exit(1); });
