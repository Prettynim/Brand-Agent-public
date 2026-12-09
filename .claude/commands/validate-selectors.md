# Validate Selectors

Check that all Playwright locators in ChatAgent.ts and ProductPage.ts still work against the live site(s).

## Usage
```
/validate-selectors [store-name]
```

## Examples
- `/validate-selectors` — validate against all sites in test-data/sites.json
- `/validate-selectors "brand0126"` — validate one store only

## Instructions

When the user runs this skill, do the following:

### 1. Read current selectors

Read these files and extract all locator patterns:
- `src/pages/ChatAgent.ts` — `findEntrypointWithFallback()`, `detectChatContext()`, `clickSuggestionByPosition()`
- `src/pages/ProductPage.ts` — `addToCartByPosition()`, `getCurrentCartCount()`, `verifyCardIntegrity()`

Group them into categories:
- **Entrypoint selectors** (primary + fallback)
- **Chat context selectors** (chat log role/name + iframe selectors)
- **Suggestion selectors**
- **Product card selectors**
- **Cart count selectors**

### 2. Run a validation pass per site

For each site in `test-data/sites.json` (or the specified store):

1. Navigate to the store URL with `?setflight=test_traffic%2Caichat`
2. For each selector group, check `locator.isVisible({ timeout: 5000 })` or `locator.count()`
3. Record pass ✔ / fail ✖ / warn ⚠ for each

### 3. Report results in a table

```
Store: brand0126
───────────────────────────────────────────────────────────────────
ENTRYPOINT SELECTORS
  ✔ group[name=/shopping.?agent/i] > button        visible (1)
  ✖ #ads-agent-host button                         not found
  ✖ [id*='ads-agent'] button                       not found
  ✔ button[name=/ask me anything/i]                visible (1)
  ✖ [data-testid="entrypoint-text"]                not found

CHAT CONTEXT (after click)
  ✔ [role="log"][name=/chat/i]                     visible (1) — on main page
  ✖ iframe[title*="chat"] > [role="log"]           not found

SUGGESTION BUTTONS
  ✔ [role="group"] button                          visible (3)

PRODUCT CARDS (after suggestion click)
  ⚠ [role="article"]                              not checked — requires AI response

CART COUNT
  ✔ a[href="/cart"] [aria-label*="cart" i]        visible, text: "0"
───────────────────────────────────────────────────────────────────
Result: 4 pass, 3 fail (expected — fallback selectors), 1 warn
```

### 4. Classify failures

| Failure type | Severity | Action |
|---|---|---|
| Primary selector missing | High | Run `/fix-bug` to update selector |
| Fallback selector missing | Low | OK — fallbacks are optional |
| Chat log not found after click | Critical | Run `/inspect-site` to find correct context |
| Cart count not found | High | Run `/find-locator "cart count"` |
| Suggestion count < 3 | Medium | AI widget may not be active on this store |

### 5. Auto-fix option

If a primary selector is broken but a fallback works, offer to promote the working fallback to primary position in `findEntrypointWithFallback()`.

Suggest: `/fix-bug "primary entrypoint selector broken for <store>"` to apply the fix.

$ARGUMENTS
