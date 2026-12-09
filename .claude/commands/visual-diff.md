# Visual Diff

Compare before/after screenshots to detect unexpected visual changes in the chat widget or product cards.

## Usage
```
/visual-diff [store-name] [--baseline | --compare | --update]
```

## Examples
- `/visual-diff` — compare current screenshots against baselines for all stores
- `/visual-diff "brand0126"` — compare one store
- `/visual-diff --update` — overwrite baselines with current screenshots
- `/visual-diff --baseline` — capture new baselines (run before a change)

## Instructions

When the user runs this skill, do the following:

### 1. Understand the screenshot directory structure

Screenshots are stored in:
```
screenshots/
  <store-name>/
    after.png          ← most recent capture (from screenshot tool or test run)
    baseline.png       ← approved reference (created with --baseline)
```

### 2. Capture current screenshots (if needed)

If no current `after.png` exists, run the screenshot tool:
```bash
npm run hub   # then 🧰 Testing Tools → 📸 Screenshot (localhost:3336)
```
Or trigger via: `/use-tool screenshot`

### 3. --baseline mode

Copy all current `after.png` files to `baseline.png`:
```bash
# For each store in screenshots/:
cp screenshots/<store>/after.png screenshots/<store>/baseline.png
```
Confirm: "Baseline updated for N stores."

### 4. --compare mode (default)

For each store that has both `after.png` and `baseline.png`:

Run Playwright's visual comparison:
```typescript
await expect(page).toHaveScreenshot('baseline.png', {
  maxDiffPixelRatio: 0.05,  // 5% tolerance
  threshold: 0.2,
});
```

Or use the `pixelmatch` approach via a comparison script.

Report results:
```
Store: brand0126
  ✔ Chat widget position — no change
  ✔ Suggestion buttons — no change
  ⚠ Product card layout — 3.2% diff (within 5% threshold)
  ✖ AI icon — 12% diff — EXCEEDS threshold

Store: natural-tallow
  ✔ All elements — no significant change
```

### 5. Highlight what changed

For any store with diff > threshold:
- Note which visual region changed (header, chat widget, product cards)
- Suggest running `/inspect-site <store>` if the widget appears broken
- Suggest running `/run-tests <store> S1 --headed` to watch the failure live

### 6. --update mode

If the visual change is intentional (store updated its design):
```bash
cp screenshots/<store>/after.png screenshots/<store>/baseline.png
```
Confirm: "Baseline updated — new appearance is now the reference."

## Screenshot Locations
- Current: `screenshots/<store>/after.png`
- Baseline: `screenshots/<store>/baseline.png`
- Test-attached: inside Playwright HTML report (`reports/html/`)

## Tolerance Guidelines
| Element | Acceptable diff |
|---------|----------------|
| Chat widget layout | < 2% |
| Product card images | < 8% (images load differently) |
| Text content | < 1% |
| Button positions | < 2% |

$ARGUMENTS
