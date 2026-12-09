/**
 * tools/modules/screenshot.ts  (ns = "ss")
 *
 * Screenshot capture module for the Brand Agent Tool Hub.
 *
 * Data model — one SiteRun per site:
 *   apiOutcome   : success | failed | skipped
 *   manualOutcome: success | failed   (only set when apiOutcome === 'failed')
 *   outcome      : passed_api | passed_manual | failed | skipped | pending
 *
 * SSE event types:
 *   log          — { type:'log',    line, level? }
 *   site_update  — { type:'site_update', run:SiteRun, progress? }
 *   api_done     — { type:'api_done',    success, summary }
 *   manual_done  — { type:'manual_done', success, summary, reportReady? }
 */

import * as http  from "http";
import * as https from "https";
import * as httpM from "http";
import * as fs    from "fs";
import * as path  from "path";
import * as cp    from "child_process";
import * as os    from "os";
import {
  ScreenshotApi,
  ApiCheckOptions,
  buildApiUrl,
} from "../../src/helpers/ScreenshotApi";
import { BroadcastFn, readBody, jsonRes, stripAnsi } from "./shared";

// ── Types ─────────────────────────────────────────────────────────────────────

export type ApiOutcome    = "success" | "failed" | "skipped";
export type ManualOutcome = "success" | "failed";
export type FinalOutcome  = "passed_api" | "passed_manual" | "failed" | "skipped" | "pending" | "running";

export interface SiteRun {
  shopId:          string;
  startedAt:       string;
  completedAt?:    string;

  // ── API phase ──────────────────────────────────────────────────────────────
  apiOutcome:      ApiOutcome;
  apiReason?:      string;       // human-readable failure reason from API
  apiDurationMs?:  number;
  apiHtmlUrl?:     string;
  screenshotUrl?:  string;       // remote PNG URL for proxy fallback

  // ── Manual phase (only populated when apiOutcome === 'failed') ─────────────
  manualOutcome?:  ManualOutcome;
  manualReason?:   string;       // human-readable failure reason from Playwright

  // ── Final computed outcome ─────────────────────────────────────────────────
  outcome:         FinalOutcome;
}

function computeOutcome(run: Pick<SiteRun, "apiOutcome" | "manualOutcome">): FinalOutcome {
  if (run.apiOutcome === "skipped")              return "skipped";
  if (run.apiOutcome === "success")              return "passed_api";
  if (run.manualOutcome === "success")           return "passed_manual";
  if (run.manualOutcome === "failed")            return "failed";
  return "pending";   // API failed, manual not yet run
}

// ── Factory ───────────────────────────────────────────────────────────────────

export function createSsModule(broadcast: BroadcastFn) {
  const DESKTOP  = path.join(os.homedir(), "Desktop");
  const ROOT     = path.join(__dirname, "..", "..");
  const RUNS_DIR = path.join(__dirname, "..", "data", "runs");

  const runs: SiteRun[] = [];
  let   running    = false;
  let   manRunning = false;
  let   currentRunId = "";

  // ── Helpers ────────────────────────────────────────────────────────────────

  function today(): string { return new Date().toISOString().slice(0, 10); }

  function exists(shopId: string): boolean {
    return fs.existsSync(path.join(DESKTOP, today(), shopId, "after.png"));
  }

  function log(line: string, level?: string): void {
    broadcast("ss", { type: "log", line, level });
  }

  /**
   * After a successful API call, try to save the screenshot locally so /ss/image/ can serve it.
   * Handles three formats: URL field, PNG URL scan, base64 PNG.
   */
  async function saveScreenshot(shopId: string, data: Record<string, unknown>): Promise<void> {
    const folder = path.join(DESKTOP, today(), shopId);
    const dest   = path.join(folder, "after.png");
    if (fs.existsSync(dest)) return;

    // 1. Check known URL fields, then scan all string values for a PNG URL
    const urlKeys = ["screenshotUrl", "imageUrl", "screenshot_url", "image_url", "url"];
    let imgUrl: string | undefined;
    for (const key of urlKeys) {
      const v = data[key];
      if (typeof v === "string" && v.startsWith("http")) { imgUrl = v; break; }
    }
    if (!imgUrl) {
      for (const v of Object.values(data)) {
        if (typeof v === "string" && /^https?:\/\/.+\.png/i.test(v)) { imgUrl = v; break; }
      }
    }

    if (imgUrl) {
      try {
        const buf = await new Promise<Buffer>((resolve, reject) => {
          const mod = imgUrl!.startsWith("https") ? https : httpM;
          (mod as typeof https).get(imgUrl!, { timeout: 30_000 }, (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end",  () => resolve(Buffer.concat(chunks)));
          }).on("error", reject)
            .on("timeout", () => reject(new Error("image download timeout")));
        });
        fs.mkdirSync(folder, { recursive: true });
        fs.writeFileSync(dest, buf);
      } catch { /* silent — fallback proxy handles this */ }
      return;
    }

    // 2. Check for base64 PNG in known fields
    const b64Keys = ["screenshot", "image", "screenshotBase64", "imageBase64"];
    for (const key of b64Keys) {
      const v = data[key];
      if (typeof v !== "string") continue;
      const raw = v.startsWith("data:image/") ? v.split(",")[1] : v;
      if (raw && /^[A-Za-z0-9+/]/.test(raw)) {
        try {
          fs.mkdirSync(folder, { recursive: true });
          fs.writeFileSync(dest, Buffer.from(raw, "base64"));
        } catch { /* silent */ }
        return;
      }
    }
  }

  /** Parse site name from a structured Logger line emitted by screenshot-fallback.spec.ts. */
  function parseSite(line: string): string | null {
    const m = line.match(/\[ScreenshotFallback\](?:\s+ERROR:)?\s+\[([^\]]+)\]/);
    return m ? m[1] : null;
  }

  /** Generate a sortable run ID from the current timestamp. */
  function makeRunId(): string {
    const d = new Date();
    const p = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth()+1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
  }

  /** Best-effort: fetch the HTML output for one site from the Azure API and cache it locally. */
  async function saveHtmlFragment(runId: string, shopId: string, htmlUrl: string): Promise<void> {
    const dir  = path.join(RUNS_DIR, runId, "html-fragments");
    const dest = path.join(dir, `${shopId}.html`);
    if (fs.existsSync(dest)) return;
    const buf = await new Promise<Buffer>((resolve, reject) => {
      const mod = htmlUrl.startsWith("https") ? https : httpM;
      (mod as typeof https).get(htmlUrl, { timeout: 30_000 }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end",  () => resolve(Buffer.concat(chunks)));
      }).on("error", reject).on("timeout", () => reject(new Error("timeout")));
    });
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(dest, buf);
  }

  /** Derive a triage classification from the run's failure reasons. */
  function classifyTriage(run: SiteRun): { classification: string; signals: string[] } {
    if (run.outcome === "skipped") return { classification: "skipped", signals: [] };
    if (run.outcome === "passed_api" || run.outcome === "passed_manual")
      return { classification: "passed", signals: [] };

    const text = `${run.apiReason ?? ""} ${run.manualReason ?? ""}`;
    const signals: string[] = [];
    if (/timeout|timed out/i.test(text))              signals.push("api-timeout");
    if (/5\d{2}|server error|internal/i.test(text))   signals.push("server-error");
    if (/password|protected|login required/i.test(text)) signals.push("password-wall");
    if (/coming.?soon|maintenance/i.test(text))       signals.push("coming-soon");
    if (/404|not found/i.test(text))                  signals.push("not-found");
    if (/locator|selector|getBy/i.test(text))         signals.push("selector-failure");
    if (/wait.*timeout|timeout.*wait/i.test(text))    signals.push("wait-timeout");
    if (/no javascript|shopify globals missing|page\.evaluate failed/i.test(text)) signals.push("no-js");
    if (!signals.length && run.apiOutcome === "failed") signals.push("api-failed");

    const siteSignals = ["api-timeout","server-error","password-wall","coming-soon","not-found","api-failed","no-js"];
    const testSignals = ["selector-failure","wait-timeout"];
    return {
      classification: signals.some(s => siteSignals.includes(s)) ? "site-issue"
                    : signals.some(s => testSignals.includes(s)) ? "test-issue"
                    : "unknown",
      signals,
    };
  }

  /** Write (or overwrite) the run manifest to disk. Called at end of API phase and again after manual phase. */
  async function saveManifest(runId: string): Promise<void> {
    try {
      const dir = path.join(RUNS_DIR, runId);
      fs.mkdirSync(dir, { recursive: true });

      const passedApi    = runs.filter(r => r.outcome === "passed_api").length;
      const passedManual = runs.filter(r => r.outcome === "passed_manual").length;
      const failed       = runs.filter(r => r.outcome === "failed").length;
      const skipped      = runs.filter(r => r.outcome === "skipped").length;

      const sites = runs.map(r => {
        const fragPath = path.join(RUNS_DIR, runId, "html-fragments", `${r.shopId}.html`);
        return {
          shopId:         r.shopId,
          outcome:        r.outcome,
          apiOutcome:     r.apiOutcome,
          manualOutcome:  r.manualOutcome,
          apiReason:      r.apiReason,
          manualReason:   r.manualReason,
          apiDurationMs:  r.apiDurationMs,
          apiHtmlUrl:     r.apiHtmlUrl,
          startedAt:      r.startedAt,
          completedAt:    r.completedAt,
          screenshotPath: path.join(DESKTOP, today(), r.shopId, "after.png"),
          apiHtmlPath:    fs.existsSync(fragPath) ? fragPath : undefined,
          triage:         classifyTriage(r),
        };
      });

      const manifest = {
        runId,
        date:        today(),
        completedAt: new Date().toISOString(),
        summary:     { total: runs.length, passedApi, passedManual, failed, skipped },
        sites,
      };
      fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(manifest, null, 2));
    } catch { /* silent — report viewer degrades gracefully */ }
  }

  // ── Core functions ─────────────────────────────────────────────────────────

  async function worker(
    queue: string[],
    opts:  ApiCheckOptions,
    ctr:   { done: number; errors: number; total: number },
  ): Promise<void> {
    while (queue.length > 0) {
      const shopId  = queue.shift()!;
      const now     = new Date().toISOString();
      const htmlUrl = buildApiUrl(shopId, {
        autoQuery:    opts.autoQuery    ?? true,
        forceRefresh: opts.emailAssets  ? true : (opts.forceRefresh ?? false),
        screenshot:   opts.screenshot   ?? true,
        device:       opts.device       ?? "desktop",
        emailAssets:  opts.emailAssets  ?? false,
        headless:     opts.headless     ?? true,
      }, "html");

      log(`[→] ${shopId}`);
      broadcast("ss", { type: "site_update", run: {
        shopId, startedAt: now, apiOutcome: "failed" as ApiOutcome,
        outcome: "running",
      } as SiteRun });

      const t0 = Date.now();
      const r  = await ScreenshotApi.fetchResult(shopId, opts);
      const ms = Date.now() - t0;

      ctr.done++;
      if (!r.ok) ctr.errors++;
      if (r.ok && r.data) saveScreenshot(shopId, r.data).catch(() => {});
      if (r.ok && htmlUrl) saveHtmlFragment(currentRunId, shopId, htmlUrl).catch(() => {});

      // Extract remote PNG URL from API response for proxy fallback
      let screenshotUrl: string | undefined;
      if (r.ok && r.data) {
        const data = r.data as Record<string, unknown>;
        const urlKeys = ["screenshotUrl", "imageUrl", "screenshot_url", "image_url", "url"];
        for (const key of urlKeys) {
          const v = data[key];
          if (typeof v === "string" && v.startsWith("http")) { screenshotUrl = v; break; }
        }
        if (!screenshotUrl) {
          for (const v of Object.values(data)) {
            if (typeof v === "string" && /^https?:\/\/.+\.png/i.test(v)) { screenshotUrl = v; break; }
          }
        }
      }

      const run: SiteRun = {
        shopId,
        startedAt:    now,
        completedAt:  new Date().toISOString(),
        apiOutcome:   r.ok ? "success" : "failed",
        apiReason:    r.ok ? undefined : (r.failReason ?? r.error ?? "Unknown"),
        apiDurationMs: ms,
        apiHtmlUrl:   htmlUrl,
        screenshotUrl,
        outcome:      r.ok ? "passed_api" : "pending",
      };

      runs.push(run);

      const logLine = r.ok
        ? `[✔] ${shopId} — ${(ms / 1000).toFixed(1)}s`
        : `[✖] ${shopId} — ${run.apiReason}`;
      log(logLine);

      broadcast("ss", {
        type:     "site_update",
        run,
        progress: { done: ctr.done, total: ctr.total },
      });
    }
  }

  async function runJob(shopIds: string[], opts: ApiCheckOptions, skipIfExists = true): Promise<void> {
    if (running) { log("[Tool] Already running — please wait."); return; }
    running    = true;
    manRunning = false;  // reset stale manual lock from any prior run
    runs.length = 0;
    currentRunId = makeRunId();

    const skipped = skipIfExists ? shopIds.filter(id => exists(id)) : [];
    const toRun   = skipIfExists ? shopIds.filter(id => !exists(id)) : [...shopIds];

    for (const s of skipped) {
      const run: SiteRun = {
        shopId: s, startedAt: new Date().toISOString(),
        apiOutcome: "skipped", outcome: "skipped",
      };
      runs.push(run);
      log(`[⏭] ${s} — local file exists, skipping`);
      broadcast("ss", { type: "site_update", run });
    }

    if (!toRun.length) {
      broadcast("ss", {
        type: "api_done", success: true,
        summary: { total: shopIds.length, passedApi: 0, failed: 0, skipped: skipped.length },
      });
      running = false;
      return;
    }

    log(`[Tool] Starting ${toRun.length} site(s) · 4 workers`);
    const queue = [...toRun];
    const ctr   = { done: 0, errors: 0, total: toRun.length };

    try {
      await Promise.all(
        Array.from({ length: Math.min(4, toRun.length) }, () => worker(queue, opts, ctr))
      );
    } catch (e) {
      log(`[Tool] Worker error: ${e}`);
    } finally {
      running = false;
    }

    saveManifest(currentRunId).catch(() => {});

    broadcast("ss", {
      type:    "api_done",
      success: ctr.errors === 0,
      summary: {
        total:     ctr.total,
        passedApi: ctr.done - ctr.errors,
        failed:    ctr.errors,
        skipped:   skipped.length,
      },
    });
  }

  function runManual(shopIds: string[], headless = true): void {
    if (manRunning) { log("[Manual] Already running."); return; }
    manRunning = true;

    // Seed runs for any shopId not already present (Manual Only mode / post-reset).
    for (const id of shopIds) {
      if (!runs.find(r => r.shopId === id)) {
        runs.push({
          shopId:     id,
          startedAt:  new Date().toISOString(),
          apiOutcome: "failed",
          apiReason:  "Manual Only mode",
          outcome:    "pending",
        });
      }
    }

    log(`[Manual] Starting Playwright for ${shopIds.length} site(s)…`);

    const cmd  = `npx playwright test tests/screenshot-fallback.spec.ts --project=Chrome${headless ? "" : " --headed"}`;
    const proc = cp.spawn(cmd, [], {
      env:         { ...process.env, SKIP_API: "true", GREP_SITES: shopIds.join(","), NO_OPEN_REPORT: "1", PLAYWRIGHT_HTML_OPEN: "never" },
      cwd:         ROOT,
      shell:       true,
      windowsHide: true,
    });

    const failPatterns: [RegExp][] = [
      [/Site check failed:\s*(.+)/],
      [/Capture failed:\s*(.+)/],
      [/Failed to open chat:\s*(.+)/],
    ];

    const handle = (raw: string): void => {
      const line = stripAnsi(raw).trim();
      if (!line) return;

      log(`[Manual] ${line}`);
      const site = parseSite(line);
      if (!site) return;

      const run = runs.find(r => r.shopId === site);

      // ── Success ─────────────────────────────────────────────────────────────
      if (/✔ (left|middle|right) — cart:/.test(line) || /✔ \d+ suggestion/.test(line)) {
        if (run && run.manualOutcome !== "success") {
          run.manualOutcome = "success";
          run.outcome       = "passed_manual";
          run.completedAt   = new Date().toISOString();
          broadcast("ss", { type: "site_update", run });
        }
        return;
      }

      // ── Failure ─────────────────────────────────────────────────────────────
      for (const [re] of failPatterns) {
        const m = line.match(re);
        if (m && run && !run.manualOutcome) {
          run.manualOutcome = "failed";
          run.manualReason  = m[1]?.trim();
          run.outcome       = computeOutcome(run);
          run.completedAt   = new Date().toISOString();
          broadcast("ss", { type: "site_update", run });
          return;
        }
      }
    };

    proc.stdout.on("data", (c: Buffer) => c.toString().split(/\r?\n/).forEach(handle));
    proc.stderr.on("data", (c: Buffer) => c.toString().split(/\r?\n/).forEach(handle));

    proc.on("error", (err) => {
      log(`[Manual] Spawn error: ${err.message}`, "error");
      manRunning = false;
      broadcast("ss", {
        type:    "manual_done",
        success: false,
        summary: { passedManual: 0, failedFinal: shopIds.length },
      });
    });

    proc.on("close", (code) => {
      manRunning = false;

      // Settle any API-failed sites with no manual result yet — check disk
      // (saveManifest called again below after outcomes are resolved)
      for (const run of runs) {
        if (run.apiOutcome === "failed" && !run.manualOutcome) {
          const ok = exists(run.shopId);
          run.manualOutcome = ok ? "success" : "failed";
          run.manualReason  = ok ? undefined : "No result recorded by Playwright";
          run.outcome       = computeOutcome(run);
          run.completedAt   = new Date().toISOString();
          broadcast("ss", { type: "site_update", run });
        }
      }

      const passedManual = runs.filter(r => r.outcome === "passed_manual").length;
      const failedFinal  = runs.filter(r => r.outcome === "failed").length;

      saveManifest(currentRunId).catch(() => {});

      broadcast("ss", {
        type:        "manual_done",
        success:     code === 0,
        summary:     { passedManual, failedFinal },
        reportReady: "/ss/report",
      });
    });
  }

  function genReport(): string {
    const esc = (s: string) =>
      String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;")
                     .replace(/>/g, "&gt;").replace(/"/g, "&quot;");

    const passedApi    = runs.filter(r => r.outcome === "passed_api");
    const passedManual = runs.filter(r => r.outcome === "passed_manual");
    const failed       = runs.filter(r => r.outcome === "failed");
    const skipped      = runs.filter(r => r.outcome === "skipped");
    const captured     = passedApi.length + passedManual.length;

    const badge = {
      passed_api:    `<span class="badge b-api">✔ API</span>`,
      passed_manual: `<span class="badge b-manual">✔ Recovered</span>`,
      failed:        `<span class="badge b-fail">✖ Failed</span>`,
      skipped:       `<span class="badge b-skip">⏭ Skipped</span>`,
    };

    const card = (run: SiteRun): string => {
      const status = run.outcome as keyof typeof badge;
      const imgSrc = (status === "passed_api" || status === "passed_manual")
        ? `/ss/image/${encodeURIComponent(run.shopId)}`
        : "";
      const imgHtml = imgSrc && exists(run.shopId)
        ? `<a href="${esc(imgSrc)}" target="_blank"><img src="${esc(imgSrc)}" alt="${esc(run.shopId)}"/></a>`
        : `<div class="no-img">${status === "failed" ? "✖" : status === "skipped" ? "⏭" : "✔"}</div>`;
      const reasons: string[] = [];
      if (run.apiReason)    reasons.push(`<div class="reason"><b>API:</b> ${esc(run.apiReason)}</div>`);
      if (run.manualReason) reasons.push(`<div class="reason reason-manual"><b>Manual:</b> ${esc(run.manualReason)}</div>`);
      return `<div class="card ${status === "failed" ? "card-fail" : status === "passed_manual" ? "card-manual" : ""}">
        ${imgHtml}
        <div class="card-body">
          <div class="shop-name">${esc(run.shopId)}</div>
          ${badge[status] ?? ""}
          ${reasons.join("")}
        </div>
      </div>`;
    };

    const cards = [
      ...passedApi.map(card),
      ...passedManual.map(card),
      ...skipped.map(card),
      ...failed.map(card),
    ].join("");

    const css = `
      *{box-sizing:border-box;margin:0;padding:0}
      body{font-family:-apple-system,sans-serif;background:#0d1117;color:#e6edf3;padding:24px}
      h1{font-size:20px;margin-bottom:4px}.sub{font-size:13px;color:#8b949e;margin-bottom:20px}
      .stats{display:flex;gap:12px;margin-bottom:24px;flex-wrap:wrap}
      .stat{background:#161b22;border:1px solid #30363d;border-radius:8px;padding:10px 18px;text-align:center}
      .stat .num{font-size:24px;font-weight:700}.stat .lbl{font-size:11px;color:#8b949e;margin-top:2px}
      .s-ok .num{color:#3fb950}.s-manual .num{color:#58a6ff}.s-fail .num{color:#f85149}.s-skip .num{color:#79c0ff}
      .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:14px}
      .card{background:#161b22;border:1px solid #30363d;border-radius:8px;overflow:hidden}
      .card:hover{border-color:#2f81f7}
      .card.card-fail{border-color:rgba(248,81,73,.4)}.card.card-manual{border-color:rgba(88,166,255,.4)}
      .card img{width:100%;height:130px;object-fit:cover;display:block;background:#010409}
      .no-img{width:100%;height:130px;display:flex;align-items:center;justify-content:center;font-size:28px;background:#010409;color:#30363d}
      .card-body{padding:8px 10px;display:flex;flex-direction:column;gap:4px}
      .shop-name{font-size:11px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
      .badge{font-size:9px;font-weight:700;text-transform:uppercase;padding:1px 5px;border-radius:3px;display:inline-block}
      .b-api{background:rgba(63,185,80,.15);color:#3fb950;border:1px solid rgba(63,185,80,.3)}
      .b-manual{background:rgba(88,166,255,.12);color:#58a6ff;border:1px solid rgba(88,166,255,.25)}
      .b-skip{background:rgba(121,192,255,.12);color:#79c0ff;border:1px solid rgba(121,192,255,.25)}
      .b-fail{background:rgba(248,81,73,.12);color:#f85149;border:1px solid rgba(248,81,73,.25)}
      .reason{font-size:10px;color:#f85149;line-height:1.4;word-break:break-word}
      .reason-manual{color:#8b949e}
    `;

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8"/>
  <title>Screenshot Run — ${today()}</title>
  <style>${css}</style>
</head>
<body>
  <h1>📸 Screenshot Run</h1>
  <div class="sub">${today()} · ${runs.length} site(s)</div>
  <div class="stats">
    <div class="stat s-ok"><div class="num">${passedApi.length}</div><div class="lbl">✔ API</div></div>
    <div class="stat s-manual"><div class="num">${passedManual.length}</div><div class="lbl">✔ Recovered</div></div>
    <div class="stat s-skip"><div class="num">${skipped.length}</div><div class="lbl">Skipped</div></div>
    <div class="stat s-fail"><div class="num">${failed.length}</div><div class="lbl">✖ Failed</div></div>
    <div class="stat"><div class="num">${captured}</div><div class="lbl">Captured</div></div>
    <div class="stat"><div class="num">${runs.length}</div><div class="lbl">Total</div></div>
  </div>
  <div class="grid">${cards}</div>
</body>
</html>`;
  }

  // ── Route handler ──────────────────────────────────────────────────────────

  async function handleRoute(
    method:   string,
    pathname: string,
    req:      http.IncomingMessage,
    res:      http.ServerResponse,
  ): Promise<boolean> {

    if (method === "POST" && pathname === "/ss/run") {
      try {
        const b = await readBody(req) as { shopIds?: string[]; options?: ApiCheckOptions; skipIfExists?: boolean };
        const ids = b.shopIds ?? [];
        if (!ids.length) { jsonRes(res, 400, { error: "No shop IDs" }); return true; }
        jsonRes(res, 200, { ok: true, count: ids.length });
        runJob(ids, b.options ?? {}, b.skipIfExists ?? true)
          .catch(e => broadcast("ss", { type: "log", line: `[Tool] Fatal: ${e}`, level: "error" }));
      } catch (e) { jsonRes(res, 400, { error: String(e) }); }
      return true;
    }

    if (method === "POST" && pathname === "/ss/manual") {
      try {
        const b = await readBody(req) as { shopIds?: string[]; headless?: boolean };
        const ids = b.shopIds ?? [];
        if (!ids.length) { jsonRes(res, 400, { error: "No shop IDs" }); return true; }
        jsonRes(res, 200, { ok: true });
        runManual(ids, b.headless ?? true);
      } catch (e) { jsonRes(res, 400, { error: String(e) }); }
      return true;
    }

    if (method === "POST" && pathname === "/ss/reset") {
      running    = false;
      manRunning = false;
      runs.length = 0;
      log("[Tool] State reset.");
      jsonRes(res, 200, { ok: true });
      return true;
    }

    if (method === "GET" && pathname === "/ss/results") {
      jsonRes(res, 200, runs as unknown as object);
      return true;
    }

    if (method === "GET" && pathname === "/ss/report") {
      res.writeHead(200, { "Content-Type": "text/html;charset=utf-8" });
      res.end(genReport());
      return true;
    }

    if (method === "GET" && pathname.startsWith("/ss/image/")) {
      const shopId = decodeURIComponent(pathname.replace("/ss/image/", "").split("?")[0]);
      const file   = path.join(DESKTOP, today(), shopId, "after.png");

      if (fs.existsSync(file)) {
        res.writeHead(200, { "Content-Type": "image/png" });
        res.end(fs.readFileSync(file));
        return true;
      }

      // Proxy remote PNG URL from stored API result if no local file exists
      const stored    = runs.find(r => r.shopId === shopId);
      const remoteUrl = stored?.screenshotUrl;

      if (remoteUrl) {
        const mod = (remoteUrl as string).startsWith("https") ? https : httpM;
        (mod as typeof https).get(remoteUrl as string, { timeout: 15_000 }, (upstream) => {
          res.writeHead(200, { "Content-Type": "image/png" });
          upstream.pipe(res);
        }).on("error", () => { res.writeHead(404); res.end("Not found"); });
      } else {
        res.writeHead(404);
        res.end("Not found");
      }
      return true;
    }

    return false;
  }

  return { handleRoute };
}
