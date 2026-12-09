/**
 * save-session.js
 *
 * Connects to your existing Edge browser (with Windows SSO already working)
 * via Chrome DevTools Protocol, navigates to the SemantIQ portal,
 * and saves the session to auth/semantiq-session.json.
 *
 * Steps:
 *   1. Close all Edge windows
 *   2. Open Edge with remote debugging:
 *        "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe" --remote-debugging-port=9222
 *   3. Run this script:
 *        node auth/save-session.js
 */

const { chromium } = require("@playwright/test");
const path         = require("path");

const PORTAL_URL   = `${(process.env.SEMANTIQ_BASE_URL || "https://semantiq.example.invalid").replace(/\/+$/, "")}/portal/brands?sort=created-asc`;
const SESSION_FILE = path.join(__dirname, "semantiq-session.json");
const CDP_URL      = "http://localhost:9222";

(async () => {
  console.log("\n─────────────────────────────────────────────────────");
  console.log("  Connecting to Edge on localhost:9222...");
  console.log("─────────────────────────────────────────────────────\n");

  let browser;
  try {
    browser = await chromium.connectOverCDP(CDP_URL);
  } catch (e) {
    console.error("  ✖ Could not connect to Edge. Make sure Edge is running with:");
    console.error('    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe" --remote-debugging-port=9222\n');
    process.exit(1);
  }

  const contexts = browser.contexts();
  const ctx      = contexts[0] ?? await browser.newContext();
  const page     = await ctx.newPage();

  console.log("  ✔ Connected. Navigating to portal...\n");
  await page.goto(PORTAL_URL, { waitUntil: "domcontentloaded", timeout: 60_000 });

  console.log("  Complete SSO / MFA if prompted. Waiting up to 3 minutes...\n");

  // Poll until portal URL appears
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    const url = page.url();
    if (/azurestaticapps\.net\/portal/i.test(url)) {
      console.log("  ✔ Portal detected. Saving session...");
      await ctx.storageState({ path: SESSION_FILE });
      console.log(`  ✔ Session saved → ${SESSION_FILE}\n`);
      process.exit(0);
    }
    await new Promise(r => setTimeout(r, 1000));
  }

  console.error("  ✖ Timed out. Session not saved.\n");
  process.exit(1);
})();
