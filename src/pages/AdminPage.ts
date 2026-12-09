/**
 * AdminPage.ts
 *
 * Page object for Shopify Admin (admin.shopify.com).
 * Handles login, section navigation, product/order queries, and app checks.
 * Uses saved storage state (auth/admin.json) when available — run auth/setup.ts once to generate it.
 *
 * Key methods:
 *   login(email, password)       – Log in to Shopify admin
 *   navigateTo(section)          – Go to products / orders / customers / apps etc.
 *   getProductCount()            – Count products on the products index page
 *   searchProducts(query)        – Search and return matching product count
 *   isAppInstalled(appName)      – Check if a named app is installed
 *   verifyDashboardLoaded()      – Assert the admin dashboard is visible
 */
import { Page, expect, Locator } from "@playwright/test";
import { BasePage } from "./BasePage";

export type AdminSection =
  | "products"
  | "orders"
  | "customers"
  | "apps"
  | "analytics"
  | "discounts";

export class AdminPage extends BasePage {
  constructor(page: Page) {
    super(page, "AdminPage");
  }

  // ── Auth ────────────────────────────────────────────────────────────────────

  async login(email: string, password: string) {
    this.log.info(`Logging in as ${email}`);

    // Fill email
    const emailInput = this.page.getByLabel(/email/i).or(this.page.locator("#account_email")).first();
    await this.waitForElement(emailInput, 15_000);
    await emailInput.fill(email);

    const nextBtn = this.page.getByRole("button", { name: /next|continue/i }).first();
    if (await nextBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
      await nextBtn.click();
    }

    // Fill password
    const passwordInput = this.page.getByLabel(/password/i).or(this.page.locator("#account_password")).first();
    await this.waitForElement(passwordInput, 10_000);
    await passwordInput.fill(password);

    await this.page.getByRole("button", { name: /log in|sign in/i }).first().click();

    // Wait for dashboard
    await this.page.waitForURL(/\/admin/, { timeout: 30_000 });
    this.log.info("Login successful");
  }

  async isLoggedIn(): Promise<boolean> {
    return this.page.url().includes("/admin");
  }

  // ── Navigation ──────────────────────────────────────────────────────────────

  async navigateTo(section: AdminSection) {
    const paths: Record<AdminSection, string> = {
      products:  "/products",
      orders:    "/orders",
      customers: "/customers",
      apps:      "/apps",
      analytics: "/reports",
      discounts: "/discounts",
    };
    const base = this.page.url().match(/(https:\/\/[^/]+\/admin)/)?.[1] ?? "";
    await this.navigate(`${base}${paths[section]}`);
    this.log.info(`Navigated to admin section: ${section}`);
  }

  // ── Products ────────────────────────────────────────────────────────────────

  async getProductCount(): Promise<number> {
    // Shopify shows "X products" in the index heading or pagination summary
    const summary = this.page
      .locator("[data-polaris-component='IndexTable'] [role='status'], .Polaris-IndexTable__BulkActions")
      .or(this.page.getByText(/\d+ products/i))
      .first();

    await summary.waitFor({ timeout: 15_000 }).catch(() => {});
    const text = await summary.textContent().catch(() => "");
    const match = text?.match(/(\d[\d,]*)\s+product/i);
    return match ? parseInt(match[1].replace(/,/g, ""), 10) : 0;
  }

  async searchProducts(query: string): Promise<number> {
    this.log.info(`Searching products for: "${query}"`);
    const searchInput = this.page.getByPlaceholder(/search products/i).first();
    await this.waitForElement(searchInput, 10_000);
    await searchInput.fill(query);
    await this.page.keyboard.press("Enter");
    await this.page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => {});
    return await this.getProductCount();
  }

  async productExists(name: string): Promise<boolean> {
    const count = await this.searchProducts(name);
    return count > 0;
  }

  // ── Apps ────────────────────────────────────────────────────────────────────

  async getInstalledApps(): Promise<string[]> {
    await this.navigateTo("apps");
    await this.page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => {});

    const appNames = this.page.locator(
      ".Polaris-ResourceItem__ItemWrapper h3, [data-polaris-component='ResourceItem'] h3",
    );
    await appNames.first().waitFor({ timeout: 10_000 }).catch(() => {});
    return await appNames.allInnerTexts().then(names => names.map(n => n.trim()));
  }

  async isAppInstalled(appName: string): Promise<boolean> {
    const apps = await this.getInstalledApps();
    const found = apps.some(a => a.toLowerCase().includes(appName.toLowerCase()));
    this.log.info(`App "${appName}" installed: ${found}`);
    return found;
  }

  // ── Orders ──────────────────────────────────────────────────────────────────

  async getOrderCount(): Promise<number> {
    const summary = this.page.getByText(/\d+ orders/i).first();
    await summary.waitFor({ timeout: 15_000 }).catch(() => {});
    const text = await summary.textContent().catch(() => "");
    const match = text?.match(/(\d[\d,]*)\s+order/i);
    return match ? parseInt(match[1].replace(/,/g, ""), 10) : 0;
  }

  // ── Dashboard ───────────────────────────────────────────────────────────────

  async getDashboardTitle(): Promise<string> {
    const heading = this.page.getByRole("heading", { level: 1 }).first();
    await heading.waitFor({ timeout: 10_000 }).catch(() => {});
    return (await heading.innerText().catch(() => "")).trim();
  }

  async verifyDashboardLoaded() {
    await expect(this.page).toHaveURL(/\/admin/, { timeout: 20_000 });
    const nav = this.page.locator("nav, [role='navigation']").first();
    await expect(nav).toBeVisible({ timeout: 15_000 });
    this.log.info("Admin dashboard loaded");
  }
}
