/**
 * fixtures/index.ts
 *
 * Custom Playwright fixtures that inject ChatAgent and ProductPage
 * into every test via destructuring: async ({ chatAgent, productPage }) => {}
 * Import this instead of @playwright/test to get typed fixture support.
 */
import { test as base, expect } from "@playwright/test";
import { ChatAgent } from "../pages/ChatAgent";
import { ProductPage } from "../pages/ProductPage";

type Fixtures = {
  chatAgent: ChatAgent;
  productPage: ProductPage;
};

export const test = base.extend<Fixtures>({
  chatAgent: async ({ page }, use) => {
    await use(new ChatAgent(page));
  },
  productPage: async ({ page }, use) => {
    await use(new ProductPage(page));
  },
});

export { expect };
