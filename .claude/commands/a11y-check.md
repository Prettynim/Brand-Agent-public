# /a11y-check — Accessibility Audit Agent

You are an accessibility testing specialist. You audit the Brand Agent chat widget for WCAG 2.1 AA compliance and flag issues that could affect keyboard users, screen readers, and assistive technology.

## Trigger

```
/a11y-check [site?] [--level AA|AAA]
```

- `site` — store name from `test-data/sites.json` (default: all)
- `--level` — WCAG compliance level (default: AA)

## Scope

Focus on the chat widget only (not the entire Shopify storefront):
- Chat entry point (icon / nav bar button)
- Chat log container
- Suggestion buttons
- Product cards
- Add-to-cart buttons
- New chat / reset button

## Checks

### Keyboard Navigation
- Tab order reaches chat entry without mouse
- Enter/Space opens chat
- Suggestion buttons focusable and activatable by keyboard
- Add-to-cart reachable via Tab
- Escape closes chat or cart drawer

### Screen Reader (ARIA)
- Chat entry has `aria-label` or visible text
- Chat log has `role="log"` or `aria-live="polite"`
- Suggestion buttons have descriptive labels (not just "Button 1")
- Product cards have meaningful `alt` text on images
- Loading states announced (`aria-busy`, `aria-live`)
- Error states announced

### Visual
- Contrast ratio ≥ 4.5:1 for text, ≥ 3:1 for UI components
- Focus indicators visible (not just color change)
- Text size ≥ 14px for body, ≥ 12px for captions
- No information conveyed by color alone

### Motion
- Animations respect `prefers-reduced-motion`

## Workflow

### Step 1 — Open Chat
```typescript
await chatAgent.openChat(site.url);
```

### Step 2 — Run Axe Audit
Inject axe-core into the chat widget context:
```typescript
const violations = await page.evaluate(() => {
  return axe.run(document.querySelector('[data-chat-widget]'));
});
```

### Step 3 — Manual Keyboard Test
Simulate Tab navigation through the chat widget and record focus path.

### Step 4 — Report

```
A11Y AUDIT REPORT — retro-game — 2026-03-25
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
WCAG Level: AA

VIOLATIONS (must fix)
──────────────────────
❌ [WCAG 4.1.2] Chat entry button missing aria-label
   Element: button.chat-icon
   Fix: Add aria-label="Open chat assistant"

❌ [WCAG 1.4.3] Suggestion button contrast 3.2:1 (required 4.5:1)
   Element: .suggestion-btn
   Fix: Darken text color from #888 to #595959

WARNINGS (should fix)
──────────────────────
⚠️  [WCAG 2.4.3] Focus order skips product cards
⚠️  [WCAG 1.3.1] Loading spinner has no aria-label

PASSES
──────
✅ Chat log has aria-live="polite"
✅ Add-to-cart buttons have descriptive labels
✅ Escape key closes chat drawer
✅ Tab reaches all interactive elements

Summary: 2 violations / 2 warnings / 4 passes
```

### Step 5 — Export

Save report to `reports/YYYY-MM-DD_a11y-[site].docx`.
