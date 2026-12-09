/**
 * tools/modules/accessibility.ts  (ns = "ac")
 *
 * Accessibility scanner module for the Brand Agent Tool Hub.
 *
 * Two-phase scan:
 *   Phase 1 — HTTP pre-filter (10 concurrent, no browser)
 *     ADVISORY ONLY. The single terminal verdict here is a hard network failure
 *     on every candidate hostname; anything that returned bytes goes to Phase 2.
 *
 *   Phase 2 — Browser check (5 concurrent, Playwright Chromium) — AUTHORITATIVE
 *     Structural barrier detection + Brand Agent chat widget presence.
 *
 * All classification lives in ./site-verdict — see that file for the false-positive
 * audit (2026-08-12) this design comes from.
 *
 * Results are accumulated in memory and can be exported as a 3-sheet Excel file.
 */

import * as http  from "http";
import * as https from "https";
import * as httpM from "http";
import * as fs    from "fs";
import * as path  from "path";
import * as XLSX  from "xlsx";
import { URL as NodeURL } from "url";
import type { Browser, Page } from "playwright-core";
import { BroadcastFn, readBody, jsonRes, writeXlsx } from "./shared";
import { chunk as splitParts, chunkNote, prependRunStatus, SPLIT_SIZE } from "./split-run";
import {
  HTTP_TIMEOUT_MS, NAV_TIMEOUT_MS, NAV_RETRY_MS, CHALLENGE_WAIT_MS,
  BOT_CHALLENGE_RE, resolveHost, preFilter, collectEvidence, classifyRendered,
  dismissInterstitials, waitForContent, waitOutChallenge, captureShot, readVisible, describePage,
  withDeadline, SITE_BUDGET_MS,
  type Verdict, type PreFilter,
} from "./site-verdict";

// ── Types ─────────────────────────────────────────────────────────────────────

export interface AcRow {
  num:        number;
  domain:     string;
  fullUrl:    string;
  verdict:    Verdict;
  chatWidget: "YES" | "NO" | "N/A" | "SKIPPED";
  httpStatus: string;
  loadTimeMs: number | string;
  reason:     string;
  finalUrl:   string;
  pageTitle:  string;
  scanDate:   string;
  /** Why the classifier decided this — makes every verdict auditable. */
  evidence:   string;
  /** What was actually on screen — title, headings, buttons, visible text. */
  observed:   string;
  /** Path to the screenshot captured for every non-ACCESSIBLE verdict. */
  screenshot: string;
}

interface HttpResult {
  code?:         number;
  body?:         string;
  sslError?:     boolean;
  dnsError?:     boolean;
  connectError?: boolean;
  timedOut?:     boolean;
}

interface P2Result {
  verdict: Verdict; reason: string; evidence: string;
  observed: string; screenshot: string;
  pageTitle: string; finalUrl: string; chatWidget: "YES" | "NO" | "N/A"; loadTimeMs: number;
}

// ── Constants ─────────────────────────────────────────────────────────────────

const HTTP_TIMEOUT = HTTP_TIMEOUT_MS;
const MAX_BODY     = 80_000;
const MAX_REDIR    = 5;

const SSL_CODES = [
  "DEPTH_ZERO_SELF_SIGNED_CERT", "CERT_HAS_EXPIRED", "ERR_TLS_CERT_ALTNAME_INVALID",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "CERT_UNTRUSTED", "SELF_SIGNED_CERT_IN_CHAIN",
  "ERR_CERT_AUTHORITY_INVALID", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "ERR_SSL_WRONG_VERSION_NUMBER",
];

const DNS_CODES = ["ENOTFOUND", "EAI_AGAIN", "EAI_NONAME"];

// ── HTTP helper ───────────────────────────────────────────────────────────────

function httpGet(urlStr: string, redirectsLeft = MAX_REDIR): Promise<HttpResult> {
  return new Promise(resolve => {
    let parsed: NodeURL;
    try { parsed = new NodeURL(urlStr); }
    catch { return resolve({ dnsError: true }); } // invalid/unparseable URL → treat as DNS failure

    const isHttps = parsed.protocol === "https:";
    const mod     = isHttps ? https : httpM;
    const opts: https.RequestOptions = {
      hostname: parsed.hostname,
      port:     parsed.port || (isHttps ? "443" : "80"),
      path:     (parsed.pathname || "/") + parsed.search,
      method:   "GET",
      timeout:  HTTP_TIMEOUT,
      headers:  {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124 Safari/537.36",
        "Accept":     "text/html,*/*;q=0.8",
        "Connection": "close",
      },
      rejectUnauthorized: true,
    };

    const req = (mod as typeof https).request(opts, res => {
      const status = res.statusCode ?? 0;

      // Follow redirects
      if (status >= 300 && status < 400 && res.headers.location && redirectsLeft > 0) {
        res.resume();
        try {
          httpGet(new NodeURL(res.headers.location, urlStr).toString(), redirectsLeft - 1).then(resolve);
        } catch { resolve({ code: status }); }
        return;
      }

      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        body += chunk;
        if (body.length >= MAX_BODY) { req.destroy(); resolve({ code: status, body: body.slice(0, MAX_BODY) }); }
      });
      res.on("end", () => resolve({ code: status, body }));
    });

    req.on("timeout", () => { req.destroy(); resolve({ timedOut: true }); });
    req.on("error",   (e: NodeJS.ErrnoException) => {
      const code = e.code ?? "";
      const msg  = (e.message ?? "").toLowerCase();
      if (SSL_CODES.includes(code) || msg.includes("ssl") || msg.includes("certificate")) {
        resolve({ sslError: true });
      } else if (DNS_CODES.includes(code)) {
        resolve({ dnsError: true });
      } else {
        resolve({ connectError: true });
      }
    });
    req.end();
  });
}

// ── Phase 1: HTTP pre-filter (advisory) ───────────────────────────────────────

/**
 * Bare HTTP is only a cheap pre-filter. It never reads page wording and never
 * condemns a store on a status code — Shopify answers this client with 429
 * challenges and transient 5xx while a real browser gets HTTP 200 and a full
 * storefront. See ./site-verdict for the audit.
 */
async function phase1(url: string): Promise<PreFilter> {
  const clean = (() => { try { const u = new NodeURL(url); u.search = ""; return u.toString(); } catch { return url; } })();
  const r = await httpGet(clean);
  // `url` was already rewritten to a DNS-resolvable host by resolveTarget().
  return preFilter(r, true);
}

// ── Phase 2: Browser check ────────────────────────────────────────────────────

// Brand Agent chat widget entry point locators (same set as ChatAgent.ts)
const CHAT_LOCATORS = [
  (page: Page) => page.getByRole("group", { name: /shopping.?agent/i }).getByRole("button").first(),
  (page: Page) => page.locator("#ads-agent-host button").first(),
  (page: Page) => page.locator("[id*='ads-agent'] button,[class*='ads-agent'] button").first(),
  (page: Page) => page.getByRole("button", { name: /ask me anything|shop with ai/i }).first(),
  (page: Page) => page.getByRole("button", { name: /ai icon/i }).first(),
  (page: Page) => page.getByTestId("entrypoint-text").first(),
  (page: Page) => page.locator('.agent-button,[class*="chat-launcher"]').first(),
];

/** Where per-run screenshots of non-ACCESSIBLE sites are written. */
export const SHOT_DIR = path.join(__dirname, "..", "data", "access-shots");

/**
 * The authoritative check. Navigates, waits for the page to actually paint, accepts
 * consent/region/age interstitials, gathers structural evidence, and defers the
 * verdict to `classifyRendered` so no page can be condemned on wording alone.
 * Retries once on a timeout or an unresolved bot/CDN challenge.
 *
 * Anything not ACCESSIBLE is screenshotted and described, so a reviewer can see
 * exactly what the scanner saw instead of taking the verdict on trust.
 */
async function phase2(page: Page, url: string, shotDir: string, isRetry = false): Promise<P2Result> {
  const t0 = Date.now();
  try {
    const resp = await page.goto(url, {
      waitUntil: "domcontentloaded",
      timeout:   isRetry ? NAV_RETRY_MS : NAV_TIMEOUT_MS,
    });
    let code = resp?.status() ?? 0;

    // A JS storefront paints well after domcontentloaded — a blank page gets the
    // full budget before it is judged, not an instant "empty render" verdict.
    let wait = await waitForContent(page);

    // Accept cookie / region / age overlays; they blank the readable body text and
    // make a live store look empty. Accept-and-continue only, never decline.
    const dismissed = await dismissInterstitials(page);
    if (dismissed.accepted.length && !wait.painted) wait = await waitForContent(page);

    let ev = await collectEvidence(page, code);

    // A bot/CDN interstitial clears itself once its JS check passes — wait it out,
    // and only then fall back to one reload.
    if (!isRetry && (BOT_CHALLENGE_RE.test(ev.bodyText) || BOT_CHALLENGE_RE.test(ev.title))) {
      const ch = await waitOutChallenge(page);
      if (!ch.cleared) {
        await page.waitForTimeout(CHALLENGE_WAIT_MS);
        const again = await page.reload({ waitUntil: "domcontentloaded", timeout: NAV_RETRY_MS }).catch(() => null);
        code = again?.status() ?? code;
        await waitOutChallenge(page);
      }
      wait = await waitForContent(page);
      await dismissInterstitials(page);
      ev   = await collectEvidence(page, code);
    }

    const ms  = Date.now() - t0;
    const cls = classifyRendered(ev);
    const acc = dismissed.accepted.length ? `accepted ${dismissed.accepted.join(", ")}; ` : "";
    const wt  = wait.painted ? "" : `no paint after ${Math.round(wait.waitedMs / 1000)}s; `;

    if (cls.verdict !== "ACCESSIBLE") {
      // Receipt for every negative verdict: a screenshot plus what was on screen.
      const vis  = await readVisible(page);
      const shot = await captureShot(page, shotDir, getDomain(url));
      return {
        verdict: cls.verdict, reason: cls.reason,
        evidence: `${acc}${wt}${cls.evidence}`,
        observed: describePage(ev, vis, wait),
        screenshot: shot,
        pageTitle: ev.title, finalUrl: ev.finalUrl, chatWidget: "N/A", loadTimeMs: ms,
      };
    }

    // Detect chat widget
    let chatFound = false;
    try {
      const locators = CHAT_LOCATORS.map(fn => fn(page));
      await locators.reduce((a, b) => a.or(b)).waitFor({ state: "visible", timeout: 7_000 });
      for (const loc of locators) {
        if (await loc.isVisible({ timeout: 250 }).catch(() => false)) { chatFound = true; break; }
      }
    } catch { /* widget not found — chatFound stays false */ }

    return {
      verdict: "ACCESSIBLE", reason: "", evidence: `${acc}${cls.evidence}`, observed: "", screenshot: "",
      pageTitle: ev.title, finalUrl: ev.finalUrl, chatWidget: chatFound ? "YES" : "NO", loadTimeMs: ms,
    };

  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const lo  = msg.toLowerCase();

    if (!isRetry && /timeout|exceeded|err_network|err_connection_reset/i.test(lo))
      return phase2(page, url, shotDir, true);

    const ms = Date.now() - t0;
    // A browser failure is a genuine barrier only when it is a name/cert failure.
    // Everything else stays REVIEW so a flaky load never mints an INACCESSIBLE.
    let verdict: Verdict = "REVIEW";
    let reason = `Browser error: ${msg.split("\n")[0]}`;
    if (/err_name_not_resolved/i.test(lo))     { verdict = "INACCESSIBLE"; reason = "DNS resolution failed"; }
    else if (/ssl|certificate|tls/i.test(lo))  { verdict = "INACCESSIBLE"; reason = "SSL/TLS error"; }
    else if (/timeout|exceeded/i.test(lo))     { reason = `Page load timed out (${NAV_RETRY_MS / 1000}s, after retry)`; }

    // Even a failed load gets a receipt — often the tab is showing a real error page.
    const vis  = await readVisible(page);
    const shot = await captureShot(page, shotDir, getDomain(url));
    return {
      verdict, reason, evidence: `navigation failed: ${msg.split("\n")[0]}`,
      observed: `navigation threw: ${msg.split("\n")[0]} · on-screen: ${vis.text.slice(0, 160) || "(nothing)"}`,
      screenshot: shot,
      pageTitle: "", finalUrl: page.url() || url, chatWidget: "N/A", loadTimeMs: ms,
    };
  }
}

// ── Concurrency helper ────────────────────────────────────────────────────────

async function runConcurrent<T, R>(items: T[], fn: (item: T, i: number) => Promise<R>, concurrency: number): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return results;
}

function getDomain(url: string): string {
  try { return new NodeURL(url).hostname.replace(/^www\./, ""); } catch { return url; }
}

/**
 * Flight parameter for the Phase 2 navigation, same default and `URL_PARAMS`
 * override as the Playwright specs (`tests/site-accessibility.spec.ts:38`).
 *
 * It has no bearing on whether a storefront is reachable — Phase 1 still strips the
 * query — but the Brand Agent widget is only served to flighted traffic, so a scan
 * without it reports `chatWidget: NO` on stores that do carry the widget.
 */
export const FLIGHT_PARAMS = process.env.URL_PARAMS ?? "setflight=test_traffic%2Caichat";

/**
 * Appended by string concat, never through `URLSearchParams` — round-tripping would
 * re-encode the comma and lose whatever literal form `URL_PARAMS` was set to. A
 * `setflight` the caller pasted in themselves wins; it is never doubled up.
 */
function withFlight(url: string): string {
  if (/[?&]setflight=/i.test(url)) return url;
  return url + (url.includes("?") ? "&" : "?") + FLIGHT_PARAMS;
}

/**
 * Non-myshopify adIDs arrive dot-slugged (`brand2949-com-co` = `brand2949.com.co`).
 * Feeding the slug straight to DNS reported three live stores as "domain does not
 * exist" in the 2026-08-12 audit. Resolve to a real host before scanning.
 */
async function resolveTarget(url: string): Promise<{ url: string; dead: boolean; note: string }> {
  let host = "";
  try { host = new NodeURL(url).hostname; } catch { return { url, dead: false, note: "" }; }

  const resolved = await resolveHost(host);
  if (!resolved) return { url, dead: true, note: "" };
  if (resolved === host.toLowerCase()) return { url, dead: false, note: "" };

  const u = new NodeURL(url);
  u.hostname = resolved;
  return { url: u.toString(), dead: false, note: `adID slug de-slugged: ${host} → ${resolved}` };
}

// ── Storefront probe, for callers outside this tab ────────────────────────────
//
// The MCP index run uses this to CONFIRM a merchant-side blocker the portal only
// hinted at, so "move this merchant to Store Unavailable" rests on a browser rather
// than on error wording. It is the same phase1 → phase2 → `site-verdict` path the
// Accessibility tab runs; nothing about the classifier is re-implemented, which is
// the only way the tab and the workbook can keep agreeing about a storefront.
//
// **Only a browser can condemn a site** (§7B). `preFilter` stops just two things —
// a DNS miss on every candidate host and a refused connection — and everything else,
// including 4xx/5xx and any page wording, goes to the browser. A bot challenge, a
// browser 5xx or an empty render comes back REVIEW, never INACCESSIBLE.

export interface StorefrontProbe {
  adID:       string;
  url:        string;
  verdict:    Verdict;          // ACCESSIBLE · INACCESSIBLE · REVIEW
  reason:     string;
  evidence:   string;
  observed:   string;
  screenshot: string;
  finalUrl:   string;
  pageTitle:  string;
  httpStatus: string;
  probedAt:   string;           // ISO — a verdict with no date cannot be aged
}

/**
 * Probe each `{adID, url}` and return one verdict per adID.
 *
 * `concurrency` defaults low: this runs DURING an index run that is already holding a
 * portal session open, and a storefront sweep that starves the index is worse than a
 * slow one. Cancellation is checked between sites, not inside a navigation.
 */
export async function probeStorefronts(
  targets: { adID: string; url: string }[],
  opts: {
    concurrency?: number;
    isCancelled?: () => boolean;
    log?: (msg: string, cls?: "ok" | "err" | "info" | "warn") => void;
    onResult?: (r: StorefrontProbe) => void;
  } = {},
): Promise<Map<string, StorefrontProbe>> {
  const out = new Map<string, StorefrontProbe>();
  if (targets.length === 0) return out;
  const conc        = Math.max(1, opts.concurrency ?? 4);
  const isCancelled = opts.isCancelled ?? (() => false);
  const log         = opts.log ?? (() => { /* silent */ });

  fs.mkdirSync(SHOT_DIR, { recursive: true });
  const shotDir = path.join(SHOT_DIR, new Date().toISOString().slice(0, 10) + "-mcp");
  fs.mkdirSync(shotDir, { recursive: true });

  let browser: Browser | null = null;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { chromium } = require("@playwright/test") as typeof import("@playwright/test");
    browser = await chromium.launch({ headless: true }) as unknown as Browser;
  } catch (e) {
    // No browser ⇒ nothing was CHECKED. Returning an empty map is correct: the caller
    // renders "not probed" (UNKNOWN), never "every storefront is fine".
    log(`Storefront probe could not start a browser: ${String(e).split("\n")[0]}`, "err");
    return out;
  }

  let done = 0, cursor = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      if (isCancelled()) return;
      const i = cursor++;
      if (i >= targets.length) return;
      const t = targets[i];
      const at = new Date().toISOString();
      const base: StorefrontProbe = {
        adID: t.adID, url: t.url, verdict: "REVIEW", reason: "", evidence: "",
        observed: "", screenshot: "", finalUrl: "", pageTitle: "", httpStatus: "", probedAt: at,
      };

      // De-slug first: a non-myshopify adID arrives dot-slugged, and feeding the slug
      // to DNS reported three live stores as dead in the 2026-08-12 audit.
      const resolved = await resolveTarget(t.url);
      if (resolved.dead) {
        out.set(t.adID, { ...base, verdict: "INACCESSIBLE",
          reason: "DNS resolution failed on every candidate host — domain does not exist",
          evidence: "no candidate host resolved; a browser cannot beat a missing domain" });
        done++; opts.onResult?.(out.get(t.adID)!);
        continue;
      }

      const pre = await phase1(resolved.url);
      if (!pre.pass) {
        out.set(t.adID, { ...base, verdict: "INACCESSIBLE", reason: pre.reason,
          httpStatus: pre.httpStatus,
          evidence: "bare-HTTP hard network failure (DNS miss / connection refused)" });
        done++; opts.onResult?.(out.get(t.adID)!);
        continue;
      }

      const ctx = await (browser as Browser).newContext({
        userAgent:         "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124 Safari/537.36",
        viewport:          { width: 1280, height: 720 },
        ignoreHTTPSErrors: true,
      });
      const page = await ctx.newPage() as unknown as Page;
      try {
        // Hard per-site ceiling — one wedged page must not stall the index run behind it.
        const r = await withDeadline(phase2(page, resolved.url, shotDir), SITE_BUDGET_MS, {
          verdict: "REVIEW" as Verdict,
          reason: `Site check exceeded ${Math.round(SITE_BUDGET_MS / 1000)}s budget — abandoned`,
          evidence: "per-site deadline hit; page never finished responding",
          observed: "page never finished responding within the per-site budget",
          screenshot: "", pageTitle: "", finalUrl: resolved.url,
          chatWidget: "N/A" as const, loadTimeMs: SITE_BUDGET_MS,
        });
        out.set(t.adID, {
          ...base, verdict: r.verdict, reason: r.reason, evidence: r.evidence,
          observed: r.observed, screenshot: r.screenshot, finalUrl: r.finalUrl,
          pageTitle: r.pageTitle, httpStatus: pre.httpStatus,
        });
      } catch (e) {
        // A thrown probe is UNKNOWN, not a dead store.
        out.set(t.adID, { ...base, verdict: "REVIEW",
          reason: "Probe threw — " + String(e).split("\n")[0].slice(0, 120),
          evidence: "the probe itself failed; this is UNKNOWN, not a verdict about the store" });
      } finally {
        await ctx.close().catch(() => { /* closing a dead context is not an error */ });
      }
      done++;
      opts.onResult?.(out.get(t.adID)!);
      if (done % 10 === 0) log(`Storefront probe — ${done}/${targets.length}`, "info");
    }
  };

  try {
    await Promise.all(Array.from({ length: Math.min(conc, targets.length) }, worker));
  } finally {
    await browser.close().catch(() => { /* best effort */ });
  }
  log(`Storefront probe done — ${out.size}/${targets.length} probed`, "ok");
  return out;
}

// ── Factory ───────────────────────────────────────────────────────────────────

export function createAcModule(broadcast: BroadcastFn) {
  const TODAY = new Date().toISOString().slice(0, 10);

  const rows: AcRow[] = [];
  let running = false;
  /** Split-run status for the export ("" = not split) and the sites not scanned yet. */
  let lastSplit: { note: string; unchecked: string[] } = { note: "", unchecked: [] };

  /**
   * Public entry point. The `running` latch is released in a `finally` that wraps the
   * WHOLE scan — hostname resolution and the HTTP pre-filter included. It used to guard
   * only the browser phase, so a throw in an earlier phase left the latch stuck and
   * every later scan was refused with "Scan already running" until the hub restarted.
   */
  async function runScan(inputUrls: string[], flight = true): Promise<void> {
    if (running) { broadcast("ac", { type: "error", msg: "Scan already running" }); return; }
    running = true;
    // Past SPLIT_SIZE: both phases run per part of ≤ SPLIT_SIZE and the export is ready
    // after each part (split-run.ts). Under it, exactly one part — the scan as it always was.
    const parts = splitParts(inputUrls);
    rows.length = 0;
    lastSplit = { note: "", unchecked: [] };
    try {
      if (parts.length > 1) broadcast("ac", { type: "log", msg: `${inputUrls.length} sites — over ${SPLIT_SIZE}, so scanned in ${parts.length} parts; the export is ready after each part.` });
      let offset = 0;
      for (let p = 0; p < parts.length; p++) {
        await doScan(parts[p], flight, { offset, grand: inputUrls.length, last: p === parts.length - 1 });
        offset += parts[p].length;
        if (parts.length > 1) {
          lastSplit = { note: chunkNote(p + 1, parts.length, offset, inputUrls.length, "sites"), unchecked: inputUrls.slice(offset) };
          broadcast("ac", { type: "log", msg: lastSplit.note });
          broadcast("ac", { type: "part", part: p + 1, parts: parts.length, checked: offset, total: inputUrls.length });
        }
      }
    }
    finally { running = false; }
  }

  async function doScan(inputUrls: string[], flight = true, part = { offset: 0, grand: inputUrls.length, last: true }): Promise<void> {
    if (part.offset === 0) broadcast("ac", { type: "start", total: part.grand });
    broadcast("ac", {
      type: "log",
      msg: flight
        ? `⚑ Flight param ON — Phase 2 navigates with ?${FLIGHT_PARAMS}`
        : `⚑ Flight param OFF — chat-widget presence may read NO on flighted stores`,
    });
    broadcast("ac", { type: "phase", phase: 0, msg: `Resolving ${inputUrls.length} hostnames (adID slugs → domains)` });

    // Resolve adID slugs to real hostnames before anything is scanned.
    const targets = await runConcurrent(inputUrls, async (raw) => {
      const t = await resolveTarget(raw);
      if (t.note) broadcast("ac", { type: "log", msg: `↻ ${t.note}` });
      return { raw, ...t };
    }, 10);

    const deslugNote = new Map(targets.map(t => [t.url, t.note]));
    const rawOf      = new Map(targets.map(t => [t.url, t.raw]));
    const urls       = targets.map(t => t.url);
    const deadHosts  = new Set(targets.filter(t => t.dead).map(t => t.url));

    broadcast("ac", { type: "phase", phase: 1, msg: `Phase 1 — HTTP pre-filter (${urls.length} sites)` });

    const p1Results = await runConcurrent(urls, async (url, i) => {
      // No candidate hostname resolves — the only verdict Phase 1 may decide alone.
      const r = deadHosts.has(url)
        ? { pass: false, reason: "DNS resolution failed — domain does not exist", httpStatus: "", hint: "" }
        : await phase1(url);
      broadcast("ac", { type: "p1", i, domain: getDomain(url), url, pass: r.pass, reason: r.reason, httpStatus: r.httpStatus });
      return { url, ...r };
    }, 10);

    const passed = p1Results.filter(r => r.pass);
    const failed = p1Results.filter(r => !r.pass);
    broadcast("ac", { type: "p1done", pass: passed.length, fail: failed.length });
    broadcast("ac", { type: "phase", phase: 2, msg: `Phase 2 — Browser check (${passed.length} sites)` });

    // One screenshot folder per run date; every non-ACCESSIBLE verdict lands here.
    const shotDir = path.join(SHOT_DIR, TODAY);

    let browser: Browser | null = null;
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { chromium } = require("@playwright/test") as typeof import("@playwright/test");
      browser = await chromium.launch({ headless: true }) as unknown as Browser;
      let done = 0;

      const p2Results = await runConcurrent(passed, async (site) => {
        const ctx  = await (browser as Browser).newContext({
          userAgent:          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124 Safari/537.36",
          viewport:           { width: 1280, height: 720 },
          ignoreHTTPSErrors:  true,
        });
        const page = await ctx.newPage() as unknown as Page;
        try {
          // Hard per-site ceiling. Without it one wedged page stalls its worker, so
          // `runConcurrent` never settles and the whole scan hangs with the run latch on.
          // Only the navigation carries the flight param; every map below stays keyed
          // on the bare URL so the p1/p2 joins and the export columns are unaffected.
          const navUrl = flight ? withFlight(site.url) : site.url;
          const r = await withDeadline(
            phase2(page, navUrl, shotDir),
            SITE_BUDGET_MS,
            {
              verdict: "REVIEW" as Verdict,
              reason: `Site check exceeded ${Math.round(SITE_BUDGET_MS / 1000)}s budget — abandoned`,
              evidence: "per-site deadline hit; page never finished responding",
              observed: "page never finished responding within the per-site budget",
              screenshot: "",
              pageTitle: "", finalUrl: navUrl, chatWidget: "N/A" as const, loadTimeMs: SITE_BUDGET_MS,
            },
          );
          done++;
          broadcast("ac", {
            type: "p2", domain: getDomain(site.url), url: site.url, ...r,
            shotUrl: r.screenshot ? `/ac/shot?f=${encodeURIComponent(path.basename(r.screenshot))}&d=${TODAY}` : "",
            done, total: passed.length,
          });
          return { url: site.url, p1: site, p2: r };
        } finally {
          await ctx.close().catch(() => {});
        }
      }, 5);

      const p1Map = new Map(p1Results.map(r => [r.url, r]));
      const p2Map = new Map(p2Results.map(r => [r.url, r]));

      urls.forEach((url, i) => {
        const r1   = p1Map.get(url)!;
        const r2   = p2Map.get(url);
        const base = { num: part.offset + i + 1, domain: getDomain(url), fullUrl: rawOf.get(url) ?? url, scanDate: TODAY };
        // Prefix every evidence string with the de-slug and the bare-HTTP hint, so a
        // verdict can be reconciled against the portal without re-running the scan.
        const pre  = [deslugNote.get(url), r1.hint].filter(Boolean).join("; ");
        const ev   = (s: string) => (pre ? `${pre}; ${s}` : s);
        let row: AcRow;

        if (!r1.pass) {
          row = { ...base, verdict: "INACCESSIBLE", chatWidget: "N/A", httpStatus: r1.httpStatus, loadTimeMs: "", reason: r1.reason, finalUrl: "", pageTitle: "", evidence: ev("no candidate hostname resolves"), observed: "not reachable — no browser page to show", screenshot: "" };
        } else if (!r2) {
          row = { ...base, verdict: "REVIEW", chatWidget: "SKIPPED", httpStatus: r1.httpStatus, loadTimeMs: "", reason: "Phase 2 skipped", finalUrl: "", pageTitle: "", evidence: ev("browser phase did not run"), observed: "", screenshot: "" };
        } else {
          row = { ...base, verdict: r2.p2.verdict, chatWidget: r2.p2.chatWidget, httpStatus: r1.httpStatus || "200", loadTimeMs: r2.p2.loadTimeMs, reason: r2.p2.reason, finalUrl: r2.p2.finalUrl, pageTitle: r2.p2.pageTitle, evidence: ev(r2.p2.evidence), observed: r2.p2.observed, screenshot: r2.p2.screenshot };
        }
        rows.push(row);
      });

    } finally {
      if (browser) await (browser as unknown as { close(): Promise<void> }).close().catch(() => {});
    }

    const accessible   = rows.filter(r => r.verdict === "ACCESSIBLE").length;
    const inaccessible = rows.filter(r => r.verdict === "INACCESSIBLE").length;
    const review       = rows.filter(r => r.verdict === "REVIEW").length;
    const chatYes      = rows.filter(r => r.chatWidget === "YES").length;
    // One `done` per scan, after the LAST part — the client treats it as the end of the run.
    if (part.last) broadcast("ac", { type: "done", accessible, inaccessible, review, chatYes, total: part.grand });
  }

  function buildExcel(): Buffer {
    const wb = XLSX.utils.book_new();
    if (lastSplit.note.startsWith("PARTIAL")) prependRunStatus(wb, lastSplit.note, lastSplit.unchecked);

    // Sheet 1: Full results
    const headers = ["#", "Domain", "Full URL", "Verdict", "Chat Widget", "HTTP Status", "Load Time (ms)", "Reason / Error", "Final URL", "Page Title", "Scan Date", "Evidence", "What Was On Screen", "Screenshot"];
    const ws1 = XLSX.utils.aoa_to_sheet([
      headers,
      ...rows.map(r => [r.num, r.domain, r.fullUrl, r.verdict, r.chatWidget, r.httpStatus, r.loadTimeMs, r.reason, r.finalUrl, r.pageTitle, r.scanDate, r.evidence, r.observed, r.screenshot]),
    ]);
    ws1["!cols"] = [5, 38, 55, 14, 12, 11, 14, 55, 55, 40, 11, 70, 90, 60].map(wch => ({ wch }));
    XLSX.utils.book_append_sheet(wb, ws1, "Results");

    // Sheet 2: Summary
    const accessible   = rows.filter(r => r.verdict === "ACCESSIBLE").length;
    const inaccessible = rows.filter(r => r.verdict === "INACCESSIBLE").length;
    const review       = rows.filter(r => r.verdict === "REVIEW").length;
    const chatYes      = rows.filter(r => r.chatWidget === "YES").length;
    const chatNo       = rows.filter(r => r.chatWidget === "NO").length;
    const pct = (n: number) => rows.length ? `${((n / rows.length) * 100).toFixed(1)}%` : "0%";

    const cats = new Map<string, number>();
    for (const r of rows.filter(r => r.verdict !== "ACCESSIBLE")) {
      cats.set(r.reason || "Unknown", (cats.get(r.reason || "Unknown") ?? 0) + 1);
    }

    const ws2 = XLSX.utils.aoa_to_sheet([
      ["Brand Agent — Site Accessibility Report"],
      ["Scan Date", TODAY],
      [],
      ["OVERVIEW", "Count", "Percent"],
      ["Total",        rows.length, "100%"],
      ["ACCESSIBLE",   accessible,  pct(accessible)],
      ["INACCESSIBLE", inaccessible, pct(inaccessible)],
      ["REVIEW",       review,       pct(review)],
      [],
      ["CHAT WIDGET", "Count"],
      ["Found (YES)",        chatYes],
      ["Not found (NO)",     chatNo],
      ["Not checked (N/A)",  rows.length - chatYes - chatNo],
      [],
      ["INACCESSIBILITY BREAKDOWN", "Count"],
      ...[...cats.entries()].sort((a, b) => b[1] - a[1]).map(([c, n]) => [c, n]),
    ]);
    ws2["!cols"] = [55, 10, 10].map(wch => ({ wch }));
    XLSX.utils.book_append_sheet(wb, ws2, "Summary");

    // Sheet 3: Inaccessible only
    const errRows = rows.filter(r => r.verdict !== "ACCESSIBLE");
    // Sheet 3 is the review queue — it carries the receipt for every negative verdict.
    const ws3 = XLSX.utils.aoa_to_sheet([
      ["#", "Domain", "Verdict", "HTTP Status", "Reason / Error", "Final URL", "Scan Date", "Evidence", "What Was On Screen", "Screenshot"],
      ...errRows.map(r => [r.num, r.domain, r.verdict, r.httpStatus, r.reason, r.finalUrl, r.scanDate, r.evidence, r.observed, r.screenshot]),
    ]);
    ws3["!cols"] = [5, 38, 14, 11, 55, 55, 11, 70, 90, 60].map(wch => ({ wch }));
    XLSX.utils.book_append_sheet(wb, ws3, "Inaccessible Sites");

    return writeXlsx(wb);
  }

  // ── Route handler ──────────────────────────────────────────────────────────

  async function handleRoute(
    method:   string,
    pathname: string,
    req:      http.IncomingMessage,
    res:      http.ServerResponse,
  ): Promise<boolean> {
    if (method === "POST" && pathname === "/ac/scan") {
      try {
        const b      = await readBody(req) as { urls?: string[]; flight?: boolean };
        // Default ON — matches the specs. Only an explicit `false` turns it off.
        const flight = b.flight !== false;
        const urls = (b.urls ?? [])
          .map((u: string) => {
            const t = u.trim();
            if (!t) return "";
            return /^https?:\/\//i.test(t) ? t : `https://${t}`;
          })
          .filter(Boolean);
        if (!urls.length) { jsonRes(res, 400, { error: "No URLs" }); return true; }
        jsonRes(res, 200, { ok: true, count: urls.length, flight });
        runScan(urls, flight).catch(e => broadcast("ac", { type: "error", msg: String(e) }));
      } catch (e) { jsonRes(res, 400, { error: String(e) }); }
      return true;
    }

    // Serves a captured screenshot. Path-traversal guarded: basename only, and the
    // resolved file must still sit inside SHOT_DIR.
    if (method === "GET" && pathname === "/ac/shot") {
      try {
        const q    = new NodeURL(req.url ?? "", "http://localhost");
        const day  = path.basename(q.searchParams.get("d") || TODAY);
        const file = path.basename(q.searchParams.get("f") || "");
        if (!file.endsWith(".png")) { jsonRes(res, 400, { error: "Bad file" }); return true; }

        const full = path.resolve(SHOT_DIR, day, file);
        if (!full.startsWith(path.resolve(SHOT_DIR))) { jsonRes(res, 403, { error: "Forbidden" }); return true; }
        if (!fs.existsSync(full)) { jsonRes(res, 404, { error: "No screenshot" }); return true; }

        const buf = fs.readFileSync(full);
        res.writeHead(200, { "Content-Type": "image/png", "Content-Length": String(buf.length) });
        res.end(buf);
      } catch (e) { jsonRes(res, 500, { error: String(e) }); }
      return true;
    }

    if (method === "GET" && pathname === "/ac/results") {
      jsonRes(res, 200, { results: rows, running } as unknown as object);
      return true;
    }

    if (method === "GET" && pathname === "/ac/export") {
      if (!rows.length) { jsonRes(res, 400, { error: "No results to export" }); return true; }
      try {
        const buf = buildExcel();
        res.writeHead(200, {
          "Content-Type":        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          "Content-Disposition": `attachment; filename="accessibility-${TODAY}.xlsx"`,
          "Content-Length":      String(buf.length),
        });
        res.end(buf);
      } catch (e) { jsonRes(res, 500, { error: String(e) }); }
      return true;
    }

    return false;
  }

  // `runScan` / `isRunning` are exposed for the latch regression test — a stuck
  // `running` flag wedges the whole tab until the hub is restarted.
  return { handleRoute, runScan, isRunning: () => running };
}
