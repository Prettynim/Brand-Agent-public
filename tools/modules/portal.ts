/**
 * tools/modules/portal.ts
 *
 * Minimal SemantIQ portal access over the shared CDP debug Chrome (localhost:9222).
 *
 * The portal authorizes /api/brands through the SPA, so every call must be issued from
 * INSIDE a signed-in page — a bare Node request gets a redirect, not JSON. This module
 * is the smallest surface that does that: attach → verify the session → fetch JSON →
 * batch-search brands by adID.
 *
 * ── Why this is separate from status-check.ts's own copy ─────────────────────────────
 * `status-check.ts` carries the same attach/fetch logic, but bound to that module's
 * run-sequence + cancel machinery (a stale run must stop emitting mid-flight). This copy
 * has no run lifecycle: it attaches, answers one question, and returns. Callers that need
 * cancellation own it themselves.
 *
 * ── Portal footgun this module guards ───────────────────────────────────────────────
 * `GET /api/brands?search=` returns HTTP 200 with the WHOLE unfiltered list when it does
 * not understand the query (the same trap `loadSegment()` guards for `status=`). So the
 * caller never gets "the rows that came back" — it gets rows matched back to the adIDs it
 * asked for, and anything else is dropped.
 */

import * as dns from "dns";
import { candidateHosts } from "./site-verdict";

/* eslint-disable @typescript-eslint/no-explicit-any */

import { PORTAL_BASE, PORTAL_HOST } from "./portal-host";
export { PORTAL_BASE };
export const PORTAL_URL  = `${PORTAL_BASE}/portal/brands`;
export const BRANDS_API  = `${PORTAL_BASE}/api/brands`;
/** Read at CALL time, not module load, so a test — or a second debug Chrome on another
 *  port — can point the attach elsewhere without restarting the process. */
export const cdpUrl = (): string => process.env.PORTAL_CDP_URL ?? "http://localhost:9222";
export const CDP_URL     = cdpUrl();

/** connectOverCDP's own `timeout` bounds the socket handshake only — a busy debug Chrome
 *  can still hang target discovery forever. Every browser step races a wall clock. */
const ATTACH_MS = Number(process.env.PORTAL_ATTACH_TIMEOUT || 20_000);
const EVAL_MS   = Number(process.env.PORTAL_EVAL_TIMEOUT   || 20_000);
/** adIDs per `?search=` call — the same chunk the Status & JS Check uses. */
export const SEARCH_CHUNK = Number(process.env.PORTAL_SEARCH_CHUNK || 25);

/**
 * Is this input a Clarity Project ID rather than an adID / domain?
 *
 * A Clarity Project ID is a short opaque token — no dots, no slashes. An adID or a domain
 * effectively always carries a dot (`x.myshopify.com`, `store.com`), so the two are
 * separable without asking the user which they pasted. Defined once here because both the
 * Status & JS Check and the Team Map route inputs on it.
 */
export const isProjectIdLike = (s: string): boolean =>
  /^[a-z0-9]{6,20}$/i.test(s) && !s.includes(".");

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

function withTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  let t: NodeJS.Timeout;
  return Promise.race([
    p.then(v => { clearTimeout(t); return v; }, () => { clearTimeout(t); return fallback; }),
    new Promise<T>(r => { t = setTimeout(() => r(fallback), ms); }),
  ]);
}

export interface PortalSession {
  page:   any;
  ctx:    any;
  /** Set when the session could NOT be established — the caller must not proceed. */
  fatal?: string;
}

/** Attach to the debug Chrome and return a page sitting on the portal origin. */
export async function connectPortal(): Promise<PortalSession> {
  let pw: any;
  try { pw = require("playwright-core"); } catch {
    try { pw = require("@playwright/test"); } catch (e) {
      return { page: null, ctx: null, fatal: "Playwright not available: " + String(e) };
    }
  }

  const attached = await withTimeout((async () => {
    const browser = await pw.chromium.connectOverCDP(cdpUrl(), { timeout: ATTACH_MS });
    const ctx     = browser.contexts()[0] ?? await browser.newContext();
    const page    = ctx.pages().find((p: any) => p.url().includes(PORTAL_HOST))
                 ?? ctx.pages()[0] ?? await ctx.newPage();
    return { page, ctx };
  })().catch(() => null), ATTACH_MS, null as null | { page: any; ctx: any });

  if (!attached) {
    return {
      page: null, ctx: null,
      fatal: `Could not attach to the debug Chrome on ${cdpUrl()} within ${Math.round(ATTACH_MS / 1000)}s — `
           + "launch it (and sign into SemantIQ) with the Launch Chrome button, then retry.",
    };
  }

  const { page, ctx } = attached;
  if (!page.url().includes(PORTAL_HOST)) {
    await page.goto(PORTAL_URL, { timeout: 25_000, waitUntil: "domcontentloaded" }).catch(() => {});
    await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => {});
  }
  return { page, ctx };
}

/** Issue a portal API call from inside the SPA page. `null` = never came back as 200 JSON. */
export async function portalFetchJson(page: any, url: string): Promise<any | null> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await withTimeout(page.evaluate(async (u: string) => {
      try {
        const r = await fetch(u, { credentials: "include" });
        const t = await r.text();
        let j: any = null; try { j = JSON.parse(t); } catch { /* non-JSON */ }
        return { status: r.status, json: j };
      } catch (e) { return { status: -1, err: String(e) }; }
    }, url).catch(() => ({ status: -2 })), EVAL_MS, { status: -3 } as any);
    if (res && res.status === 200 && res.json) return res.json;
    await sleep(700 * (attempt + 1));
  }
  return null;
}

/** Confirm the attached session is really signed in, rather than parked on an SSO redirect. */
export async function portalAuthenticated(page: any): Promise<boolean> {
  return Boolean(await portalFetchJson(page, `${BRANDS_API}?page=1&pageSize=1`));
}

/**
 * Batch-search the brand list for the given adIDs.
 *
 * Returns ONLY rows whose AdID matches something that was asked for (case-insensitive):
 * an unrecognised query makes the portal answer 200 with all 51k merchants, and taking
 * "whatever came back" would silently attach the wrong merchant to an input.
 */
export async function searchBrands(page: any, ids: string[]): Promise<Map<string, any>> {
  const want = new Map(ids.map(id => [id.toLowerCase(), id]));
  const out  = new Map<string, any>();

  for (let i = 0; i < ids.length; i += SEARCH_CHUNK) {
    const chunk = ids.slice(i, i + SEARCH_CHUNK);
    const j = await portalFetchJson(
      page,
      `${BRANDS_API}?search=${encodeURIComponent(chunk.join(","))}&page=1&pageSize=200`,
    );
    if (!j || !Array.isArray(j.items)) continue;
    for (const it of j.items) {
      const ad = String(it.AdID ?? it.adID ?? "").toLowerCase();
      if (ad && want.has(ad) && !out.has(ad)) out.set(ad, it);
    }
  }
  return out;
}

// ── adID → reachable hostname ─────────────────────────────────────────────────

const resolves = (host: string): Promise<boolean> =>
  new Promise(res => dns.lookup(host, err => res(!err)));

/**
 * The storefront URL for a merchant, best source first:
 *   1. the portal's own `URL` field   — authoritative
 *   2. the adID itself when it is already a hostname (`x.myshopify.com`)
 *   3. a DNS-verified de-slug of the adID (`brand2949-com-co` → `brand2949.com.co`)
 *
 * Returns `{ url: "" }` when nothing resolves — "we could not find a storefront for this
 * adID" is a reportable outcome, never a guessed hostname that then reads as a dead store.
 */
export async function storefrontUrl(
  adID: string,
  portalUrl?: string,
): Promise<{ url: string; via: string }> {
  const clean = String(portalUrl ?? "").trim();
  if (/^https?:\/\//i.test(clean)) return { url: clean.replace(/\/+$/, ""), via: "portal URL" };
  if (clean && /\./.test(clean))   return { url: `https://${clean.replace(/\/+$/, "")}`, via: "portal URL" };

  const hosts = candidateHosts(adID);
  if (hosts.length && hosts[0].includes(".")) {
    // Already a hostname — trust it without a DNS round-trip only when it is myshopify,
    // which always resolves; anything else is verified below.
    if (/\.myshopify\.com$/i.test(hosts[0])) return { url: `https://${hosts[0]}`, via: "adID (myshopify)" };
  }
  for (const host of hosts) {
    if (await resolves(host)) {
      return { url: `https://${host}`, via: host === hosts[0] ? "adID hostname" : `de-slugged (${host})` };
    }
  }
  return { url: "", via: "unresolved" };
}
