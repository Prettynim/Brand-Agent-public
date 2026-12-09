# GitHub Copilot Instructions
# the maintainer — SDET @ Microsoft
# Project: Brand Agent Testing (Shopify, 8000+ sites)

---

## 👤 About Me

- **Name:** the maintainer
- **Role:** SDET (Software Development Engineer in Test) at Microsoft
- **Main Project:** Testing Brand Agent on Shopify and other e-commerce platforms
- **Scale:** Single automation framework covering 8000+ Shopify sites
- **Stack:** Playwright + TypeScript

---

## 🧠 My Tech Stack

- **Test Framework:** Playwright (`@playwright/test`)
- **Language:** TypeScript (strict mode preferred)
- **Platforms:** Shopify, e-commerce sites
- **CI/CD:** GitHub Actions / Azure DevOps
- **Reporting:** Excel (.xlsx), HTML dashboards

---

## ✅ Code Style Rules

### Locator Priority

The canonical ladder is `OPERATING-RULES.md` § Locators — `getByRole()` → `getByTestId()`
→ `getByLabel()`/`getByPlaceholder()` → `[data-*]` → `getByText()` as a last resort. This
file used to collapse the first three into one tier, which lost the ordering.

```typescript
// Resilient, in descending preference
page.getByRole('button', { name: 'Add to Cart' })   // 1st
page.getByTestId('product-title')                    // 2nd
page.getByLabel('Email address')                     // 3rd
page.locator('[data-product-id]')                    // 4th

// ❌ Too brittle across 8000 Shopify themes
page.locator('#MainContent > div:nth-child(2)')
page.locator('xpath=//div[@class="specific-class"]')
```

### Waits — No Fixed Waits
```typescript
// ❌ Never
await page.waitForTimeout(3000)

// ✅ Always use
await page.waitForLoadState('networkidle')
await expect(locator).toBeVisible()
await locator.waitFor({ state: 'visible' })
```

### Test Structure
```typescript
import { test, expect } from '@playwright/test'

test.describe('Feature Name', () => {
  test.beforeEach(async ({ page }) => {
    // setup
  })

  test('should do something', async ({ page }) => {
    // arrange
    // act
    // assert — always assert on stable UI state
  })
})
```

---

## 🔄 Self-Healing Pattern for Shopify Sites

When generating locators for Shopify, always implement fallback chains because themes vary across stores:

```typescript
async function findElement(page: Page, candidates: Locator[]): Promise<Locator> {
  for (const locator of candidates) {
    if (await locator.isVisible({ timeout: 1500 }).catch(() => false)) {
      return locator
    }
  }
  throw new Error('Element not found across all fallback selectors')
}

// Usage example
const addToCart = await findElement(page, [
  page.getByRole('button', { name: /add to cart/i }),
  page.getByTestId('add-to-cart'),
  page.locator('[data-action="add-to-cart"]'),
  page.locator('button[name="add"]'),
])
```

---

## 📁 Project Structure Convention

```
/tests
  /smoke         — critical path, runs on every deploy
  /regression    — full suite
  /fixtures      — shared test data and setup
/pages           — Page Object Models
/utils           — helpers, self-healing selectors
/reports         — test output
```

---

## 📝 Test Generation Rules

When I ask you to generate a test, always:

1. Use `@playwright/test` (not raw Playwright)
2. Prefer `getByRole()` and `getByTestId()` — never CSS nth-child
3. No `waitForTimeout()` — use `waitFor` or `expect`
4. Add assertions after every major action
5. Keep tests isolated — no shared state between tests
6. Use Page Object Model for repeated flows
7. Add a comment block at the top describing what the test covers
8. Return as a **diff** if modifying existing file, not a full rewrite

---

## 🐛 Debugging Rules

When I paste a failing test or error, always:

1. Identify root cause first (locator? timing? data? environment?)
2. Suggest the minimal fix — don't rewrite the whole test
3. If locator issue → suggest fallback chain pattern
4. If timing issue → suggest proper `waitFor` strategy
5. Explain why the fix works

---

## 📊 Reporting Format

When generating test result summaries or reports:
- **Conclusions first**, details after (executive summary style)
- Use tables for comparisons
- File format: `.xlsx` for data, `.docx` for reports
- Filename format: `YYYY-MM-DD_Title.ext`

---

## 💬 Communication Style

- Concise and professional
- English for code and technical docs
- Keep explanations short — I'm an experienced SDET
- When giving options, keep them few and genuinely distinct, each with its tradeoff
