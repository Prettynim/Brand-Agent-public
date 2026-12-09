/**
 * tools/hub-server.ts
 *
 * Merchant Issue Detection — http://localhost:3336
 *
 * One server, one URL — Merchant Issue Detection on SemantIQ data.
 * Each tool is a self-contained module in tools/modules/ behind its own route prefix:
 *
 *   📋  mcp-validation.ts     — daily runs, workbook, TODAY      (/mcp/*)
 *   🔎  discussion-scraper.ts — Ready for Merchant               (/ds/*)  + rfm-offwaitlist.ts (/rfm/*)
 *   🛠  merchant-fixer.ts     — guarded retriggers, webhooks     (/mf/*)
 *   🔦  status-check.ts       — Status & JS                      (/sc/*)
 *   🧩  step-matrix.ts        — Step Matrix                      (/sm/*)
 *   📧  email-ledger.ts       — Email Tools                      (/em/*)
 *
 * 🧰 Testing Tools (one muted entry at the far right of the tab bar, never a main tab):
 *   📸  screenshot.ts     — Screenshot API + Playwright fallback (/ss/*), csv-runner.ts +
 *                            skip-list.ts (/ss/csv/*, /ss/skiplist*), report.ts (/report/*)
 *   🧪  test-runner.ts    — Playwright storefront tests + failure classifier  (/tr/*)
 *   🔍  accessibility.ts  — two-phase storefront scan                         (/ac/*)
 * Team Map was archived on 2026-12-02 (archive/ — Clarity tooling, outside SemantIQ).
 *
 * All modules share a single SSE channel (/events), events namespaced by { ns }.
 *
 * Run:
 *   npm run hub
 *   npx ts-node --project tools/tsconfig.json tools/hub-server.ts
 */

import * as http from "http";
import * as path from "path";
import * as cp   from "child_process";
import { serveFile, jsonRes } from "./modules/shared";
import { createMcpModule }    from "./modules/mcp-validation";
import { createSsModule }     from "./modules/screenshot";      // 🧰 Testing Tools
import { createCsvModule }    from "./modules/csv-runner";      // 🧰 Testing Tools
import { createReportModule } from "./modules/report";          // 🧰 Testing Tools
import { createTrModule }     from "./modules/test-runner";     // 🧰 Testing Tools
import { createAcModule }     from "./modules/accessibility";   // 🧰 Testing Tools
import { createDsModule }     from "./modules/discussion-scraper";
import { createMfModule }     from "./modules/merchant-fixer";
import { createScModule }     from "./modules/status-check";
import { createSmModule }     from "./modules/step-matrix";
import { createEmModule }     from "./modules/email-ledger";
import { createRfmModule }    from "./modules/rfm-offwaitlist";
import { minutesSinceLastSnapshot } from "./modules/case-log";
import { loadRuns, loadLedger, guardConfig, dateKeyOf } from "./modules/retrigger-guard";

const PORT       = Number(process.env.HUB_PORT) || 3336;   // HUB_PORT: a second instance for testing
const PUBLIC     = path.join(__dirname, "public");
const SITES_JSON = path.join(__dirname, "..", "test-data", "sites.json");

// ── Shared SSE ────────────────────────────────────────────────────────────────

const clients: http.ServerResponse[] = [];

function broadcast(ns: string, payload: object): void {
  const msg = `data: ${JSON.stringify({ ns, ...payload })}\n\n`;
  for (const client of [...clients]) {
    try { client.write(msg); } catch { /* client disconnected */ }
  }
}

// ── Modules ───────────────────────────────────────────────────────────────────

const mcp    = createMcpModule(broadcast);
const ss     = createSsModule(broadcast);               // 🧰 Testing Tools
const csv    = createCsvModule(broadcast);              // 🧰 Testing Tools
const report = createReportModule(broadcast);           // 🧰 Testing Tools
const tr     = createTrModule(broadcast, SITES_JSON);   // 🧰 Testing Tools
const ac     = createAcModule(broadcast);               // 🧰 Testing Tools
const ds     = createDsModule(broadcast);
const mf     = createMfModule(broadcast);
const sc     = createScModule(broadcast);
const sm     = createSmModule(broadcast);
const em     = createEmModule(broadcast);
const rfm    = createRfmModule(broadcast);

// ── HTTP Server ───────────────────────────────────────────────────────────────

async function route(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const url      = new URL(req.url ?? "/", `http://localhost:${PORT}`);
  const method   = req.method ?? "GET";
  const pathname = url.pathname;

  res.setHeader("Access-Control-Allow-Origin", "*");

  // ── Hub UI ─────────────────────────────────────────────────────────────────
  if (method === "GET" && pathname === "/") {
    serveFile(path.join(PUBLIC, "hub.html"), "text/html; charset=utf-8", res);
    return;
  }

  // ── Clarity Email Admin ────────────────────────────────────────────────────
  if (method === "GET" && pathname === "/clarity") {
    serveFile(path.join(PUBLIC, "clarity.html"), "text/html; charset=utf-8", res);
    return;
  }

  // ── SSE endpoint (shared across all modules) ───────────────────────────────
  if (method === "GET" && pathname === "/events") {
    res.writeHead(200, {
      "Content-Type":  "text/event-stream",
      "Cache-Control": "no-cache",
      "Connection":    "keep-alive",
    });
    res.write(`data: ${JSON.stringify({ connected: true })}\n\n`);
    clients.push(res);
    req.on("close", () => {
      const i = clients.indexOf(res);
      if (i >= 0) clients.splice(i, 1);
    });
    return;
  }

  // ── Retrigger guard — run log + throttle status (tracks every Hub GUI run) ──
  if (method === "GET" && pathname === "/guard/runs") {
    const tool  = url.searchParams.get("tool") ?? "";
    const limit = Math.max(1, Math.min(500, Number(url.searchParams.get("limit")) || 100));
    const runs  = loadRuns().filter(r => !tool || r.tool === tool).slice(-limit).reverse();
    jsonRes(res, 200, { runs });
    return;
  }
  if (method === "GET" && pathname === "/guard/status") {
    const cfg    = guardConfig();
    const runs   = loadRuns();
    const ledger = loadLedger();
    const today  = dateKeyOf();
    const cutoff = Date.now() - 3600_000;
    const writeRunsToday = (tool: string) =>
      runs.filter(r => r.tool === tool && !r.dryRun && r.dateKey === today && r.submitted > 0).length;
    jsonRes(res, 200, {
      config: { maxRunsPerDay: cfg.maxRunsPerDay, cooldownHours: cfg.cooldownHours, hourlyCap: cfg.hourlyCap, minDelayMs: cfg.minDelayMs, guardedKinds: [...cfg.guardedKinds] },
      today,
      hourlyUsed:   ledger.filter(e => Date.parse(e.ts) >= cutoff).length,
      writeRunsToday: { "merchant-fixer": writeRunsToday("merchant-fixer") },
      totalSubmissions: ledger.length,
    });
    return;
  }

  // ── Module route delegation ────────────────────────────────────────────────
  if (pathname.startsWith("/mcp/")    && await mcp.handleRoute(method, pathname, req, res))    return;
  // 🧰 Testing Tools — csv shares the /ss/ prefix for skip-list + csv sub-routes, so it is checked first
  if (pathname.startsWith("/ss/csv/")     && await csv.handleRoute(method, pathname, req, res))    return;
  if (pathname.startsWith("/ss/skiplist") && await csv.handleRoute(method, pathname, req, res))    return;
  if (pathname.startsWith("/ss/")     && await ss.handleRoute(method, pathname, req, res))     return;
  if (pathname.startsWith("/report/") && await report.handleRoute(method, pathname, req, res)) return;
  if (pathname.startsWith("/tr/")     && await tr.handleRoute(method, pathname, req, res))     return;   // 🧰 Testing Tools
  if (pathname.startsWith("/ac/")     && await ac.handleRoute(method, pathname, req, res))     return;   // 🧰 Testing Tools
  if (pathname.startsWith("/ds/")     && await ds.handleRoute(method, pathname, req, res))     return;
  if (pathname.startsWith("/mf/")     && await mf.handleRoute(method, pathname, req, res))     return;
  if (pathname.startsWith("/sc/")     && await sc.handleRoute(method, pathname, req, res))     return;
  if (pathname.startsWith("/sm/")     && await sm.handleRoute(method, pathname, req, res))     return;
  if (pathname.startsWith("/em/")     && await em.handleRoute(method, pathname, req, res))     return;
  if (pathname.startsWith("/rfm/")    && await rfm.handleRoute(method, pathname, req, res))    return;

  res.writeHead(404);
  res.end("Not found");
}

// A route that throws answers 500 with the reason — it does NOT take the hub down. Before
// this, one bad export (an over-limit xlsx cell) became an unhandled rejection, Node exited
// with code 1, and every tab's in-memory results were lost with it.
const server = http.createServer(async (req, res) => {
  try {
    await route(req, res);
  } catch (e) {
    console.error(`  [hub] ${req.method} ${req.url} failed:\n${(e as Error)?.stack ?? e}`);
    if (!res.headersSent) jsonRes(res, 500, { error: String(e).split("\n")[0], route: req.url });
    else res.end();
  }
});

process.on("unhandledRejection", e => {
  console.error(`  [hub] unhandled rejection (hub kept alive):\n${(e as Error)?.stack ?? e}`);
});

server.listen(PORT, () => {
  console.log(`\n  ╔══════════════════════════════════════╗`);
  console.log(`  ║  Merchant Issue Detection            ║`);
  console.log(`  ║  http://localhost:${PORT}              ║`);
  console.log(`  ║                                      ║`);
  console.log(`  ║  MCP · Merchant Fixer · Step Matrix  ║`);
  console.log(`  ║  Status & JS · Ready for Merchant    ║`);
  console.log(`  ║  Email Tools · 🧰 Testing (SS·TR·AC)  ║`);
  console.log(`  ╚══════════════════════════════════════╝\n`);

  if (!process.env.ELECTRON_RUN) {
    const url = `http://localhost:${PORT}`;
    if (process.platform === "win32") {
      cp.exec(`start "" "${url}"`, { windowsHide: true });
    } else {
      cp.exec(process.platform === "darwin" ? `open "${url}"` : `xdg-open "${url}"`);
    }
  }

  // ── Case-log collection on hub launch ────────────────────────────────────────
  // Every hub launch pulls the live SemantIQ dataset and records merchant case
  // lifecycle changes into tools/data/case-log.csv, in the background (never blocks
  // startup). This lets you run the hub several times a day and capture resolutions
  // as they happen. A short throttle (CASE_LOG_THROTTLE_MIN, default 2) suppresses
  // rapid crash/watchdog restart-loops so the API isn't hammered. CASE_LOG=off
  // disables. The self-POST triggers /mcp/live → enrichment → snapshotCaseLog().
  if (process.env.CASE_LOG !== "off") {
    try {
      const throttleMin = Number(process.env.CASE_LOG_THROTTLE_MIN ?? 2);
      const sinceMin    = minutesSinceLastSnapshot();
      if (sinceMin !== null && sinceMin < throttleMin) {
        console.log(`  [case-log] last snapshot ${sinceMin.toFixed(1)} min ago (< ${throttleMin} min throttle) — skipping auto-collect\n`);
      } else {
        console.log("  [case-log] collecting merchant case snapshot from SemantIQ (background)…\n");
        const r = http.request(
          // CASE_LOG_SKIP_WEBHOOKS=1 — the webhook endpoint stalls (504s, 2026-11-25); the
          // auto-run then reads webhooks NOT CHECKED instead of sitting on retries.
          { host: "localhost", port: PORT, method: "POST", headers: { "Content-Length": 0 },
            path: "/mcp/live" + (/^(1|true|yes)$/i.test(process.env.CASE_LOG_SKIP_WEBHOOKS ?? "") ? "?skipWebhooks=1" : "") },
          resp => resp.resume(),
        );
        r.on("error", e => console.log(`  [case-log] auto-collect failed: ${e.message}`));
        r.end();
      }
    } catch (e) {
      console.log(`  [case-log] auto-collect error: ${String(e).split("\n")[0]}`);
    }
  }
});
