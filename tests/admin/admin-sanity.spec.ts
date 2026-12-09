/**
 * Shopify Admin Sanity Suite
 *
 * A1 – Admin login and dashboard loads
 * A2 – Products list is accessible and has items
 * A3 – Orders list is accessible
 * A4 – AI Agent app is installed
 */

import { test, expect } from "@playwright/test";
import { AdminPage } from "../../src/pages/AdminPage";
import { Logger } from "../../src/helpers/Logger";
import { Page } from "@playwright/test";
import * as fs from "fs";
import * as path from "path";
import adminSites from "../../test-data/admin-sites.json";

const authFile = path.join(__dirname, "../../auth/admin.json");
const authState = fs.existsSync(authFile) ? { storageState: authFile } : {};

const log = new Logger("AdminSanity");

for (const site of adminSites) {
  test.describe.serial(`[Admin] ${site.name}`, () => {
    let page: Page;
    let admin: AdminPage;

    test.beforeAll(async ({ browser }) => {
      const context = await browser.newContext(authState);
      page  = await context.newPage();
      admin = new AdminPage(page);
    });

    test.afterAll(async () => {
      await page.close();
    });

    // ── A1: Login and dashboard ───────────────────────────────────────────────
    test("A1: Admin login and dashboard loads", async () => {
      await test.step("Navigate to admin", async () => {
        await admin.navigate(site.adminUrl);
      });

      await test.step("Login if not already authenticated", async () => {
        if (!(await admin.isLoggedIn())) {
          if (!site.email || !site.password) {
            throw new Error(
              `Admin credentials missing for "${site.name}". Set email/password in test-data/admin-sites.json or use auth/setup.ts to save a session.`,
            );
          }
          await admin.login(site.email, site.password);
        }
      });

      await test.step("Dashboard is loaded", async () => {
        await admin.verifyDashboardLoaded();
        const title = await admin.getDashboardTitle();
        log.info(`Dashboard title: "${title}"`);
      });
    });

    // ── A2: Products list ─────────────────────────────────────────────────────
    test("A2: Products list is accessible and has items", async () => {
      await test.step("Navigate to products", async () => {
        await admin.navigateTo("products");
      });

      await test.step("At least 1 product exists", async () => {
        const count = await admin.getProductCount();
        log.info(`Product count: ${count}`);
        expect(count, "Expected at least 1 product in the store").toBeGreaterThan(0);
      });
    });

    // ── A3: Orders list ───────────────────────────────────────────────────────
    test("A3: Orders list is accessible", async () => {
      await test.step("Navigate to orders", async () => {
        await admin.navigateTo("orders");
      });

      await test.step("Orders page loaded", async () => {
        await expect(page).toHaveURL(/\/orders/, { timeout: 15_000 });
        log.info("Orders page loaded");
      });
    });

    // ── A4: AI Agent app installed ────────────────────────────────────────────
    test("A4: AI Agent app is installed", async () => {
      await test.step("Check installed apps", async () => {
        const installed = await admin.isAppInstalled("ai");
        log.info(`AI Agent app installed: ${installed}`);
        expect(installed, "AI Agent app should be installed in Shopify admin").toBe(true);
      });
    });
  });
}
