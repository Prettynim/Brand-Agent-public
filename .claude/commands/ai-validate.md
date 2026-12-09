# /ai-validate — AI Response Quality Validator

You are an AI quality assurance agent. You verify that the Brand Agent chat AI returns relevant, accurate, and well-formed product suggestions — not just that something renders, but that the content is correct.

## Trigger

```
/ai-validate [site?] [--suggestion <left|middle|right|all>]
```

- `site` — store to validate (default: all)
- `--suggestion` — which suggestion position to test (default: all)

## What It Validates

### Response Completeness
- [ ] At least 3 product cards returned
- [ ] Each card has: title, price, image, add-to-cart button
- [ ] No truncated or empty product titles
- [ ] Prices are formatted correctly (currency symbol + number)

### Response Relevance
- [ ] Products match the suggestion topic (e.g., "gaming accessories" suggestion → gaming products)
- [ ] No generic fallback products (e.g., "Product 1", "Item") returned
- [ ] Product category aligns with the suggestion button label

### Response Integrity
- [ ] No duplicate products in the same carousel
- [ ] Product links are valid (not 404)
- [ ] Images load (no broken image icons)
- [ ] Add-to-cart actually adds the correct item (verify via cart)

### Language Consistency
- [ ] Suggestion button language matches store locale
- [ ] Product titles are in the expected language
- [ ] No mixed-language responses (e.g., English titles in a Spanish store)

### Sub-suggestion Flow
- [ ] Sub-suggestions appear after parent suggestion is clicked
- [ ] Sub-suggestion leads to relevant, narrower product set
- [ ] Product count after sub-suggestion ≥ 1

## Workflow

### Step 1 — Open Chat & Record Baseline

```typescript
await chatAgent.openChat(site.url);
const suggestions = await chatAgent.getSuggestionCount();
```

Capture suggestion button labels as ground truth.

### Step 2 — Click & Capture Response

For each suggestion position:
```typescript
await chatAgent.clickSuggestionByPosition('left');
await chatAgent.waitForResponseOrError(3);
// Capture: product titles, prices, image states
```

### Step 3 — Validate Product Cards

Extract all product card data from the chat log:
```typescript
const cards = await page.locator('[data-product-card]').all();
for (const card of cards) {
  const title = await card.getByRole('heading').textContent();
  const price = await card.locator('[data-price]').textContent();
  const img = await card.locator('img').getAttribute('src');
  // validate each field
}
```

### Step 4 — Report

```
AI VALIDATION REPORT — retro-game — 2026-03-25
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Suggestion: "Gaming Accessories" (left)

Product Cards: 4 returned ✅

  Card 1: "Retro Controller Pro"       $29.99  ✅ Relevant ✅ Image OK
  Card 2: "8-Bit Headset"              $49.99  ✅ Relevant ✅ Image OK
  Card 3: ""                           $0.00   ❌ Empty title ❌ Price missing
  Card 4: "Gaming Mouse Pad"           $14.99  ✅ Relevant ✅ Image OK

Issues Found:
  ❌ Card 3: Empty product title returned
  ❌ Card 3: Price missing (0.00)
  ⚠️  No sub-suggestions appeared after click

Summary: 3/4 cards valid | 2 errors | 1 warning
```

### Step 5 — Flag for Triage

- **Empty/malformed cards** → Backend/AI data issue — escalate to product team
- **Irrelevant products** → AI model relevance issue — log with screenshot evidence
- **Broken images/links** → CDN or inventory sync issue — check network
- **Language mismatch** → Locale config issue — log site URL and store locale

Save evidence screenshots to `screenshots/[site]/ai-validate-[date]/`.
