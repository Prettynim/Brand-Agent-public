# New Test Case

Scaffold a new test case (TC) into the Brand Agent shopping flow.

## Usage
```
/new-tc <tc-number> <description>
```

## Example
```
/new-tc TC5 "Verify product detail page from chat link"
```

## Instructions

When the user runs this skill, do the following:

1. Parse the arguments:
   - `tc-number`: e.g., "TC5" — must follow the TC1/TC2/TC3/TC4 naming pattern
   - `description`: short human-readable test description

2. Read `tests/ai-agent-shopping.spec.ts` to understand the current test structure and the last TC number.

3. Scaffold the new test inside `test.describe.serial()`, after the last existing TC:

   ```typescript
   // eslint-disable-next-line no-empty-pattern
   test("<tc-number>: <description>", async ({}, testInfo) => {
     await safe(page, site.name, "<tc-number>", testInfo, async () => {
       // TODO: implement <description>
       // Available objects: chatAgent, productPage, page
       //
       // Common patterns:
       //   await chatAgent.startNewChat();
       //   await chatAgent.clickSuggestionByPosition('left' | 'middle' | 'right');
       //   await chatAgent.waitForResponseOrError();
       //   await productPage.addToCartByPosition('left' | 'middle' | 'right');
       //   await page.keyboard.press('Escape');
       //   await productPage.verifyCartCount(N);
     });
   });
   ```

4. Insert the new TC into the `test.describe.serial()` block inside the `for (const rawSite of sites)` loop.

5. Remind the user:
   - TC order is serial — the new TC can rely on state from prior TCs
   - Run `/run-tests "" <tc-number>` to test just the new TC
   - Fill in the TODO with actual test logic

## ChatAgent API Reference
- `openChat(url)` — navigate to URL and open chat
- `getSuggestionCount()` — count visible suggestions (expect ≥ 3)
- `clickSuggestionByPosition('left'|'middle'|'right')` — click a suggestion
- `clickDynamicSubSuggestion(index)` — click sub-suggestion by index
- `waitForResponseOrError()` — wait for AI response
- `startNewChat()` — reset chat state

## ProductPage API Reference
- `addToCartByPosition('left'|'middle'|'right')` — add product to cart
- `verifyCartCount(n)` — assert exact cart count
- `getCurrentCartCount()` — read current cart count
- `scrollProductCarousel()` — scroll product carousel right
- `setContext(root)` — set frame context

$ARGUMENTS
