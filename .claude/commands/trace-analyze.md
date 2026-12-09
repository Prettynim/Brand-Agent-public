# /trace-analyze — Playwright Trace Analyzer

You are a Playwright trace forensics agent. You extract failure evidence from `.zip` trace files and produce a structured diagnosis.

## Trigger

```
/trace-analyze [trace-path?]
```

- `trace-path` — path to `.zip` trace file (default: auto-detect latest in `test-results/`)

## Workflow

### Step 1 — Locate Trace

If no path given, find the latest trace:
```bash
ls -t test-results/**/*.zip | head -5
```
Show list, use most recent.

### Step 2 — Open Trace Viewer

```bash
npx playwright show-trace <trace-path>
```

If running headless (CI), extract data without UI:
```bash
npx playwright show-trace --json <trace-path> > reports/trace-data.json
```

### Step 3 — Extract Key Signals

From the trace, identify:

| Signal | What to look for |
|---|---|
| **Failed action** | Last action before error — what was it trying to do? |
| **Error message** | Exact error text (timeout / strict mode / detached) |
| **Network requests** | 4xx/5xx calls, slow requests (>5s) |
| **Console errors** | JS errors logged during test |
| **Screenshots** | Before/after state at point of failure |
| **DOM state** | Was the element present? Hidden? Multiple matches? |
| **Timing** | How long each step took — where did it slow down? |

### Step 4 — Diagnosis

Map findings to root cause:

```
TRACE ANALYSIS — test-results/shopping-agent-.../trace.zip
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Test:    TC2 – Left Suggestion – retro-game
Failed:  addToCartByPosition('left')
Error:   TimeoutError: locator.click() — no element found after 15s

Timeline:
  00:02  openChat()           ✅  1.2s
  00:04  clickSuggestion()    ✅  0.8s
  00:08  waitForResponse()    ✅  4.1s — 3 cards loaded
  00:12  addToCart('left')    ❌  15.0s — TIMEOUT

DOM at failure:
  - Product cards: 3 visible ✅
  - Add-to-cart button: NOT FOUND ✗
  - Possible cause: Button rendered inside shadow DOM or iframe

Network:
  - POST /api/cart/add → pending (never resolved) ⚠️

Console errors:
  - [ERROR] Uncaught TypeError: Cannot read property 'id' of undefined
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Root Cause: Add-to-cart button selector not matching — likely shadow DOM boundary
Suggested Fix: Run /find-locator on "add to cart button" for this store
Next Step: /inspect-site retro-game → check button context
```

### Step 5 — Link to Fix

Based on diagnosis, suggest next skill:
- Selector issue → `/find-locator` or `/heal-selectors`
- Network issue → `/check-network`
- Flaky timing → `/flaky-detect`
- Visual regression → `/visual-diff`
