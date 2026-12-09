/**
 * ChatAgent.ts
 *
 * Page object for the AI shopping chat widget (Brand Agent) embedded in Shopify stores.
 *
 * Responsibilities:
 *   - Entry point detection: finds the chat icon/button across 8000+ store themes
 *     using a prioritised 4-tier fallback chain (primary → fallback → named iframe → dynamic frames)
 *   - Context switching: after opening chat, detects whether the widget renders in
 *     the main page or inside an iframe and updates `this.root` accordingly
 *   - Suggestion interaction: clicks left / middle / right initial suggestions,
 *     handles nested sub-suggestions transparently
 *   - Chat reset: restarts the chat session via the menu; retries up to 5× with
 *     linear backoff (5s, 10s, 15s…) on rate-limit errors
 *   - Site status check: pre-flight inspection that classifies exactly WHY a store
 *     is inaccessible (Coming Soon, password wall, HTTP 4xx, DNS, SSL, chat absent)
 *
 * Frame context model:
 *   this.root     – Points to the context (Page or FrameLocator/Frame) where the
 *                   chat log lives. Set by detectChatContext() after openChat().
 *                   ProductPage.setContext(chatAgent.root) must be called after
 *                   openChat() so both page objects share the same frame reference.
 *   this.chatLog  – Locator for the chat log element (role="log" name=/chat/i).
 *                   Always relative to this.root.
 *
 * Key methods:
 *   openChat(url)                    – Navigate, dismiss popups, open chat, detect context
 *   checkSiteStatus(url)             – Classify store accessibility before opening chat
 *   clickSuggestionByPosition(pos)   – Click left / middle / right initial suggestion
 *   clickDynamicSubSuggestion(index) – Click a sub-suggestion by index
 *   waitForResponseOrError(minCards) – Wait for AI response; auto-clicks sub-suggestions
 *   startNewChat()                   – Reset chat with retry + linear backoff
 *   getSiteLanguage()                – Read <html lang> for language detection
 *   getLastAIResponseText()          – Extract last AI message (role-based + fallback)
 */
import {
  Page,
  Locator,
  FrameLocator,
  Frame,
  expect,
  TestInfo,
} from "@playwright/test";
import { BasePage } from "./BasePage";
import { ADD_TO_CART_REGEX } from "../helpers/constants";

export class ChatAgent extends BasePage {
  private entrypoint: Locator;
  private chatLog: Locator;
  public root: Page | FrameLocator | Frame;
  /** Expose the resolved chat-log locator so ProductPage can sync to the exact same reference. */
  get resolvedChatLog(): Locator { return this.chatLog; }
  private readonly addToCartRegex = ADD_TO_CART_REGEX;
  private readonly MAX_SUB_CLICKS = 3;

  constructor(page: Page) {
    super(page, "ChatAgent");
    this.root = page;
    this.entrypoint = this.page.getByTestId("entrypoint-text").first();
    this.chatLog = this.root
      .getByRole("log", { name: /chat/i })
      .first();
  }

  /**
   * Intercept a network request matching `urlPattern` and return a mocked JSON response.
   * Useful for unit-testing UI behaviour without hitting the real Brand Agent backend.
   *
   * @param urlPattern   - URL string or regex to match, e.g. /\/api\/chat/
   * @param mockResponse - Object that will be JSON-serialised and returned as the response body.
   */
  async mockAIResponse(urlPattern: string | RegExp, mockResponse: any) {
    await this.page.route(urlPattern, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(mockResponse),
      });
    });
  }

  /**
   * Dismiss any modal popup that may obscure the chat entry point.
   *
   * Iterates up to 3 times to handle multiple stacked popups (e.g. a newsletter
   * modal followed by a cookie consent banner). Catches and ignores click errors
   * so a transient overlay never blocks the test.
   *
   * Covers common Shopify popup patterns:
   *   - Generic close/dismiss buttons (various aria-labels)
   *   - "No thanks" / "I decline" / "Rather pay full price" links and buttons
   *   - GDPR / Cookiebot consent banners (must accept before Brand Agent renders)
   */
  async closePopupIfPresent() {
    const closeSelectors = [
      this.page.getByRole("button", { name: "Close" }),
      this.page.getByRole("button", { name: "Close dialog" }),
      this.page.getByLabel("Close"),
      this.page.getByLabel("close"),
      this.page.getByLabel("Dismiss"),
      this.page.getByRole("button", { name: /no thanks/i }),
      this.page.getByRole("link",   { name: /no,?\s*thanks/i }),   // some popups use <a> not <button>
      this.page.getByRole("button", { name: /i decline/i }),
      this.page.getByRole("button", { name: /rather pay full price/i }),
      this.page.locator("button[class*='close'], [aria-label*='close']"),
      this.page.locator("a").filter({ hasText: /no,?\s*thanks/i }), // fallback: plain anchor
      // GDPR / Cookiebot consent banners — must accept before Brand Agent widget renders
      this.page.locator("#CybotCookiebotDialogBodyButtonAccept").first(),   // Cookiebot "Allow all"
      this.page.getByRole("button", { name: /^allow all|accept all|accept cookies/i }).first(),
      this.page.getByRole("button", { name: /^agree|consent|got it/i }).first(),
    ];

    // Loop up to 3 times to handle multiple stacked popups
    for (let i = 0; i < 3; i++) {
      if (this.page.isClosed()) return;
      let closedAny = false;
      for (const selector of closeSelectors) {
        if (this.page.isClosed()) return;
        const target = selector.first(); // Use .first() to avoid strict mode violations
        if (await target.isVisible({ timeout: 300 }).catch(() => false)) {
          this.log.info("Closing a popup...");
          await target.click({ timeout: 2000 }).catch(() => {});
          await target.waitFor({ state: "hidden", timeout: 500 }).catch(() => {});
          closedAny = true;
          break; // one popup per outer iteration — avoids re-clicking the same element
        }
      }
      if (!closedAny) break;
    }
  }

  private logEntrypoint(type: "icon" | "navigation" | "iframe", label: string) {
    const tag = type === "icon"       ? "[ICON]"
              : type === "navigation" ? "[NAVIGATION]"
                                      : "[IFRAME]";
    this.log.info(`Entrypoint found ${tag} ${label}`);
  }

  private async findEntrypointWithFallback(): Promise<Locator> {
    type Candidate = { locator: Locator; type: "icon" | "navigation"; label: string };

    const primaryCandidates: Candidate[] = [
      // Shopping Agent widget — matches the "group[name*=shopping agent]" pattern used by the AI widget
      { locator: this.page.getByRole("group", { name: /shopping.?agent/i }).getByRole("button").first(), type: "navigation", label: "Shopping Agent group button" },
      { locator: this.page.locator("#ads-agent-host button").first(),                          type: "icon",       label: "ads-agent-host button"     },
      { locator: this.page.locator("[id*='ads-agent'] button, [class*='ads-agent'] button").first(), type: "icon", label: "ads-agent button variant"  },
      { locator: this.page.getByRole("button", { name: /ask me anything|shop with ai/i }).first(), type: "navigation", label: "Ask me anything / Shop with AI button" },
      { locator: this.page.getByRole("button", { name: /ai icon/i }).first(),                  type: "icon",       label: "AI icon button"            },
      { locator: this.page.getByTestId("entrypoint-text").first(),                             type: "icon",       label: "entrypoint-text testid"    },
      { locator: this.page.locator(".agent-button, [class*='chat-launcher']").first(),         type: "icon",       label: ".agent-button / chat-launcher" },
    ];

    const fallbackCandidates: Candidate[] = [
      { locator: this.page.getByLabel(/chat|message|agent|support|help/i).first(),             type: "navigation", label: "aria-label chat/message/agent" },
      { locator: this.page.getByRole("button", { name: /start.*chat|ask agent|message/i }).first(), type: "navigation", label: "Start chat / Ask agent button" },
      { locator: this.page.locator("[data-testid*='chat'], [data-testid*='agent']").first(),   type: "icon",       label: "data-testid chat/agent"    },
      // Exclude Shopify Inbox ("Shopify online store chat") and support widgets from the aria-label/title fallback
      { locator: this.page.locator('[aria-label*="chat" i]:not([aria-label*="shopify" i]):not([aria-label*="support" i]) button, [title*="chat" i]:not([title*="shopify" i]) button').first(), type: "navigation", label: "aria-label/title chat button" },
      { locator: this.page.locator(".chat-button, [id*='chat-widget'], [id*='chat-icon']").first(), type: "icon",  label: ".chat-button / chat-widget / chat-icon" },
    ];

    // Try primary candidates first
    const primaryCombined = primaryCandidates.map(c => c.locator).reduce((acc, loc) => acc.or(loc));
    try {
      await primaryCombined.waitFor({ state: "visible", timeout: 15_000 });
      for (const candidate of primaryCandidates) {
        if (await candidate.locator.isVisible()) {
          this.logEntrypoint(candidate.type, candidate.label);
          return candidate.locator;
        }
      }
    } catch (e) {}

    // Try fallback candidates
    const fallbackCombined = fallbackCandidates.map(c => c.locator).reduce((acc, loc) => acc.or(loc));
    try {
      await fallbackCombined.waitFor({ state: "visible", timeout: 5_000 });
      for (const candidate of fallbackCandidates) {
        if (await candidate.locator.isVisible()) {
          this.logEntrypoint(candidate.type, candidate.label);
          return candidate.locator;
        }
      }
    } catch (e) {}

    // Check iframe fallback separately
    const iframeSelectors = [
      "iframe[title*='chat']",
      "iframe[title*='Chat']",
      "iframe[title*='support']",
      "iframe[title*='help']",
      "iframe[name*='chat']",
      "iframe[name*='Chat']",
      "iframe[id*='launcher']",
      "iframe[id*='shopify-chat']",
    ];

    for (const selector of iframeSelectors) {
      const btn = this.page
        .frameLocator(selector)
        .locator("button, [role='button'], [data-testid*='launcher']")
        .first();
      try {
        if (await btn.isVisible({ timeout: 5000 })) {
          this.logEntrypoint("iframe", `iframe selector: ${selector}`);
          return btn;
        }
      } catch (e) {}
    }

    // Scan all frames dynamically
    for (const frame of this.page.frames()) {
      if (frame === this.page.mainFrame() || frame.isDetached()) continue;
      if (frame.url().includes("google.com") || frame.url().includes("youtube.com")) continue;

      const btn = frame
        .locator("button, [role='button'], [data-testid*='launcher']")
        .first();
      try {
        if (await btn.isVisible({ timeout: 500 })) {
          this.logEntrypoint("iframe", `dynamic frame: ${frame.url()}`);
          return btn;
        }
      } catch (e) {}
    }

    return this.entrypoint;
  }

  private async detectChatContext() {
    // /chat/i matches EN "Chat conversation", PT "Conversa de chat", ES "Conversación de chat", etc.
    const CHAT_LOG = /chat/i;

    // Reset to main page context
    this.root = this.page;
    this.chatLog = this.root.getByRole("log", { name: CHAT_LOG }).first();

    const startTime = Date.now();
    const timeout = 12000;

    // Expanded: covers non-standard titles used by Brand Agent / Microsoft AI widgets
    const iframeSelectors = [
      "iframe[title*='chat']",
      "iframe[title*='Chat']",
      "iframe[name*='chat']",
      "iframe[name*='Chat']",
      "iframe[id*='launcher']",
      "iframe[id*='web-messenger']",
      "iframe[id*='shopify-chat']",
      "iframe[title*='assistant']",
      "iframe[title*='Assistant']",
      "iframe[title*='brand']",
      "iframe[title*='Brand']",
      "iframe[title*='shopping']",
      "iframe[title*='Shopping']",
      "iframe[title*='widget']",
      "iframe[title*='Widget']",
      "iframe[title*='support']",
      "iframe[title*='Support']",
      "iframe[src*='microsoft']",
      "iframe[src*='shopify']",
    ];

    // CSS selectors used as fallback when role="log" is absent
    const chatContainerSelectors = [
      "[class*='chat-log']",
      "[class*='chatlog']",
      "[class*='chat_log']",
      "[class*='conversation']",
      "[class*='messages']",
      "[data-testid*='chat']",
      "[aria-label*='chat' i]",
      "[aria-label*='assistant' i]",
      "[aria-label*='conversation' i]",
    ];

    while (Date.now() - startTime < timeout) {
      // 1. Check if chat is on the main page
      if (await this.chatLog.isVisible({ timeout: 500 }).catch(() => false)) {
        return;
      }

      // 2. Check named iframes by selector
      for (const selector of iframeSelectors) {
        const frame = this.page.frameLocator(selector);
        const logInFrame = frame.getByRole("log", { name: CHAT_LOG }).first();
        if (await logInFrame.isVisible({ timeout: 300 }).catch(() => false)) {
          this.log.info(`Chat detected in iframe: ${selector}`);
          this.root = frame;
          this.chatLog = logInFrame;
          return;
        }
        // Also try broad role=log (no name filter) in case accessible name differs
        const broadInFrame = frame.getByRole("log").first();
        if (await broadInFrame.isVisible({ timeout: 200 }).catch(() => false)) {
          this.log.info(`Chat detected (broad role=log) in iframe: ${selector}`);
          this.root = frame;
          this.chatLog = broadInFrame;
          return;
        }
      }

      // 3. Scan all frames dynamically (handles dynamic IDs/names and Microsoft CDN iframes)
      for (const frame of this.page.frames()) {
        if (frame === this.page.mainFrame() || frame.isDetached()) continue;
        if (frame.url().includes("google.com") || frame.url().includes("youtube.com")) continue;

        // Try named role first, then broad role, then CSS containers
        const logInFrame = frame.getByRole("log", { name: CHAT_LOG }).first();
        if (await logInFrame.isVisible({ timeout: 500 }).catch(() => false)) {
          this.log.info(`Chat detected in dynamic frame: ${frame.url()}`);
          this.root = frame;
          this.chatLog = logInFrame;
          return;
        }

        const broadLogInFrame = frame.getByRole("log").first();
        if (await broadLogInFrame.isVisible({ timeout: 300 }).catch(() => false)) {
          this.log.info(`Chat detected (broad role=log) in dynamic frame: ${frame.url()}`);
          this.root = frame;
          this.chatLog = broadLogInFrame;
          return;
        }

        for (const css of chatContainerSelectors) {
          const el = frame.locator(css).first();
          if (await el.isVisible({ timeout: 200 }).catch(() => false)) {
            this.log.info(`Chat detected via CSS "${css}" in frame: ${frame.url()}`);
            this.root = frame;
            this.chatLog = el;
            return;
          }
        }
      }

      // 4. CSS container fallback on main page
      for (const css of chatContainerSelectors) {
        const el = this.page.locator(css).first();
        if (await el.isVisible({ timeout: 200 }).catch(() => false)) {
          this.log.info(`Chat detected via CSS "${css}" on main page`);
          this.chatLog = el;
          return;
        }
      }

      try {
        await this.page.waitForTimeout(500);
      } catch (e) {
        break;
      }
    }

    // Final fallback: broader role="log" without name restriction (Firefox/Mobile may compute
    // accessible names differently, so the /chat/i name filter fails even though the element exists).
    const broadLog = this.page.getByRole("log").first();
    if (await broadLog.isVisible({ timeout: 1000 }).catch(() => false)) {
      this.log.info("Chat detected via broad role=log fallback (main page)");
      this.chatLog = broadLog;
      return;
    }

    for (const frame of this.page.frames()) {
      if (frame === this.page.mainFrame() || frame.isDetached()) continue;
      const broadLogInFrame = frame.getByRole("log").first();
      if (await broadLogInFrame.isVisible({ timeout: 500 }).catch(() => false)) {
        this.log.info(`Chat detected via broad role=log fallback in frame: ${frame.url()}`);
        this.root = frame;
        this.chatLog = broadLogInFrame;
        return;
      }
    }
  }

  /**
   * Full chat-open sequence:
   *   1. Navigate to the store URL
   *   2. Dismiss any popups / cookie banners
   *   3. Find the chat entry point (icon, nav button, or iframe button)
   *   4. Click to open the chat widget
   *   5. Detect whether the chat renders in the main page or an iframe (detectChatContext)
   *   6. Assert the chat log is visible before returning
   *
   * After calling openChat(), always call `productPage.setContext(chatAgent.root)` so
   * ProductPage operates in the same frame context as ChatAgent.
   *
   * @param siteUrl - Full store URL including query params, e.g. "https://mystore.myshopify.com?setflight=..."
   * @throws        If the chat log is not visible within 15 s after clicking the entry point.
   */
  async openChat(siteUrl: string) {
    await this.navigate(siteUrl);
    await this.closePopupIfPresent();
    const entrypoint = await this.findEntrypointWithFallback();
    await this.waitForElement(entrypoint, 20_000);
    await this.safeClick(entrypoint, 15_000, true);
    await this.detectChatContext();
    await expect(this.chatLog).toBeVisible({ timeout: 15_000 });
  }

  /**
   * Click one of the initial suggestion chips in the chat.
   *
   * Position mapping (N = total suggestions):
   *   left   → index 0           (first chip)
   *   middle → index floor(N/2)  (centre chip)
   *   right  → index N-1         (last chip)
   *
   * @param position - Which suggestion to click.
   * @returns          The inner text of the clicked suggestion (for logging/assertions).
   * @throws           If no suggestion buttons are found within 10 s.
   */
  async clickSuggestionByPosition(
    position: "left" | "middle" | "right",
  ): Promise<string> {
    const suggestions = this.chatLog
      .locator("[role='group'] button")
      .filter({ hasText: /.+/ });
    this.log.info("Waiting for suggestion buttons to appear...");
    await this.waitForElement(suggestions.first(), 10_000);
    const count = await suggestions.count();

    if (count === 0) {
      throw new Error(
        "Missing Suggestion: No suggestion buttons found in chat",
      );
    }

    let index = 0;
    if (position === "left") index = 0;
    else if (position === "middle") index = Math.floor(count / 2);
    else index = count - 1;
    if (index >= count) index = count - 1;

    const text = await suggestions.nth(index).innerText();
    this.log.info(`Suggestion ${position} (${index + 1}/${count}): "${text}"`);
    await suggestions.nth(index).click();
    return text;
  }

  /**
   * Wait for the AI to finish responding and product cards to appear.
   *
   * The Brand Agent sometimes returns sub-suggestions instead of product cards
   * on the first response (e.g. "Men's shoes" → "Running" / "Casual" / "Dress").
   * This method automatically clicks the first sub-suggestion and waits again,
   * up to MAX_SUB_CLICKS (3) levels deep.
   *
   * Waits for:
   *   - "Thinking this through" / "Loading response" indicators to disappear
   *   - At least `minCards` add-to-cart buttons to appear
   *
   * @param minCards - Minimum number of product cards to wait for. Default: 3.
   *                   Pass 0 to only wait for the response without requiring cards.
   * @returns          Elapsed time in milliseconds from call start to cards appearing.
   * @throws           If no products appear after MAX_SUB_CLICKS attempts.
   */
  async waitForResponseOrError(minCards = 3): Promise<number> {
    const start = Date.now();

    const typing  = this.root.getByText("Thinking this through").first();
    const loading = this.root.getByText("Loading response").first();

    const error = this.root
      .locator("[role='alert'], .error, [data-testid='error']")
      .first();
    if (await error.isVisible({ timeout: 2_000 }).catch(() => false)) {
      const errorText = await error.innerText();
      throw new Error(`Suggestion Error: "${errorText}"`);
    }

    // Wait for cards or sub-suggestions — loop up to MAX_SUB_CLICKS levels deep
    for (let attempt = 0; attempt <= this.MAX_SUB_CLICKS; attempt++) {
      // Wait for AI to finish responding
      await Promise.all([
        typing.waitFor({ state: "hidden", timeout: 10_000 }).catch(() => {}),
        loading.waitFor({ state: "hidden", timeout: 10_000 }).catch(() => {}),
      ]);

      if (minCards > 0) {
        this.log.info(`Waiting for at least ${minCards} product card(s)... (attempt ${attempt + 1})`);
        await this.chatLog
          .getByRole("button", { name: this.addToCartRegex })
          .nth(minCards - 1)
          .waitFor({ timeout: 10_000 })
          .catch(() => {});
      }

      const cardCount = await this.chatLog
        .getByRole("button", { name: this.addToCartRegex })
        .count();

      if (cardCount >= (minCards > 0 ? 1 : 0)) {
        // Do NOT wait for networkidle here — it triggers lazy-image fetches that cause
        // the widget to briefly remove add-to-cart buttons, breaking callers.
        this.log.info(`Response OK: ${cardCount} cards loaded (${((Date.now() - start) / 1000).toFixed(1)}s)`);
        return Date.now() - start;
      }

      if (attempt === this.MAX_SUB_CLICKS) break;

      // No cards yet — look for sub-suggestions and click the first one
      const subBtns = this.chatLog
        .locator("[role='group'] button")
        .filter({ hasNotText: this.addToCartRegex })
        .filter({ hasText: /.+/ });
      const subCount = await subBtns.count();

      if (subCount === 0) break; // No cards, no sub-suggestions — give up

      const subText = await subBtns.first().innerText();
      this.log.info(`No cards — clicking sub-suggestion (${attempt + 1}/${this.MAX_SUB_CLICKS}): "${subText}"`);
      await subBtns.first().click();
    }

    if (minCards > 0) {
      throw new Error(
        "Suggestion Error: No products returned after suggestion click",
      );
    }
    return 0;
  }

  async clickSubSuggestion(text: string) {
    this.log.info(`Clicking sub-suggestion: "${text}"`);
    const subSuggestionBtn = this.chatLog
      .getByRole("button", { name: text })
      .first();
    await this.safeClick(subSuggestionBtn, 10000);
  }

  /**
   * Click a sub-suggestion button by index, filtering out non-suggestion buttons.
   *
   * Filters out: "View details", "Copy message", "Like message", "Dislike message",
   * and any add-to-cart buttons — leaving only the content suggestion chips.
   *
   * @param index - Zero-based index of the sub-suggestion to click. Clamped to valid range.
   * @returns       Inner text of the clicked sub-suggestion.
   * @throws        If no sub-suggestions are found within 10 s.
   */
  async clickDynamicSubSuggestion(index: number = 0): Promise<string> {
    this.log.info(`Clicking dynamic sub-suggestion at index: ${index}`);

    // Find buttons and filter out standard product card / chat action buttons
    const suggestions = this.chatLog
      .locator("button")
      .filter({
        hasNotText:
          /view details|copy message|like message|dislike message/i,
      })
      .filter({ hasNotText: this.addToCartRegex })
      .filter({ hasText: /[a-zA-Z]/ });

    await this.waitForElement(suggestions.first(), 10_000);
    const count = await suggestions.count();
    const targetIndex = Math.min(index, count - 1);
    const text = await suggestions.nth(targetIndex).innerText();

    await this.safeClick(suggestions.nth(targetIndex), 10_000);
    return text;
  }

  async sendMessage(message: string) {
    const input = this.root
      .getByPlaceholder(/Message Customer Support/i)
      .first();
    await this.waitForElement(input, 10_000);
    await input.fill(message);
    await input.press("Enter");
    this.log.info(`Sent message: "${message}"`);
  }

  async getChatProductCount(): Promise<number> {
    return await this.chatLog.getByRole("heading", { level: 3 }).count();
  }

  async getSuggestionCount(): Promise<number> {
    const suggestions = this.chatLog
      .locator("[role='group'] button")
      .filter({ hasText: /.+/ });
    // Wait for at least one suggestion to appear before counting
    await suggestions
      .first()
      .waitFor({ timeout: 5000 })
      .catch(() => {});
    return await suggestions.count().catch(() => 0);
  }

  /**
   * Reset the chat to its initial welcome state (clears conversation history).
   *
   * Sequence per attempt:
   *   1. Dismiss any lingering popups
   *   2. Ensure chat is open (re-open if drawer was closed)
   *   3. Click the menu button → "Start new chat" / "Restart" button
   *   4. Wait for the welcome heading to appear (chat fully reset)
   *   5. Wait for suggestion chips to reappear
   *
   * On rate-limit error ("too many retries"): reload the page and retry with
   * linear backoff (attempt × 5 s) to let the session token expire.
   *
   * @throws If the chat fails to reset after 5 attempts.
   */
  async startNewChat() {
    const maxRetries = 5;
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      // Close any lingering popups or dialogs before interacting with the menu
      await this.closePopupIfPresent();

      // Ensure the chat window is open before trying to reset it
      if (!(await this.chatLog.isVisible().catch(() => false))) {
        this.log.info("Chat is not open, clicking entry point first.");
        const entrypoint = await this.findEntrypointWithFallback();
        await this.safeClick(entrypoint, 15000, true);
        await this.detectChatContext(); // Re-detect context after opening
        await expect(this.chatLog).toBeVisible({ timeout: 10000 });
      }

      // Try to find the menu button with multiple selectors
      const menuBtn = this.root
        .locator(
          "[data-testid='menu-button'], button[aria-label*='Menu'], button[aria-label*='Options']",
        )
        .first();

      if (await menuBtn.isVisible({ timeout: 3000 }).catch(() => false)) {
        await menuBtn.click();
      }

      const restartBtn = this.root
        .getByRole("button", {
          name: /start.*new.*chat|restart|reset/i,
        })
        .first();
      await restartBtn.click();
      // Wait for the welcome message to ensure the chat has fully reset
      this.log.info("Waiting for chat welcome message after reset...");
      await expect(
        this.root.getByRole("heading", { name: /welcome/i }).first(),
      ).toBeVisible({ timeout: 10000 });

      // Wait for the initial suggestions to reappear after reset
      const suggestions = this.chatLog
        .locator("[role='group'] button")
        .filter({ hasText: /.+/ });
      const errorMessage = this.chatLog.getByText(/too many retries|error/i);

      // Wait for either the suggestions to load or an error to appear
      try {
        await expect(suggestions.first().or(errorMessage.first())).toBeVisible({
          timeout: 20_000,
        });
      } catch (e) {
        if (attempt < maxRetries) {
          this.log.info(
            `Timeout waiting for chat reset (Attempt ${attempt}/${maxRetries}). Reloading page to retry...`,
          );
          await this.page.reload({ waitUntil: "domcontentloaded" });
          continue;
        }
        throw e;
      }

      if (await errorMessage.first().isVisible()) {
        const text = await errorMessage.first().innerText();
        if (attempt < maxRetries) {
          const backoffDelay = attempt * 5000; // Linear backoff: 5s, 10s, 15s...
          this.log.info(
            `Error hit: "${text}". Retrying startNewChat in ${backoffDelay / 1000}s (Attempt ${attempt}/${maxRetries})...`,
          );
          await this.page.waitForTimeout(backoffDelay);
          this.log.info(
            "Reloading page to clear rate limits and get a fresh session...",
          );
          await this.page.reload({ waitUntil: "domcontentloaded" });
          continue;
        }
        throw new Error(`Chat Agent Error: ${text}`);
      }
      break; // Success, exit the loop
    }
  }

  /**
   * Navigate to `url` and return a structured result describing whether the
   * Brand Agent chat entry point is present and, if not, WHY the store is
   * inaccessible.  Never throws.
   *
   * Returned `errorDetail` strings match the categories produced by the
   * bulk-scan tool so results are directly comparable.
   */
  async checkSiteStatus(url: string): Promise<{ found: boolean; errorDetail?: string }> {
    // ── Step 1: Navigate — catch SSL / DNS / connection errors ───────────────
    let response: import("@playwright/test").Response | null = null;
    try {
      response = await this.page.goto(url, {
        waitUntil: "domcontentloaded",
        timeout: 30_000,
      });
    } catch (err: unknown) {
      const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
      if (/err_cert_|certificate|ssl|tls/i.test(msg))
        return { found: false, errorDetail: "Connection not private / not secure (SSL/TLS error)" };
      if (/err_name_not_resolved|getaddrinfo|nodename nor servname/i.test(msg))
        return { found: false, errorDetail: "DNS resolution failed - domain does not exist" };
      return { found: false, errorDetail: "Store is closed or unavailable" };
    }

    // ── Step 2: HTTP status ───────────────────────────────────────────────────
    const status = response?.status() ?? 0;
    if (status === 402) return { found: false, errorDetail: "Store currently unavailable (HTTP 402)" };
    if (status === 403) return { found: false, errorDetail: "HTTP 403 - Access forbidden" };
    if (status === 404) return { found: false, errorDetail: "HTTP 404 - Store not found" };
    if (status === 409) return { found: false, errorDetail: "Cloudflare block (HTTP 409)" };
    if (status === 423) return { found: false, errorDetail: "Store locked (HTTP 423)" };
    if (status >= 400) return { found: false, errorDetail: `HTTP ${status} - Store unavailable` };

    // ── Step 3: Page content analysis (HTTP 200 but store not usable) ─────────
    await this.closePopupIfPresent();

    const bodyText = await this.page
      .locator("body")
      .innerText({ timeout: 5_000 })
      .catch(() => "");
    const lower = bodyText.toLowerCase();

    // Password wall — Shopify renders /password page for protected stores
    const hasPasswordForm = await this.page
      .locator('form[action="/password"]')
      .isVisible({ timeout: 1_500 })
      .catch(() => false);
    if (
      hasPasswordForm ||
      /enter.*using.*password|this store is password|protected by a password/i.test(lower)
    )
      return { found: false, errorDetail: "Store is behind a password wall (not publicly accessible)" };

    // Coming soon / pre-launch page
    if (/coming soon|launching soon|opening soon|be the first to know|notify me when/i.test(lower))
      return { found: false, errorDetail: "Store shows a coming soon / launching soon page" };

    // Closed / unavailable
    if (/this store is (currently )?unavailable|store.*is closed|we.*are closed|temporarily closed|closed for/i.test(lower))
      return { found: false, errorDetail: "Store is closed or unavailable" };

    // Generic Shopify-served error pages (200 but error content)
    if (
      /this domain is no longer|we couldn.t find this store|page not found|something went wrong|internal server error/i.test(
        lower,
      )
    )
      return { found: false, errorDetail: "Store page contains error content (domain expired or misconfigured)" };

    // Bot protection / Cloudflare challenge page
    if (
      /just a moment|checking your browser|enable javascript and cookies|ddos protection|attention required|verify you are human|captcha|cf-browser-verification/i.test(
        lower,
      )
    )
      return { found: false, errorDetail: "Bot protection / Cloudflare challenge — browser automation blocked" };

    // ── Step 3.5: JS environment check (myshopify.com only) ──────────────────
    // window.Shopify is only present on Shopify stores. For custom-domain or
    // non-Shopify sites, skip this check entirely — Brand Agent may still be
    // deployed there via a different integration path.
    if (this.page.url().includes('myshopify.com')) {
      const hasShopifyGlobal = await this.page.waitForFunction(
        () => typeof (window as any).Shopify !== 'undefined',
        { timeout: 3_000 }
      ).then(() => true).catch(() => false);
      if (!hasShopifyGlobal) {
        const details = await this.page.evaluate(() => ({
          scripts: document.querySelectorAll('script[src]').length,
          readyState: document.readyState,
        })).catch(() => ({ scripts: 0, readyState: 'unknown' }));
        return {
          found: false,
          errorDetail: `No JavaScript — Shopify globals missing (scripts: ${details.scripts}, readyState: ${details.readyState})`,
        };
      }
    }

    // ── Step 4: Entry point detection ────────────────────────────────────────
    const entrypoint = await this.findEntrypointWithFallback();
    const found = await entrypoint.isVisible({ timeout: 3_000 }).catch(() => false);

    if (!found)
      return { found: false, errorDetail: "Chat entry point not found — widget may be disabled or not deployed on this store" };

    return { found: true };
  }

  async screenshotChat(siteName: string, label: string, testInfo?: TestInfo) {
    const ts = new Date().toISOString().replace(/[:.]/g, "-");
    const filePath = `screenshots/${siteName}_${label}_${ts}.png`;
    let buf: any;

    if (await this.chatLog.isVisible().catch(() => false)) {
      await this.chatLog.evaluate((el) => (el.scrollTop = 0));
      await this.page.waitForTimeout(1000);

      const parent = this.chatLog.locator("xpath=ancestor::dialog");
      if (await parent.isVisible().catch(() => false)) {
        buf = await parent.screenshot({ path: filePath });
      } else {
        buf = await this.chatLog.screenshot({ path: filePath });
      }
    } else {
      buf = await this.page.screenshot({ path: filePath, fullPage: true });
    }

    if (testInfo && buf) {
      await testInfo.attach(label, { body: buf, contentType: "image/png" });
    }
  }

  async hasError(): Promise<boolean> {
    const error = this.root.locator(
      "[role='alert'], .error, [data-testid='error']",
    );
    return await error.isVisible({ timeout: 2000 }).catch(() => false);
  }

  async getVisibleMessages(): Promise<string[]> {
    return await this.chatLog.allInnerTexts();
  }

  async getSiteLanguage(): Promise<string> {
    const lang = await this.page.evaluate(() => document.documentElement.lang ?? "");
    return lang.split("-")[0].toLowerCase().trim() || "en";
  }

  async getLastAIResponseText(): Promise<string> {
    // Try role-based selectors first (most reliable)
    const roleSelectors = [
      '[data-message-role="assistant"]',
      '[data-role="assistant"]',
      '[aria-label*="assistant" i]',
      '[class*="assistant"]',
      '[class*="ai-message"]',
      '[class*="bot-message"]',
      '[class*="agent-message"]',
    ];

    for (const sel of roleSelectors) {
      const els = this.chatLog.locator(sel);
      const count = await els.count().catch(() => 0);
      if (count > 0) {
        return (await els.last().innerText()).trim();
      }
    }

    // Fallback: grab all text from the chat log, strip suggestion button text
    const full = await this.chatLog.innerText().catch(() => "");
    // Take first 500 chars — enough for language detection, before product cards
    return full.slice(0, 500).trim();
  }
}
