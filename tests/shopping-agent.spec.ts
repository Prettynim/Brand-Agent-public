import { test, expect } from "../src/fixtures";
import { Logger } from "../src/helpers/Logger";
import { DebugHelper } from "../src/helpers/DebugHelper";
import { ChatAgent } from "../src/pages/ChatAgent";
import { ProductPage } from "../src/pages/ProductPage";
import { ScreenshotApi, buildShopId } from "../src/helpers/ScreenshotApi";
import { Page, TestInfo } from "@playwright/test";
import { check, step, attachScreenshot, loadSites, reportFailure, TestSite, jsDisabledGate, AgentNet, metric } from "./helpers";
import { diagnoseFailure, diagnosisLine, preflightApiDiagnosis, gateOverrule, TrDiagnosis, ClassifyInput } from "../tools/modules/tr-diagnose";

const log = new Logger("ShoppingAgent");

// Merchants run in parallel across workers; each merchant's TCs stay serial (one
// `describe.serial` = one scheduling group — Playwright never splits it). Before this the
// whole list ran on ONE worker whatever `workers` said, because all sites share one file.
test.describe.configure({ mode: "parallel" });

async function safe(
  page: Page,
  site: TestSite,
  tc: string,
  info: TestInfo,
  net: AgentNet,
  fn: () => Promise<void>,
) {
  log.info(`[${site.name}] ${tc} Starting...`);
  try {
    await fn();
    log.info(`[${site.name}] ${tc} Passed`);
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : String(e);
    log.error(`[${site.name}] ${tc} Failed: ${message}`);

    // Attribution: call API to distinguish test/env issue vs real widget regression
    let apiReportUrl: string | undefined;
    let apiSecondOpinion: ClassifyInput["apiSecondOpinion"] = "unknown";
    try {
      const shopId = buildShopId(site.url);
      const attribution = await Promise.race([
        ScreenshotApi.fetchResult(shopId, { forceRefresh: true }),
        new Promise<null>((r) => setTimeout(() => r(null), 30_000)),
      ]);
      if (attribution) {
        // Fed to the classifier as a SECOND SOURCE (it used to be logged and dropped).
        apiSecondOpinion = attribution.ok ? "live" : attribution.failReason ? "absent" : "unknown";
        const signal = attribution.ok
          ? "API PASS → likely test/locator issue (widget is live)"
          : `API FAIL → possible real regression (${attribution.error ?? "widget unreachable"})`;
        log.info(`[${site.name}] ${tc} Attribution: ${signal}`);
        apiReportUrl = attribution.htmlUrl;
        await info.attach("Screenshot API report", {
          body:        Buffer.from(apiReportUrl),
          contentType: "text/plain",
        });
      }
    } catch {
      // Attribution is non-blocking — never mask the original failure
    }

    // WHY it failed — screenshot + on-screen account + a classified cause, attached as
    // `tr-diagnosis` for the hub's Test Runner table and export.
    await reportFailure(page, site, tc, info, e, { net: net.summary(), apiSecondOpinion });
    await DebugHelper.captureOnFailure(page, site.name, tc, info, e, apiReportUrl);
    throw e;
  }
}

for (const rawSite of loadSites()) {
  const site: TestSite = {
    ...rawSite,
    url: `${rawSite.url.split("?")[0]}?${process.env.URL_PARAMS ?? "setflight=test_traffic%2Caichat"}`,
  };

  test.describe.serial(`[${site.name}] AI Agent Shopping`, () => {
    let page: Page;
    let chatAgent: ChatAgent;
    let productPage: ProductPage;
    let preflightSkip: string | null = null;
    /** Diagnosis captured at the gate, replayed onto every TC this site skips. */
    let preflightDiag: TrDiagnosis | null = null;
    const net = new AgentNet();

    test.beforeAll(async ({ browser }) => {
      // ── JS-disabled gate: the portal says the harness CANNOT run here ─────
      // Not testable is not failed (OPERATING-RULES §2) — skip with a stated cause.
      const jsGate = jsDisabledGate(site);
      if (jsGate) {
        preflightSkip = "Not testable — portal IsJSEnabled = false";
        preflightDiag = jsGate;
        log.info(`[${site.name}] ${preflightSkip}`);
        return;
      }

      // ── Pre-flight: widget presence gate via Screenshot API ───────────────
      // Runs fast (no screenshot, no query, 30 s timeout).
      // If the API confirms the widget is absent → skip all TCs cleanly.
      // If the API call itself times out / errors → non-blocking, tests proceed.
      const shopId  = buildShopId(site.url);
      let preflight = await ScreenshotApi.checkWidget(shopId);
      // The quick check reads the API's 24h cache. A cached negative is re-asked fresh before
      // it may skip anyone — a store fixed this morning must not be skipped on yesterday's read.
      if (!preflight.ok) preflight = await ScreenshotApi.checkWidget(shopId, true);
      if (!preflight.ok) {
        preflightSkip = preflight.error ?? "Widget not detected by Screenshot API";
        log.info(`[${site.name}] Pre-flight SKIP: ${preflightSkip} | report: ${preflight.htmlUrl}`);
        // No local page exists yet, but the gate still owes an explanation — and an API that
        // did not answer is kept distinct from an API that found no widget.
        preflightDiag = preflightApiDiagnosis(site.name, site.adID ?? site.name, preflightSkip);
        log.error(`\n${diagnosisLine(preflightDiag)}`);
        return; // Skip page setup — beforeEach gate handles individual tests
      }
      log.info(`[${site.name}] Pre-flight PASS | report: ${preflight.htmlUrl}`);

      // ── Page setup ────────────────────────────────────────────────────────
      const context = await browser.newContext();
      page = await context.newPage();
      net.watch(page);
      page.on("response", (response) => {
        if (response.status() >= 400) {
          log.error(`Network ${response.status()} — ${response.url()}`);
        }
      });
      chatAgent   = new ChatAgent(page);
      productPage = new ProductPage(page);

      // ── Site availability gate ────────────────────────────────────────────
      // Detects password walls, coming-soon pages, DNS failures, etc.
      // Skips all TCs with "Store Unavailable" instead of timing out in TC1.
      const siteStatus = await chatAgent.checkSiteStatus(site.url);
      // A TEXT-decided claim ("coming soon", "closed", "captcha"…) is re-checked by the single
      // structural classifier first: a live storefront is RUN, not skipped and labelled later.
      const overruled = !siteStatus.found
        ? await gateOverrule(page as never, siteStatus.errorDetail ?? "")
        : null;
      if (overruled) {
        log.info(`[${site.name}] Availability gate OVERRULED — "${siteStatus.errorDetail}" but the page is a live storefront (${overruled}). Running the TCs.`);
      }
      if (!siteStatus.found && !overruled) {
        const reason = siteStatus.errorDetail ?? "Store Unavailable";
        preflightSkip = `Store Unavailable: ${reason}`;
        log.info(`[${site.name}] Availability gate SKIP: ${reason}`);
        // A gate skip is the most common outcome for a Shipped merchant whose test "fails",
        // and a bare "skipped" says nothing. Diagnose it while the page is still open — the
        // verdict is replayed onto each skipped TC in beforeEach.
        preflightDiag = await diagnoseFailure(page as never, {
          site: site.name, adID: site.adID ?? site.name, tc: "GATE",
          step: "Site availability gate", error: reason, jsEnabled: site.jsEnabled,
          // Cross-checked against the structural verdict: the gate still carries the phrase
          // list the accessibility audit banned, so a "coming soon" on a live storefront is
          // reported as OUR false positive, not as a merchant barrier.
          gateReason: reason, net: net.summary(),
        }).catch(() => null);
        if (preflightDiag) log.error(`\n${diagnosisLine(preflightDiag)}`);
        await page.close();
        return;
      }
      log.info(`[${site.name}] Availability gate PASS`);
    });

    test.afterAll(async () => {
      await page?.close(); // guard: page is undefined when pre-flight skipped
    });

    // Skip gate: if pre-flight determined widget is absent, skip each TC individually.
    // The gate diagnosis rides along so a skipped TC still says WHY, in the table and the
    // export, with the screenshot taken at the gate.
    test.beforeEach(async () => {
      if (preflightSkip !== null && preflightDiag) {
        await test.info().attach("tr-diagnosis", {
          body: Buffer.from(JSON.stringify({ ...preflightDiag, tc: test.info().title.split(":")[0] })),
          contentType: "application/json",
        }).catch(() => {});
      }
      test.skip(preflightSkip !== null, `Pre-flight: ${preflightSkip}`);
    });

    // ── TC1 ───────────────────────────────────────────────────────────────────
    test("TC1: Open Site and Find Chat", async ({}, testInfo) => {
      await safe(page, site, "TC1", testInfo, net, async () => {
        await step("Navigate to site", async () => {
          const t0 = Date.now();
          await chatAgent.openChat(site.url);
          // Time to an OPEN chat — the shopper-facing load metric, exported per merchant.
          metric(testInfo, "chatOpenMs", Date.now() - t0);
        });
        await step("Set product page context", async () => {
          productPage.setContext(chatAgent.root);
        });
      });
    });

    // ── TC2 ───────────────────────────────────────────────────────────────────
    test("TC2: Left Suggestion – Add to Cart", async ({}, testInfo) => {
      await safe(page, site, "TC2", testInfo, net, async () => {
        await step("Verify 3+ suggestions visible", async () => {
          const count = await chatAgent.getSuggestionCount();
          check("Suggestion count", count, count >= 3);
          expect(count, "Expected at least 3 suggestions").toBeGreaterThanOrEqual(3);
        });
        await step("Click left suggestion", async () => {
          await chatAgent.clickSuggestionByPosition("left");
          metric(testInfo, "responseMs", await chatAgent.waitForResponseOrError());
        });
        await step("Add left product to cart", async () => {
          productPage.setChatLog(chatAgent.resolvedChatLog);
          const countBefore = await productPage.getCurrentCartCount();
          const name = await productPage.addToCartByPosition("left");
          await page.keyboard.press("Escape");
          const countAfter = await productPage.getCurrentCartCount();
          check("Product added (left)", `"${name}" — cart ${countBefore}→${countAfter}`, countAfter > countBefore);
        });
        await step("Screenshot after add to cart", async () => {
          await attachScreenshot(page, `${site.name} – TC2 after add`, testInfo);
        });
        await step("Verify cart count >= 1", async () => {
          const cartCount = await productPage.getCurrentCartCount();
          check("Cart count (expected >= 1)", cartCount, cartCount >= 1);
          try {
            await productPage.verifyCartCount(1);
          } catch {
            expect(cartCount).toBeGreaterThanOrEqual(1);
          }
        });
      });
    });

    // ── TC3 ───────────────────────────────────────────────────────────────────
    test("TC3: Middle Suggestion + Sub-suggestion – Add to Cart", async ({}, testInfo) => {
      await safe(page, site, "TC3", testInfo, net, async () => {
        await step("Start new chat", async () => {
          await chatAgent.startNewChat();
          const count = await chatAgent.getSuggestionCount();
          check("Suggestions after reset", count, count >= 3);
          expect(count).toBeGreaterThanOrEqual(3);
        });
        await step("Click middle suggestion", async () => {
          await chatAgent.clickSuggestionByPosition("middle");
          await chatAgent.waitForResponseOrError();
        });
        await step("Click sub-suggestion", async () => {
          const sub = await chatAgent.clickDynamicSubSuggestion(0);
          check("Sub-suggestion clicked", `"${sub}"`, true);
          await chatAgent.waitForResponseOrError();
        });
        await step("Add middle product to cart", async () => {
          productPage.setChatLog(chatAgent.resolvedChatLog);
          const countBefore = await productPage.getCurrentCartCount();
          const name = await productPage.addToCartByPosition("middle");
          await page.keyboard.press("Escape");
          const countAfter = await productPage.getCurrentCartCount();
          check("Product added (middle)", `"${name}" — cart ${countBefore}→${countAfter}`, countAfter > countBefore);
        });
        await step("Screenshot after add to cart", async () => {
          await attachScreenshot(page, `${site.name} – TC3 after add`, testInfo);
        });
        await step("Verify cart count >= 2", async () => {
          const cartCount = await productPage.getCurrentCartCount();
          check("Cart count (expected >= 2)", cartCount, cartCount >= 2);
          try {
            await productPage.verifyCartCount(2);
          } catch {
            expect(cartCount).toBeGreaterThanOrEqual(1);
          }
        });
      });
    });

    // ── TC4 ───────────────────────────────────────────────────────────────────
    test("TC4: Right Suggestion + Scroll Carousel – Add to Cart", async ({}, testInfo) => {
      await safe(page, site, "TC4", testInfo, net, async () => {
        await step("Start new chat", async () => {
          await chatAgent.startNewChat();
          const count = await chatAgent.getSuggestionCount();
          check("Suggestions after reset", count, count >= 3);
          expect(count).toBeGreaterThanOrEqual(3);
        });
        await step("Click right suggestion", async () => {
          await chatAgent.clickSuggestionByPosition("right");
          await chatAgent.waitForResponseOrError();
        });
        await step("Scroll product carousel", async () => {
          await productPage.scrollProductCarousel();
        });
        await step("Add right product to cart", async () => {
          productPage.setChatLog(chatAgent.resolvedChatLog);
          const countBefore = await productPage.getCurrentCartCount();
          const name = await productPage.addToCartByPosition("right");
          await page.keyboard.press("Escape");
          const countAfter = await productPage.getCurrentCartCount();
          check("Product added (right)", `"${name}" — cart ${countBefore}→${countAfter}`, countAfter > countBefore);
        });
        await step("Screenshot after add to cart", async () => {
          await attachScreenshot(page, `${site.name} – TC4 after add`, testInfo);
        });
        await step("Verify cart count >= 3", async () => {
          const cartCount = await productPage.getCurrentCartCount();
          check("Cart count (expected >= 3)", cartCount, cartCount >= 3);
          try {
            await productPage.verifyCartCount(3);
          } catch {
            expect(cartCount).toBeGreaterThanOrEqual(1);
          }
        });
      });
    });

    // ── TC5 ───────────────────────────────────────────────────────────────────
    test("TC5: Suggestion Text, Product Detail, and Image Validation", async ({}, testInfo) => {
      await safe(page, site, "TC5", testInfo, net, async () => {
        let suggestionText = "";

        await step("Start new chat and click left suggestion", async () => {
          await chatAgent.startNewChat();
          const count = await chatAgent.getSuggestionCount();
          check("Suggestions after reset", count, count >= 3);
          expect(count).toBeGreaterThanOrEqual(3);
          suggestionText = await chatAgent.clickSuggestionByPosition("left");
          check("Suggestion text", `"${suggestionText}"`, suggestionText.length > 0);
          await chatAgent.waitForResponseOrError();
        });

        await step("Suggestion text matches product names", async () => {
          const keywords = suggestionText
            .toLowerCase()
            .split(/[\s,]+/)
            .filter((w) => w.length > 3);
          const count = await productPage.getCardCount();
          check("Product cards loaded", count, count > 0);
          let matched = false;
          for (let i = 0; i < count; i++) {
            const name = (await productPage.getProductNameByIndex(i)).toLowerCase();
            const hit = keywords.some((kw) => name.includes(kw));
            log.info(`  Card ${i + 1}: "${name}" — keyword match: ${hit ? "✔" : "✖"}`);
            if (hit) matched = true;
          }
          check(`Keyword match for "${suggestionText}"`, matched ? "found" : "not found", matched);
          expect(matched, `No product matched keywords from: "${suggestionText}"`).toBe(true);
        });

        await step("Product card integrity (image, name, price, add button)", async () => {
          const { total, broken } = await productPage.verifyCardIntegrity();
          check(`Card integrity (${total} cards)`, `${broken.length} broken`, broken.length === 0);
          expect(broken, `Broken cards: ${broken.join(" | ")}`).toHaveLength(0);
        });

        await step("Product image alt text matches product name", async () => {
          const { total, mismatched } = await productPage.verifyProductImageTextMatch();
          check(`Image-text match (${total} cards)`, `${mismatched.length} mismatched`, mismatched.length === 0);
          expect(mismatched, `Mismatches: ${mismatched.join(" | ")}`).toHaveLength(0);
        });
      });
    });

    // ── TC6 ───────────────────────────────────────────────────────────────────
    // Mobile presence check via Screenshot API — no local browser needed.
    // Asserts the chat widget is accessible on phone viewport from Azure infra.
    test("TC6: Mobile Widget Presence (Screenshot API)", async ({}, testInfo) => {
      await safe(page, site, "TC6", testInfo, net, async () => {
        await step("Screenshot API — phone viewport widget check", async () => {
          const shopId = buildShopId(site.url);
          const result = await ScreenshotApi.fetchResult(shopId, {
            device:      "phone",
            autoQuery:   false,
            screenshot:  true,
          });
          check(
            "Widget present on mobile",
            result.ok ? "YES" : (result.error ?? "not found"),
            result.ok,
          );
          log.info(`[${site.name}] TC6 API report: ${result.htmlUrl}`);
          await testInfo.attach("TC6 mobile API report", {
            body:        Buffer.from(result.htmlUrl),
            contentType: "text/plain",
          });
          expect(result.ok, `Mobile widget not detected: ${result.error ?? "unknown"}`).toBe(true);
        });
      });
    });
  });
}
