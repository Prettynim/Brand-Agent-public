/**
 * Screenshot Fallback — API-first with Manual Emulation fallback
 *
 * Per-site flow:
 *   1. Call Screenshot API (same options as GUI tool)
 *      ✔ API SUCCESS  → done, no manual needed
 *      ✖ API FAILED   → manual Playwright emulation
 *
 * Manual Emulation (API failed only):
 *   a. checkSiteStatus → detect specific failure reason before attempting
 *      - Coming Soon / Opening Soon
 *      - Password wall
 *      - HTTP 403 / 404
 *      - SSL / DNS error
 *      - Chat entry not found
 *   b. Open chat → try left → middle → right suggestion
 *   c. Add to cart → wait for cart ≥ 1
 *   d. Screenshot → Desktop/<today>/<site-name>/after.png
 *
 * End-of-run summary:
 *   Prints a numbered list of every site that needs manual screenshot
 *   with the specific reason why automation could not capture it.
 *
 * Run:
 *   npx playwright test tests/screenshot-fallback.spec.ts --project=Chrome --headed
 */

import { test }        from "@playwright/test";
import { ChatAgent }   from "../src/pages/ChatAgent";
import { ProductPage } from "../src/pages/ProductPage";
import { ScreenshotApi, buildShopId } from "../src/helpers/ScreenshotApi";
import { Logger }      from "../src/helpers/Logger";
import * as fs         from "fs";
import * as path       from "path";
import * as os         from "os";
import sites           from "../test-data/sites.json";

const DESKTOP = path.join(os.homedir(), "Desktop");
const TODAY   = new Date().toISOString().slice(0, 10); // YYYY-MM-DD

const log       = new Logger("ScreenshotFallback");
const urlParams = process.env.URL_PARAMS ?? "setflight=test_traffic%2Caichat";

// When triggered from the GUI's "Run Manual Capture" button, the server sets
// SKIP_API=true so we bypass the Azure API and go straight to Playwright capture.
// This prevents the API from returning ok:true (cached result) and silently
// skipping sites that are in the manual-required list.
const SKIP_API    = process.env.SKIP_API === "true";
// Comma-separated site names set by screenshot-server when triggering manual capture.
// Avoids passing "|" via --grep, which Windows cmd.exe interprets as a pipe.
const GREP_SITES  = process.env.GREP_SITES ? process.env.GREP_SITES.split(",") : null;

// API options — mirrors Screenshot Tool GUI defaults
const API_OPTS = {
  autoQuery:    true,
  forceRefresh: false,
  screenshot:   true,
  device:       "desktop" as const,
  emailAssets:  false,
  headless:     true,
};

// ── Shared failure collector (populated during run, printed in afterAll) ───────

interface FailedSite {
  name: string;
  url:  string;
  reason: string;
}
const manualRequired: FailedSite[] = [];

// ── Screenshot save ───────────────────────────────────────────────────────────

async function saveScreenshot(
  page:     import("@playwright/test").Page,
  siteName: string,
  label:    string,
  testInfo: import("@playwright/test").TestInfo,
): Promise<void> {
  const folder = path.join(DESKTOP, TODAY, siteName);
  const file   = path.join(folder, "after.png");

  // Expand viewport width to page scroll width so nothing is clipped on left/right
  const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
  const { width, height } = page.viewportSize() ?? { width: 1920, height: 1080 };
  if (scrollWidth > width) {
    await page.setViewportSize({ width: scrollWidth, height });
  }

  // Take buffer first — create folder only after screenshot succeeds to prevent empty dirs
  const buf = await page.screenshot();
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(file, buf);
  await testInfo.attach(label, { body: buf, contentType: "image/png" });
  log.info(`📁 Saved: ${file}`);
}

// ── Manual emulation ──────────────────────────────────────────────────────────

async function trySuggestion(
  chatAgent:   ChatAgent,
  productPage: ProductPage,
  position:    "left" | "middle" | "right",
  siteName:    string,
): Promise<boolean> {
  try {
    log.info(`[${siteName}] Trying ${position} suggestion...`);
    await chatAgent.clickSuggestionByPosition(position);
    await chatAgent.waitForResponseOrError(1);
    await productPage.addToCartByPosition(position);

    const deadline = Date.now() + 10_000;
    let count = 0;
    while (Date.now() < deadline) {
      count = await productPage.getCurrentCartCount();
      if (count >= 1) break;
      await new Promise(r => setTimeout(r, 500));
    }

    if (count >= 1) {
      log.info(`[${siteName}] ✔ ${position} — cart: ${count}`);
      return true;
    }
    log.info(`[${siteName}] ${position} — cart still 0 after 10 s`);
    return false;
  } catch (err) {
    log.info(`[${siteName}] ${position} failed: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

/**
 * Returns { success, reason }
 * reason is set on any failure so the summary can show exactly why.
 */
async function runManualCapture(
  page:      import("@playwright/test").Page,
  siteName:  string,
  siteUrl:   string,
  testInfo:  import("@playwright/test").TestInfo,
  jsErrors:  string[],
): Promise<{ success: boolean; reason?: string }> {

  const chatAgent   = new ChatAgent(page);
  const productPage = new ProductPage(page);

  // ── Step A: Site status check — detect specific failure reason ──────────────
  log.info(`[${siteName}] Checking site status...`);
  const status = await chatAgent.checkSiteStatus(siteUrl);

  if (!status.found) {
    const reason = status.errorDetail ?? "Chat entry not found";
    log.error(`[${siteName}] Site check failed: ${reason}`);
    return { success: false, reason };
  }

  log.info(`[${siteName}] Site OK — chat entry found. Opening chat...`);

  // ── Step B: Open chat ───────────────────────────────────────────────────────
  try {
    await chatAgent.openChat(siteUrl);
    productPage.setContext(chatAgent.root);
  } catch (err) {
    const reason = `Failed to open chat: ${err instanceof Error ? err.message : String(err)}`;
    log.error(`[${siteName}] ${reason}`);
    return { success: false, reason };
  }

  // ── Step C: Suggestion retry loop — left → middle → right ──────────────────
  const positions: Array<"left" | "middle" | "right"> = ["left", "middle", "right"];

  for (let i = 0; i < positions.length; i++) {
    if (i > 0) {
      try {
        await chatAgent.startNewChat();
      } catch {
        log.info(`[${siteName}] startNewChat failed — reloading`);
        await chatAgent.openChat(siteUrl);
        productPage.setContext(chatAgent.root);
      }
    }

    const success = await trySuggestion(chatAgent, productPage, positions[i], siteName);
    if (success) {
      await page.keyboard.press("Escape").catch(() => {});
      await saveScreenshot(page, siteName, "manual_success", testInfo);
      return { success: true };
    }
  }

  // ── Tier 3: Suggestions-only screenshot fallback ───────────────────────────
  // Add-to-cart failed for all positions, but if the widget is interactive and
  // suggestions are visible, capture that state — it is still a useful screenshot.
  log.info(`[${siteName}] Tier 3: All add-to-cart attempts failed — trying suggestions screenshot...`);
  try {
    await chatAgent.openChat(siteUrl);
    productPage.setContext(chatAgent.root);
    const suggestionCount = await chatAgent.getSuggestionCount();
    if (suggestionCount >= 1) {
      log.info(`[${siteName}] ✔ ${suggestionCount} suggestion(s) visible — capturing suggestions screenshot`);
      await saveScreenshot(page, siteName, "suggestions_fallback", testInfo);
      return { success: true };
    }
    log.info(`[${siteName}] Tier 3: No suggestions visible after re-open`);
  } catch (err) {
    log.info(`[${siteName}] Tier 3 failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  // ── Final diagnostics ───────────────────────────────────────────────────────
  const parts: string[] = ["All 3 suggestions failed — add to cart did not register"];

  // ── JS execution check ──────────────────────────────────────────────────────
  // Detects "No JS" situations: Cloudflare challenges, bot blocks, or script load
  // failures that prevent the chat widget from initialising.
  try {
    const jsReport = await page.evaluate(() => {
      // 1. Basic execution gate — if this runs, JS is alive
      const readyState = document.readyState;

      // 2. Shopify globals — present on any live Shopify store
      const hasShopify = typeof (window as any).Shopify !== 'undefined';

      // 3. Failed script resources (transfer size 0 = blocked/network error)
      const failedScripts = (performance.getEntriesByType('resource') as PerformanceResourceTiming[])
        .filter(e => e.initiatorType === 'script' && e.transferSize === 0)
        .map(e => e.name.split('/').pop() ?? e.name)
        .slice(0, 3);

      // 4. Count all script tags to detect a JS-stripped page
      const scriptCount = document.querySelectorAll('script[src]').length;

      return { readyState, hasShopify, failedScripts, scriptCount };
    });

    if (!jsReport.hasShopify) {
      parts.push(`No JS — Shopify globals missing (readyState: ${jsReport.readyState}, scripts: ${jsReport.scriptCount})`);
    } else if (jsReport.failedScripts.length > 0) {
      parts.push(`Script load failures: ${jsReport.failedScripts.join(', ')}`);
    }
  } catch {
    // page.evaluate threw — JS is completely non-functional
    parts.push('No JS — page.evaluate failed (bot block or Cloudflare challenge)');
  }

  // ── Attach collected console / runtime errors ───────────────────────────────
  if (jsErrors.length > 0) {
    parts.push(`JS errors: ${jsErrors.slice(0, 3).join('; ')}`);
  }

  // ── HTTP status check ───────────────────────────────────────────────────────
  try {
    const res = await page.request.get(siteUrl.split('?')[0], { timeout: 10_000 });
    const httpStatus = res.status();
    await res.dispose();
    if (httpStatus !== 200) {
      parts.push(`HTTP ${httpStatus}`);
    }
  } catch {
    parts.push('Store unreachable (network error)');
  }

  await saveScreenshot(page, siteName, "hard_failure", testInfo);
  return { success: false, reason: parts.join(' | ') };
}

// ── Tests ─────────────────────────────────────────────────────────────────────

// No retries — failures here are deterministic (widget absent, bot block, etc.)
// A retry wastes 30s and produces a duplicate row in the report.
test.describe.configure({ retries: 0 });

test.describe("Screenshot Fallback Suite", () => {

  test.afterAll(() => {
    // ── End-of-run summary ───────────────────────────────────────────────────
    const divider = "═".repeat(60);
    if (manualRequired.length === 0) {
      console.log(`\n${divider}`);
      console.log("  ✔ All sites captured — no manual screenshots needed.");
      console.log(`${divider}\n`);
      return;
    }

    console.log(`\n${divider}`);
    console.log(`  ✖ MANUAL SCREENSHOT REQUIRED — ${manualRequired.length} site(s)`);
    console.log(`${divider}`);
    manualRequired.forEach((s, i) => {
      console.log(`  ${i + 1}. ${s.name}`);
      console.log(`     URL:    ${s.url}`);
      console.log(`     Reason: ${s.reason}`);
    });
    console.log(`${divider}\n`);
  });

  // Filter to only the targeted sites when GREP_SITES is set — this prevents
  // Playwright from registering (and spinning up) all 62 test slots for a 1-site run.
  // When GREP_SITES is set (GUI manual trigger), build site objects directly from the
  // env var — do NOT filter sites.json, which may be empty or not contain these entries.
  const targetSites = GREP_SITES
    ? GREP_SITES.map(name => ({ name, url: `https://${name}` }))
    : sites;

  for (const site of targetSites) {
    const siteUrl        = `${site.url}?${urlParams}`;
    const shopId         = buildShopId(site.url);
    const screenshotFile = path.join(DESKTOP, TODAY, site.name, "after.png");

    test(`[Screenshot Fallback] ${site.name}`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width: 1920, height: 1080 });

      // Collect JS runtime errors and console errors for diagnostic reporting
      const jsErrors: string[] = [];
      page.on('pageerror', err => jsErrors.push(err.message));
      page.on('console',   msg => { if (msg.type() === 'error') jsErrors.push(msg.text()); });

      // ── Step 0b: Skip if screenshot already exists for today ─────────────────
      if (fs.existsSync(screenshotFile)) {
        console.log(`  ⏭ SKIP — ${site.name} (after.png already exists)`);
        log.info(`[${site.name}] Screenshot already captured today — skipping`);
        return;
      }

      // ── Step 1: Screenshot API (skipped when SKIP_API=true) ─────────────────
      console.log(`\n${"─".repeat(55)}`);

      if (!SKIP_API) {
        log.info(`[${site.name}] Calling Screenshot API...`);

        const result = await ScreenshotApi.fetchResult(shopId, API_OPTS);

        if (result.ok) {
          console.log(`  ✔ API SUCCESS — ${site.name}`);
          log.info(`[${site.name}] Report: ${result.htmlUrl}`);
          console.log(`${"─".repeat(55)}\n`);
          return; // done — no manual needed
        }

        console.log(`  ✖ API FAILED  — ${site.name}${result.error ? ` · ${result.error}` : ""}`);
      } else {
        log.info(`[${site.name}] SKIP_API=true — going straight to Playwright capture...`);
        console.log(`  ⚡ MANUAL MODE — ${site.name}`);
      }

      log.info(`[${site.name}] Starting manual emulation...`);
      console.log(`${"─".repeat(55)}\n`);

      // ── Step 2: Manual Playwright fallback ──────────────────────────────────
      const { success, reason } = await runManualCapture(page, site.name, siteUrl, testInfo, jsErrors);

      if (!success) {
        const msg = reason ?? "Unknown error";
        manualRequired.push({ name: site.name, url: site.url, reason: msg });
        log.error(`[${site.name}] Capture failed: ${msg}`);
        throw new Error(msg);   // mark test as FAILED so Playwright reports it correctly
      }
    });
  }

});
