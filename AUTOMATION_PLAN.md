# Brand Agent — Automation Plan

**Project:** AI Shopping Agent E2E Automation
**Stack:** Playwright · TypeScript · Node.js
**Last Updated:** 2026-12-02

---

## Overview

End-to-end automation framework for validating an AI-powered shopping chat agent embedded in Shopify stores. Covers functional flows (TC1–TC6), sanity checks (S1–S6), visual verification and screenshot capture. The storefront tools run inside the Merchant Issue Detection hub (`npm run hub`, localhost:3336) under **🧰 Testing Tools**; the SemantIQ merchant-operations side of the repo is described in `README.md` and `OPERATING-RULES.md`.

---

## Architecture

```
Brand Agent/
├── src/
│   ├── pages/
│   │   ├── BasePage.ts       # Shared navigation, click, wait utilities
│   │   ├── ChatAgent.ts      # Chat widget detection, suggestions, responses
│   │   └── ProductPage.ts    # Product cards, add-to-cart, cart verification
│   ├── helpers/
│   │   ├── Logger.ts         # Namespaced console logger
│   │   └── DebugHelper.ts    # Screenshot + debug report on failure
│   └── fixtures/
│       └── index.ts          # Custom Playwright fixtures
├── tests/
│   ├── shopping-agent.spec.ts  # Full flow: TC1–TC6 per site
│   └── sanity.spec.ts          # Smoke tests: S1–S6 per site
├── tools/
│   ├── hub-server.ts           # Merchant Issue Detection hub (localhost:3336)
│   ├── modules/                # One module per tab: screenshot.ts · test-runner.ts · accessibility.ts · mcp-validation.ts …
│   ├── tsconfig.json           # CommonJS override for ts-node
│   └── public/
│       └── hub.html            # Single-page UI (6 SemantIQ tabs + 🧰 Testing Tools)
├── test-data/
│   └── sites.json              # Target Shopify store URLs
├── playwright.config.ts
└── package.json
```

---

## Test Suites

### Full Flow — `shopping-agent.spec.ts`

Runs serially per site (TCs share one page instance):

| TC  | Name                              | Description                                               |
|-----|-----------------------------------|-----------------------------------------------------------|
| TC1 | Open Site and Find Chat           | Navigate, detect chat entry point, open chat              |
| TC2 | Left Suggestion — Add to Cart     | Click left suggestion → wait for products → add to cart   |
| TC3 | Middle Suggestion + Sub-suggestion | New chat → middle → sub-suggestion → add to cart          |
| TC4 | Right Suggestion + Carousel       | New chat → right → scroll carousel → add to cart          |
| TC5 | Suggestion text, product detail, images | Validate suggestion text, product detail and images  |
| TC6 | Mobile widget presence            | Judged on the Screenshot API's answer                     |

### Sanity — `sanity.spec.ts`

Lightweight independent checks per site:

| S#  | Name                              | Description                                               |
|-----|-----------------------------------|-----------------------------------------------------------|
| S1  | Site opens, no JS errors          | Navigate, open chat, assert no store-origin JS errors     |
| S2  | 3+ suggestions appear             | Assert at least 3 initial suggestion buttons              |
| S3  | Click each suggestion + add cart  | Left / middle / right → add to cart → response time SLA   |
| S4  | Card integrity + image-text match | Verify card image, name, price, button — image alt match  |
| S5  | Cart count accumulates            | Assert cart count grows with each add-to-cart             |
| S6  | Response language matches store   | Detect store language, assert AI replies in same language |

---

## Screenshot Tool (hub → 🧰 Testing Tools → 📸 Screenshot)

Captures chat widget screenshots across many stores without running the full test suite: Screenshot API first, a Playwright shopper as fallback, a reason from each path. The standalone server on :3333 was retired on 2026-12-02 (`archive/`).

### How to Run

```bash
npm run hub                                   # then 🧰 Testing Tools → 📸 Screenshot (localhost:3336)
npm run screenshot:csv -- --file=batch.csv    # CLI bulk capture
```

### Features

| Feature           | Description                                              |
|-------------------|----------------------------------------------------------|
| File Upload       | Drag & drop or browse `.json` / `.csv` / `.txt`         |
| Manual URL Entry  | Paste URLs directly (one per line, with optional name)  |
| Auto Protocol     | `https://` prepended if missing                          |
| Position Picker   | Choose Left / Middle / Right suggestion to click         |
| Live Logs         | Real-time output streamed via SSE, colour-coded          |
| Screenshot Gallery| Thumbnail grid with lightbox and download per site       |

### Supported File Formats

```json
// JSON array
[{ "name": "My Store", "url": "https://store.myshopify.com" }]
```
```
# CSV / TXT — one per line
My Store, https://store.myshopify.com
https://store.myshopify.com
```

---

## Key Design Decisions

### Multi-Language Chat Detection

The chat log locator uses `/chat/i` regex instead of a fixed English string, so it matches the `aria-label` in any language:

| Language   | aria-label           |
|------------|----------------------|
| English    | Chat conversation    |
| Portuguese | Conversa de chat     |
| Spanish    | Conversación de chat |

### Verification Logging

Every test action logs what was found before asserting:

```
✔ Suggestion count: 3
✔ Product added (left): "Sapato Mocassim Masculino Forllini Madrid"
✔ Cart count (expected >= 1): 1
✖ Response time left (SLA 10s): 12.3s
```

Card-level detail in page objects:
```
Card 1 OK | image: OK src="..." alt="Sapato..." | name: "Forllini Madrid" | price: "R$ 246,87" | button: "Comprar"
```

### URL Parameter Handling

Flight params are always applied cleanly — existing query strings are stripped and replaced:
```typescript
const base    = site.url.split("?")[0];
const siteUrl = `${base}?${params}`;
```

---

## NPM Scripts

| Script                  | Description                                          |
|-------------------------|------------------------------------------------------|
| `npm test`              | Full suite, all browsers                             |
| `npm run test:sanity`   | Sanity suite only                                    |
| `npm run test:shopping` | Full shopping flow only                              |
| `npm run test:chrome`   | Chromium only                                        |
| `npm run test:headed`   | Visible browser (Chrome)                             |
| `npm run test:fast`     | Reduced timeouts, no retries                         |
| `npm run test:mobile`   | Mobile Chrome + Mobile Safari                        |
| `npm run hub`           | Merchant Issue Detection hub — storefront tools under 🧰 Testing Tools |
| `npm run screenshot:csv` | Bulk screenshots from a CSV (CLI)                  |
| `npm run report`        | Open HTML test report                                |
| `npm run clean`         | Delete reports, screenshots, test-results            |

---

## Browser Coverage

| Project       | Device / Browser     | Viewport    |
|---------------|----------------------|-------------|
| Chrome        | Desktop Chromium     | 1280 × 720  |
| Firefox       | Desktop Firefox      | 1280 × 720  |
| Safari        | Desktop WebKit       | 1280 × 720  |
| Mobile Chrome | Pixel 7              | Device default |
| Mobile Safari | iPhone 14            | Device default |

---

## Configuration

| Setting            | Value                     |
|--------------------|---------------------------|
| Test timeout       | 240 s (120 s fast mode)   |
| Expect timeout     | 15 s (10 s fast mode)     |
| Action timeout     | 15 s                      |
| Navigation timeout | 30 s                      |
| Workers            | 4                         |
| Retries            | 1 (0 in fast mode)        |
| Headless           | true                      |
| Trace              | on-first-retry            |
| Video              | retain-on-failure         |

---

## Reports

| Output        | Location            | How to Open              |
|---------------|---------------------|--------------------------|
| HTML report   | `reports/html/`     | `npm run report`         |
| JSON report   | `reports/report.json` | —                      |
| Debug reports | `reports/`          | On test failure only     |
| Screenshots   | `screenshots/`      | Screenshot tool gallery  |
| Traces        | `test-results/`     | Playwright Trace Viewer  |

---

## Adding a New Store

Use the `/add-store` repo skill to add a store to both test suites:

```
/add-store
```

Alternatively, add manually to `test-data/sites.json`:
```json
{ "name": "Store Name", "url": "https://store.myshopify.com" }
```
