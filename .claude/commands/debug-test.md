# Debug Test

Diagnose and help fix a failing Brand Agent test.

## Usage
```
/debug-test [store-name] [tc-number]
```

## Examples
- `/debug-test` — debug the most recent failure (reads `reports/report.json`)
- `/debug-test "Retro Game" TC2` — debug a specific store/TC
- `/debug-test "q7demo-zz"` — debug all failures for a store

## Instructions

When the user runs this skill, do the following:

### 1. Gather failure context

- Read `reports/report.json` to find failed tests
- Filter by store/TC if args provided
- Check `screenshots/` for failure screenshots
- Check `test-results/` for Playwright traces

### 2. Analyze the failure

For each failed test, extract:
- Error message and stack trace from the JSON report
- Which assertion failed (selector not found, timeout, count mismatch, etc.)
- The TC number and what it tests

### 3. Categorize the issue

| Symptom | Likely Cause |
|---------|-------------|
| `TimeoutError` on entrypoint/chat | Widget not loading, flight param wrong, popup blocking |
| `expect(count).toBeGreaterThanOrEqual(3)` | AI returned fewer than 3 suggestions |
| `verifyCartCount` mismatch | Cart drawer not closed (Escape key), add-to-cart failed silently |
| `clickSuggestionByPosition` timeout | Suggestions didn't render in time |
| 4xx/5xx in logs | Backend API down or rate-limited |
| `detectChatContext` — `role=log` not found | Chat in non-standard iframe not covered by selectors |
| `[Screenshot Fallback]` — "Chat entry point not found" | Widget not deployed or flight param not activating it (site issue) |
| `[Screenshot Fallback]` — `expect(chatLog).toBeVisible` | Entry clicked but log not visible — iframe selector mismatch (code issue) |
| `[Screenshot Fallback]` — 120s timeout | Store very slow or `waitFor` loop hanging |

### 4. Suggest fixes

- **Selector issues**: update `detectChatContext()` in `src/pages/ChatAgent.ts` — check iframe title/src patterns
- **Timeout issues**: increase timeout or add explicit `waitFor({ state:'visible' })`
- **Cart count issues**: confirm Escape key is pressed after add-to-cart to close drawer
- **Iframe detection**: run headed against the failing site, inspect iframe `title` and `src` attributes
- **Site issues (no widget)**: escalate to deployment team — flight param not activating

### 5. Re-test

```bash
# Re-run a single store headed (shopping flow)
npx playwright test --grep "<store-name>" --headed --project=Chrome tests/shopping-agent.spec.ts

# Re-run screenshot fallback for one site
npx playwright test --grep "<site>" --headed --project=Chrome tests/screenshot-fallback.spec.ts

# Open Playwright trace
npx playwright show-trace test-results/<path>/trace.zip
```

## File locations

| File | Purpose |
|------|---------|
| `reports/report.json` | JSON test report |
| `reports/html/index.html` | HTML report — `npm run report` |
| `screenshots/` | Failure screenshots |
| `test-results/` | Playwright traces (first retry) |
| `tests/shopping-agent.spec.ts` | TC1–TC6 full flow |
| `tests/sanity.spec.ts` | S1–S6 smoke tests |
| `tests/screenshot-fallback.spec.ts` | API-first + Playwright fallback |
| `src/pages/ChatAgent.ts` | `openChat`, `detectChatContext`, `findEntrypointWithFallback` |
| `src/pages/ProductPage.ts` | `addToCartByPosition`, `verifyCartCount` |

$ARGUMENTS
