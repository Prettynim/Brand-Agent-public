# Inspect Site

Navigate to a Shopify store and capture a full accessibility/element snapshot to discover chat widget structure, entrypoints, and product card selectors.

## Usage
```
/inspect-site [url-or-store-name]
```

## Examples
- `/inspect-site` — inspect the first site in test-data/sites.json
- `/inspect-site "brand0126"` — inspect by store name
- `/inspect-site https://mystore.myshopify.com/` — inspect a specific URL

## Instructions

When the user runs this skill, do the following:

### 1. Resolve the target URL

- If store name given: look up URL in `test-data/sites.json`
- If URL given: use it directly (append `?setflight=test_traffic%2Caichat` if not present)
- If nothing given: use the first entry in `test-data/sites.json`

### 2. Run a Playwright inspection script

Generate and run a temporary Playwright script that:
1. Navigates to the URL
2. Waits for the page to fully load (network idle)
3. Attempts to open the chat widget using `ChatAgent.openChat()`
4. Captures and prints:
   - Page title and `<html lang>` attribute
   - All `button` elements with their accessible names
   - All `[role="log"]` elements (chat log detection)
   - All `[role="group"]` elements with their names
   - All `iframe` elements with their `title`, `id`, `name`, `src`
   - Any `[data-testid]` attributes
   - Any elements matching `/shopping.?agent|ads.?agent|chat.?widget/i`

```bash
npx playwright test tools/inspect-runner.spec.ts --project=Chrome --headed
```

### 3. Report findings

Organize the output into sections:

#### Chat Widget Detection
- Which entrypoint selector matched (or none found)
- Whether the chat log opened and its ARIA role/name
- iframe context: is the chat widget in an iframe?

#### Entrypoint Candidates
List all candidate buttons with their locator, role, and accessible name:
```
✔ [PRIMARY]   group "Shopping Agent" > button "Ask me anything..."
✖ [CONFLICT]  generic "Shopify online store chat" > button "Support"
```

#### Product Cards
After triggering the first suggestion:
- How many product cards are visible
- The locator pattern for cards (e.g., `article`, `.product-card`, `[data-product-id]`)
- Where the "Add to Cart" button is inside each card

#### Suggestions
- Role and locator for suggestion buttons
- Count visible
- Whether sub-suggestions appear after first click

### 4. Identify issues

Flag any of these:
- No AI agent entrypoint found → list all buttons found for manual identification
- Chat log not found after click → check for iframe, timing issue, or wrong button clicked
- Shopify Inbox conflict → note `[aria-label*="chat"]` ambiguity
- Less than 3 suggestions → AI may not be configured for this store
- Cookie/JS errors → note domain/browser compatibility issue

### 5. Suggest selector updates

If inspection reveals that current selectors in `ChatAgent.ts` won't match:
- Show the specific lines to update in `findEntrypointWithFallback()` or `detectChatContext()`
- Use `/find-locator` for the specific element if needed
- Use `/fix-bug` to apply the update

$ARGUMENTS
