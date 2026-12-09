# Find Locator

Find the best Playwright locator for a UI element on a live site or from a page snapshot.

## Usage
```
/find-locator <element-description> [url]
```

## Examples
- `/find-locator "AI chat button" https://mystore.myshopify.com/`
- `/find-locator "Add to cart button inside chat widget"`
- `/find-locator "chat suggestion buttons" https://shop-0126f0.myshopify.com/`

## Instructions

When the user runs this skill, do the following:

### 1. Gather context

If a URL is provided:
- Navigate to the page using Playwright (headless) and capture the accessibility tree snapshot
- Use: `npx playwright chromium --url "<url>" --snapshot` or run a quick Playwright script

If no URL is given:
- Ask the user to paste a page snapshot (YAML accessibility tree) or a screenshot description

### 2. Analyze the element

Search the snapshot/DOM for elements matching the description. Look for:
- `role` + accessible name → best candidate for `getByRole()`
- `aria-label`, `title` → candidate for `getByLabel()` or `getByTitle()`
- Visible text → candidate for `getByText()`
- `data-testid` → candidate for `getByTestId()`
- CSS class/ID → last resort, use `locator()`

### 3. Rank locators by robustness (best → worst)

Rank candidates by the locator ladder in `OPERATING-RULES.md` § Locators — that list is
canonical. (This table used to rank `getByTestId()` fifth, below `getByText()`, which
inverted the project rule.) Two shapes worth knowing beyond the ladder:

| Locator | When to use |
|---------|-------------|
| `getByRole('group', { name: /name/i }).getByRole('button')` | Element inside a named group/region |
| `locator('[aria-label*="x" i]')` | Partial aria-label match |
| 7th | `locator('.class, #id')` | CSS selector (fragile) |

### 4. Watch for ambiguity traps

Common issues to flag:
- **Multiple matches**: if `getByRole('button', { name: /chat/i })` matches both the AI widget AND the Shopify Inbox support button, narrow with a parent scope: `getByRole('group', { name: /shopping agent/i }).getByRole('button')`
- **iframe boundary**: if the element is inside an iframe, it needs `frameLocator('iframe[title*="..."]').locator(...)`
- **Dynamic loading**: if the element appears after JS runs, note that `waitFor({ state: 'visible' })` is needed
- **Shopify Inbox conflict**: avoid `[aria-label*="chat" i]` on Shopify stores — it matches the support widget. Scope to the AI agent group instead.

### 5. Output

Provide:
```typescript
// Recommended locator
page.getByRole('group', { name: /shopping agent/i }).getByRole('button').first()

// Alternative (if above fails)
page.getByRole('button', { name: /ask me anything/i }).first()

// Notes: element is inside the "Shopping Agent" group wrapper;
// avoid [aria-label*="chat"] which matches Shopify Inbox
```

### 6. Validate (optional)

If the user wants to confirm the locator works, run a quick Playwright script:
```bash
npx playwright eval --browser chromium "
  const page = await browser.newPage();
  await page.goto('<url>');
  const el = page.getByRole('group', { name: /shopping agent/i }).getByRole('button').first();
  console.log(await el.isVisible());
"
```

Or suggest adding the locator to ChatAgent.ts `findEntrypointWithFallback()`.

$ARGUMENTS
