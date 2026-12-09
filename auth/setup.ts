/**
 * auth/setup.ts
 *
 * Run once to save an authenticated Shopify admin session to auth/admin.json.
 * The admin test suite reuses this session so login doesn't run every test.
 *
 * Usage:
 *   npx ts-node auth/setup.ts
 *
 * Or set credentials via env vars and run:
 *   ADMIN_URL=https://admin.shopify.com/store/my-store \
 *   ADMIN_EMAIL=you@example.com \
 *   ADMIN_PASSWORD=secret \
 *   npx ts-node auth/setup.ts
 */

import { chromium } from "@playwright/test";
import * as path from "path";
import * as fs from "fs";
import dotenv from "dotenv";

dotenv.config({ quiet: true } as any);

const ADMIN_URL      = process.env.ADMIN_URL      ?? "";
const ADMIN_EMAIL    = process.env.ADMIN_EMAIL    ?? "";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD ?? "";
const OUTPUT_PATH    = path.join(__dirname, "admin.json");

if (!ADMIN_URL || !ADMIN_EMAIL || !ADMIN_PASSWORD) {
  console.error(
    "Missing env vars. Set ADMIN_URL, ADMIN_EMAIL, and ADMIN_PASSWORD before running.",
  );
  process.exit(1);
}

(async () => {
  const browser = await chromium.launch({ headless: false }); // headless:false to handle 2FA if needed
  const context = await browser.newContext();
  const page    = await context.newPage();

  console.log(`Navigating to ${ADMIN_URL} ...`);
  await page.goto(ADMIN_URL, { waitUntil: "domcontentloaded" });

  // Fill email
  const emailInput = page.getByLabel(/email/i).or(page.locator("#account_email")).first();
  await emailInput.waitFor({ timeout: 15_000 });
  await emailInput.fill(ADMIN_EMAIL);

  const nextBtn = page.getByRole("button", { name: /next|continue/i }).first();
  if (await nextBtn.isVisible({ timeout: 2000 }).catch(() => false)) await nextBtn.click();

  // Fill password
  const passwordInput = page.getByLabel(/password/i).or(page.locator("#account_password")).first();
  await passwordInput.waitFor({ timeout: 10_000 });
  await passwordInput.fill(ADMIN_PASSWORD);
  await page.getByRole("button", { name: /log in|sign in/i }).first().click();

  // Wait for dashboard — if 2FA is required, the browser window stays open for manual completion
  console.log("Waiting for admin dashboard (complete 2FA manually if prompted)...");
  await page.waitForURL(/\/admin/, { timeout: 120_000 });

  await context.storageState({ path: OUTPUT_PATH });
  console.log(`Session saved to ${OUTPUT_PATH}`);

  await browser.close();
})();
