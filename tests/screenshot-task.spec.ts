/**
 * Screenshot Task
 *
 * Quick per-site screenshots after adding an item to cart.
 * Saved to: screenshots/YYYY-MM-DD/<site-name>_<label>.png
 *
 * Usage:
 *   npm run screenshot                  ← all sites, left suggestion
 *   npm run screenshot:headed           ← visible browser
 *   SCREENSHOT_POS=right npm run screenshot  ← use right suggestion
 */

import { test } from "@playwright/test";
import { ChatAgent } from "../src/pages/ChatAgent";
import { ProductPage } from "../src/pages/ProductPage";
import { Logger } from "../src/helpers/Logger";
import * as fs from "fs";
import * as path from "path";
import { loadSites } from "./helpers";

const sites = loadSites();

const log        = new Logger("ScreenshotTask");
const urlParams  = process.env.URL_PARAMS  ?? "setflight=test_traffic%2Caichat";
const position   = (process.env.SCREENSHOT_POS ?? "left") as "left" | "middle" | "right";

async function save(page: import("@playwright/test").Page, siteName: string, testInfo: import("@playwright/test").TestInfo) {
  const folder   = path.join("screenshots", siteName);
  fs.mkdirSync(folder, { recursive: true });
  const filePath = path.join(folder, "after.png");
  const buf      = await page.screenshot({ fullPage: false, path: filePath });
  await testInfo.attach("after", { body: buf, contentType: "image/png" });
  log.info(`Saved: ${filePath}`);
}

for (const site of sites) {
  const siteUrl = `${site.url}?${urlParams}`;

  test(`[Screenshot] ${site.name}`, async ({ page }, testInfo) => {
    const chatAgent   = new ChatAgent(page);
    const productPage = new ProductPage(page);

    // 1. Open site + chat
    await test.step("Open chat", async () => {
      await chatAgent.openChat(siteUrl);
      productPage.setContext(chatAgent.root);
    });

    // 2. Click suggestion
    await test.step(`Click ${position} suggestion`, async () => {
      await chatAgent.clickSuggestionByPosition(position);
      await chatAgent.waitForResponseOrError();
    });

    // 3. Add to cart
    await test.step("Add to cart", async () => {
      await productPage.addToCartByPosition(position);
      await page.keyboard.press("Escape");
      await page.waitForTimeout(300);
    });

    await save(page, site.name, testInfo);
    log.info(`Done: ${site.name}`);
  });
}
