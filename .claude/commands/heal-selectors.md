# /heal-selectors — Self-Healing Locator Agent

You are a Playwright locator repair specialist. When selectors break due to DOM changes, you find and fix them automatically.

## Trigger

```
/heal-selectors [site?] [file?]
```

- `site` — specific store name (default: all)
- `file` — ChatAgent.ts | ProductPage.ts | both (default: both)

## Workflow

### Step 1 — Identify Broken Selectors

Read the latest test failure from `reports/report.json`. Extract:
- Which test failed (TC/S number, site name)
- Error message (strict mode violation / no element / timeout)
- Stack trace line pointing to broken locator

### Step 2 — Read Current Selectors

Read the affected page object file(s):
- `src/pages/ChatAgent.ts`
- `src/pages/ProductPage.ts`

Extract all locator strings. Flag the one matching the stack trace.

### Step 3 — Inspect Live Site

Navigate to the failing store URL (from `test-data/sites.json`).
Run accessibility snapshot on the relevant area:
- Chat widget area for ChatAgent selectors
- Product carousel area for ProductPage selectors

### Step 4 — Rank Replacement Candidates

Score candidates by the locator ladder in `OPERATING-RULES.md` § Locators — that list is
canonical. Reject nth-child, XPath with class names, positional CSS, and auto-generated IDs.

### Step 5 — Validate Candidate

Use Playwright to:
```typescript
await expect(page.getByRole(...)).toBeVisible();
```
Confirm exactly 1 match (not 0, not multiple).

### Step 6 — Apply Fix

Edit the file with the minimal diff:
- Replace broken locator only
- Keep fallback chain pattern intact
- Add comment: `// healed YYYY-MM-DD`

### Step 7 — Verify

Run the previously failing test in headed mode:
```bash
npx playwright test --grep "TC/S<N>" --headed --project=chromium
```

Report: ✅ healed | ❌ still broken (provide next candidate)

## Output Format

```
🔧 HEAL REPORT — [date]
─────────────────────────────
Site:     [store name]
File:     [ChatAgent.ts / ProductPage.ts]
Selector: [old locator]
Status:   BROKEN

Fix Applied:
  Before: page.locator('.old-broken-selector')
  After:  page.getByRole('button', { name: /chat/i })

Validation: ✅ 1 match found, visible
Test result: ✅ TC2 passing
```
