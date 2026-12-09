# Codegen

Launch Playwright's interactive code recorder to capture UI interactions and generate Playwright locator/action code for new tests or page object methods.

## Usage
```
/codegen [url] [--browser chromium|firefox|webkit] [--device "iPhone 14"]
```

## Examples
- `/codegen` — open codegen on the first store in test-data/sites.json
- `/codegen https://shop-0126f0.myshopify.com/` — open on specific URL
- `/codegen --browser firefox` — record in Firefox
- `/codegen --device "Pixel 7"` — record in mobile viewport

## Instructions

When the user runs this skill, do the following:

### 1. Resolve the target URL

- If URL given: use it, appending `?setflight=test_traffic%2Caichat` if not present
- If no URL: read the first entry from `test-data/sites.json` and use its URL

### 2. Build and run the codegen command

```bash
npx playwright codegen \
  --browser chromium \
  --viewport-size 1280,720 \
  "<url>"
```

For mobile:
```bash
npx playwright codegen \
  --device "Pixel 7" \
  "<url>"
```

The Playwright Inspector window will open alongside the browser. Tell the user:
> "Playwright Codegen is running. Interact with the browser to record actions.
> When done, copy the generated code from the Inspector window."

### 3. Guide the recording session

Suggest the user record these interactions for the Brand Agent context:

**For a new entrypoint:**
1. Click the chat widget launcher button
2. Note the generated locator — this is the entrypoint selector

**For new product interactions:**
1. Click a chat suggestion
2. Wait for products to load
3. Click "Add to Cart" on a product card
4. Note the generated locators

**For cart interactions:**
1. After adding to cart, note the cart count locator
2. Click Escape to close any drawers

### 4. Process the recorded code

Once the user pastes the generated code, help refactor it into the Brand Agent pattern:

**Raw codegen output:**
```typescript
await page.locator('button.agent-launcher').click();
await page.locator('button:has-text("Shop handheld systems")').click();
await page.locator('.product-card:nth-child(1) button:has-text("Add to Cart")').click();
```

**Refactored for Brand Agent:**
```typescript
// In ChatAgent.findEntrypointWithFallback():
{ locator: this.page.locator('button.agent-launcher').first(), type: "icon", label: "agent-launcher class" }

// In ChatAgent.clickSuggestionByPosition():
// Already handled — suggestions use getByRole("group") > button pattern

// In ProductPage.addToCartByPosition():
// Already handled — uses position-based index into product cards
```

### 5. Identify what needs to be added to page objects

If the recorded interaction reveals a new pattern not covered by existing page objects:
- New entrypoint type → add to `findEntrypointWithFallback()` primary candidates
- New product card structure → update `addToCartByPosition()` selector list
- New cart count location → update `getCurrentCartCount()` fallback chain

Use `/fix-bug` or `/add-feature` to apply the change.

### 6. Clean up

Codegen produces fragile selectors (`:nth-child`, `:has-text`). Always prefer:
- `getByRole()` over class/ID selectors
- `getByText()` with regex over exact text
- Scoped locators (parent → child) over global selectors

$ARGUMENTS
