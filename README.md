# Brand Agent — Merchant Operations & Storefront Test Automation

Playwright + TypeScript framework for testing Microsoft's **Brand Agent** (AI Shopping Chat) across
Shopify and WooCommerce merchants, plus **Merchant Issue Detection** (the hub) — the daily operations layer over the
SemantIQ onboarding portal.

> **Public copy.** Merchant identifiers, storefront URLs, email addresses, people's names and
> internal hosts are replaced with synthetic values; real site lists and internal documents are
> not included. Set `SEMANTIQ_BASE_URL` (portal) and `SCREENSHOT_API_URL` (Screenshot API) to run
> against real services.

**Stack:** Playwright · TypeScript · Node.js 18+ · Azure Screenshot API · SemantIQ portal APIs

---

## Table of Contents

- [Overview](#overview)
- [Documentation](#documentation)
- [Merchant Issue Detection hub (localhost:3336)](#merchant-issue-detection-hub-localhost3336)
- [Daily Operations](#daily-operations)
- [Architecture](#architecture)
- [Setup](#setup)
- [Commands](#commands)
- [Test Suites](#test-suites)
- [Screenshot Fallback](#screenshot-fallback)
- [Page Object Model](#page-object-model)
- [Configuration](#configuration)
- [Repo Skills](#repo-skills)

---

## Overview

Two halves of the same job — **is the merchant onboarded correctly**, and **does the widget actually
work on their storefront**.

| Half | Entry point | Scope | Description |
| --- | --- | --- | --- |
| **Merchant operations** | `npm run hub` → localhost:3336 | 4,637 MCP · 17,254 Merchant Testing + Processing (2 Dec); five daily populations (MCP Only · All Processing / Merchant Testing · All Waitlisted · MCP Bug Fixing · All Pending Analysis) | Fleet audit over the SemantIQ APIs: onboarding failures, ownership, guarded retriggers, enrichment stage checks, next-run verification, daily ops workbook |
| **Storefront automation** | `npm test` | 8,000+ Shopify storefronts | Chat flow tests (TC1–TC6), smoke tests (S1–S6), screenshot capture, accessibility scans |

| Workflow                | Entry Point                                       | Description                                          |
| ----------------------- | ------------------------------------------------- | ---------------------------------------------------- |
| **Merchant Issue Detection** | `npm run hub`                                     | Six-tab console — Merchant Issue Detection on SemantIQ data |
| **Test Automation**     | `npm test`                                        | Full chat flow tests (TC1–TC6) + smoke tests (S1–S6) |
| **Screenshot Fallback** | `npx playwright test screenshot-fallback.spec.ts` | CLI-driven API-first + auto Playwright fallback      |
| **Presence Scan**       | `npm run test:presence`                           | Fast check: which stores have the chat widget active |

---

## Documentation

| Document | What it holds |
| --- | --- |
| [`OPERATING-RULES.md`](OPERATING-RULES.md) | The rules the code enforces — ownership, scope, guardrails, reporting conventions |
| [`docs/RELEASE-NOTES.md`](docs/RELEASE-NOTES.md) | Dated build notes, newest first — *why* each rule exists, anchor cases, verbatim portal errors |
| `tests/*.spec.ts` | Executable spec — every rule in `OPERATING-RULES.md` is pinned by a test |

Convert any Markdown document to Word with `node tools/md-to-docx.js <file.md> <out.docx>`.

---

## Merchant Issue Detection hub (localhost:3336)

One Node server, six tabs — **Merchant Issue Detection on SemantIQ data** — each a self-contained
module behind its own route prefix and SSE namespace. `npm run hub` (or `npm run hub:watch` for
auto-restart). **🧰 Testing Tools** — one muted entry at the far right of the tab bar — opens 📸 Screenshot,
🧪 Test Runner and 🔍 Accessibility (local storefront QA, outside SemantIQ). Team Map was archived
on 2026-12-02: see [`archive/README.md`](archive/README.md).

| Tab | Purpose | Uses SemantIQ |
| --- | --- | --- |
| 📋 **MCP** | Lands on **🎯 Overview** — one screen: key numbers in boxes, top blockers / errors / what holds them, new today, today's runs. Drill-downs: All Details (pull · index · export controls) · Today · Report. Ops workbook `MMDDYYYY_MCP.xlsx` | Yes |
| 🛠 **Merchant Fixer** | Segment audit + guarded retrigger writes | Yes |
| 🧩 **Step Matrix** | Paste adIDs → onboarding step table as a grid (+ xlsx) | Yes |
| 🔦 **Status & JS** | adID / domain / Clarity ID → status + JS signals | Yes |
| 🔎 **Ready for Merchant** | Discussion timeline, Merchant-Testing dwell, blocked episodes, reversions; Clarity off-waitlist email one adID at a time (Preview gates Send, ledger, dry run by default) | Yes |
| 📧 **Email Tools** | Merchant email streams (Final · Script · MCP Shipped JS-off) pulled live; sent / rejected ledger per email type; Clarity batch URLs; never clicks Send | Yes (list pages) |

**Portal access model.** SemantIQ authorises `/api/brands` through the SPA session, so every read is
issued from inside a signed-in Chrome attached over CDP (`localhost:9222`). There is no service
token. The MCP tab can launch that Chrome for you (`POST /mcp/launch-chrome`).

**Guardrails that are not optional** — see `OPERATING-RULES.md` for the full set:

- A step is retriggered **only** when it is MISSING *and* has never been triggered; every refusal is
  named on the `Held by Guardrail` sheet.
- Write throttle: 1 write-run/day · 2h per-merchant · 6h per-step · 15 writes/hour · persistent ledger.
- UNKNOWN is never rendered as a verdict; sheets are written even when empty.

---

## Daily Operations

| Cadence | Operation | Where | Output |
| --- | --- | --- | --- |
| Start of day | Launch hub — SOD roster snapshot + once-per-day case-log collection | `npm run hub` | `tools/data/index-snapshots/<date>-SOD.json`, `case-log.csv` |
| Start of day | Live pull — pick a daily population: **MCP Only** · **All Processing / Merchant Testing** · **All Waitlisted** · **MCP Bug Fixing** · **All Pending Analysis** (each with its own baseline; > 3,000 merchants split into parts) | MCP tab → dataset dropdown | Dashboard tiles + TODAY panel |
| Daily | Index run — onboarding summary, step table, Discussion, webhooks, Enrichment tab per merchant | MCP tab → *Index run* | Enriched roster |
| Daily | Export the ops workbook | `GET /mcp/export` | `MMDDYYYY_MCP.xlsx` (25 sheets, opens on Visual Summary; retrigger-only workbooks for Waitlisted / Pending / Bug Fixing) |
| Daily | Did yesterday's fixes work? | Workbook → *Resolved Since Last Run* | RESOLVED / STILL THERE / UNKNOWN per issue |
| Daily | Merchant emails + off-waitlist emails | Email Tools · Ready for Merchant | Ledgered batches; one-by-one confirmed sends |
| Daily | Work the red column + merchant outreach list | Workbook sheets | Tickets / merchant emails |
| Daily | Retrigger candidates — dry run, then guarded writes | Merchant Fixer tab | Fired steps + held list |
| End of day | EOD snapshot + same-day diff | MCP tab → *Daily diff* | BA-upgrade count, new-since list |
| End of day | Close each merchant worked today with a verdict | Case Log | `case-log.csv` · `npm run case-report` |
| On demand | Storefront reality check (QA, outside the hub) | `npm test` · `npm run test:accessibility` | Playwright HTML report |

---

## Architecture

```
src/
  pages/
    BasePage.ts              # Abstract base — navigation, click, fill, screenshot utilities
    ChatAgent.ts             # Chat widget: entry detection, suggestions, reset, site status
    ProductPage.ts           # Product cards: add-to-cart, cart count, carousel, integrity
  helpers/
    Logger.ts                # Namespaced ANSI console logger with timestamps
    DebugHelper.ts           # Capture screenshot + debug report on test failure
    ScreenshotApi.ts         # Azure Screenshot API client (checkWidget, fetchResult)
    constants.ts             # Shared regex constants (ADD_TO_CART_REGEX, etc.)
  fixtures/
    index.ts                 # Custom Playwright fixtures (chatAgent, productPage)

tests/
  shopping-agent.spec.ts       # Full flow: TC1–TC6 per site (serial)
  sanity.spec.ts               # Smoke tests: S1–S6 per site (independent)
  screenshot-fallback.spec.ts  # API-first + Playwright fallback capture
  chat-presence.spec.ts        # Widget presence check

tools/
  hub-server.ts                # Merchant Issue Detection hub — HTTP + SSE + route delegation (:3336)
  md-to-docx.js                # Markdown → Word via the Word desktop app (COM)
  modules/
    portal.ts                  # SemantIQ access over CDP Chrome — attach, fetch, brand search
    mcp-validation.ts          # MCP dashboard, live pull, the whole ops workbook
    product-index.ts           # Verdict layer — step analysis, missing steps, blocker ownership
    verify.ts                  # Double verification — a failure needs 2 agreeing sources
    retrigger-policy.ts        # Priority bands (P1–P5) + the MISSING/never-triggered gate
    retrigger-guard.ts         # Write throttle — runs/day, cooldowns, hourly cap, ledger
    merchant-fixer.ts          # Segment audit + guarded retrigger writes
    discussion-scraper.ts      # Discussion API → timeline, dwell, blocked episodes, reversions
    index-snapshot.ts          # SOD/EOD roster snapshots + daily diff
    case-log.ts                # Append-only merchant case-resolution log
    site-verdict.ts            # THE store classifier — used by every scanner
    accessibility.ts           # Two-phase storefront scan — kept for the MCP run's storefront probe
    step-matrix.ts · status-check.ts · email-ledger.ts · rfm-offwaitlist.ts
  public/hub.html              # Single-page UI — six tabs
  data/                        # Snapshots, ledgers, case log, run manifests (gitignored output)

test-data/
  sites.json                   # Empty by default — the storefront suites' site list (SITES_FILE overrides)
  sites.default.json           # NOT included in the public copy — create your own list (SITES_FILE to use it)

docs/
  RELEASE-NOTES.md             # Dated build notes — the why behind every rule

playwright.config.ts           # Timeouts, browsers, projects
table-reporter.ts              # Custom reporter: colourised table summary
```

### How Everything Connects — storefront half

```mermaid
flowchart LR
    classDef dev   fill:#2f81f7,color:#fff,stroke:none,rx:6
    classDef tool  fill:#1c2128,color:#e6edf3,stroke:#30363d,rx:6
    classDef api   fill:#3fb950,color:#fff,stroke:none,rx:6
    classDef pw    fill:#bc8cff,color:#fff,stroke:none,rx:6
    classDef out   fill:#d29922,color:#fff,stroke:none,rx:6

    Dev(["👤 Developer"]):::dev

    subgraph Tests["🧪  Playwright Test Runner"]
        T1["shopping-agent.spec\nTC1 – TC4"]:::tool
        T2["sanity.spec\nS1 – S3"]:::tool
        T3["screenshot-fallback.spec"]:::tool
    end

    Dev -->|"npm test"| Tests

    T3 -->|"fetchResult()"| AzureAPI["☁  Azure\nScreenshot API"]:::api

    T1 & T2 -->|"openChat · addToCart"| Store["🛒 Shopify Store"]:::pw
    T3 -->|"checkSiteStatus · openChat"| Store
    Store --> Desktop["📁 Desktop / today /\nsite / after.png"]:::out
    Store --> PlaywrightReport["📋 Playwright\nHTML Report"]:::out
```

---

## Setup

```bash
npm install                  # Install dependencies
npx playwright install       # Install browsers (Chromium, Firefox, WebKit)
```

---

## Commands

### Test Commands

| Command                 | Description                               |
| ----------------------- | ----------------------------------------- |
| `npm test`              | Full suite — all sites, TC1–TC6           |
| `npm run test:sanity`   | Smoke tests — S1–S6 per site              |
| `npm run test:shopping` | Full shopping flow only                   |
| `npm run test:presence` | Chat widget presence check                |
| `npm run test:headed`   | Headed browser (visible)                  |
| `npm run test:chrome`   | Chromium only                             |
| `npm run test:firefox`  | Firefox only                              |
| `npm run test:mobile`   | Mobile Chrome                             |
| `npm run report`        | Open HTML report                          |
| `npm run clean`         | Remove reports, screenshots, test-results |

### Hub Commands

| Command              | Description                                                        |
| -------------------- | ------------------------------------------------------------------ |
| `npm run hub`        | Start Merchant Issue Detection on localhost:3336 — **the main entry point** |
| `npm run hub:watch`  | Same, with a watchdog that restarts on crash                       |
| `npm run typecheck`  | `tsc --noEmit` over `tools/` (the hub runs transpile-only)         |

### SemantIQ CLIs

Each needs the CDP debug Chrome signed into SemantIQ / Clarity.

| Command                  | Description                                                     |
| ------------------------ | --------------------------------------------------------------- |
| `npm run case-report`    | Daily case-resolution report from `tools/data/case-log.csv`      |
| `npm run semantiq:status`| adID / domain / Clarity ID → status + JS signals (CLI form of the Status tab) |
| `npm run woo:errors`     | Unique WooCommerce / onboarding errors + merchant counts (read-only) |

### Archived

The standalone tool servers (`screenshot:tool`, `test:ui`, `accessibility:tool`) and `clarity:team`
moved to [`archive/`](archive/README.md) on 2026-12-02 — use the hub's 🧰 Testing Tools entry instead.
`npm run screenshot:csv` (bulk screenshots from a CSV) is available again. On 2026-12-07 the
superseded scripts followed them (`scan`, `scan:list`, `check:accessibility`, `ba:ship`,
`clarity:domain`, `report:processing`, the Electron packaging and seven one-off report scripts) —
see [`archive/README.md`](archive/README.md) for what replaces each.

### Screenshot Fallback

```bash
# All sites in test-data/sites.json — API-first, Playwright fallback for failures
npx playwright test tests/screenshot-fallback.spec.ts --project=Chrome --headed

# Force Playwright only (skip API)
SKIP_API=true npx playwright test tests/screenshot-fallback.spec.ts --project=Chrome --headed

# Single site
npx playwright test tests/screenshot-fallback.spec.ts --project=Chrome --headed -g "brand0126"
```

---

## Test Suites

### `shopping-agent.spec.ts` — Full Flow (TC1–TC6)

Runs **serially** per site — each TC builds on the previous, sharing one page instance.

| TC  | Name                               | What it does                                                     |
| --- | ---------------------------------- | ---------------------------------------------------------------- |
| TC1 | Open Site and Find Chat            | Navigate, dismiss popups, find chat entry point, open chat       |
| TC2 | Left Suggestion – Add to Cart      | Click leftmost suggestion → wait for cards → add left card       |
| TC3 | Middle Suggestion + Sub-suggestion | New chat → middle → handle sub-suggestion if needed → add middle |
| TC4 | Right Suggestion + Scroll Carousel | New chat → right → scroll carousel → add rightmost card          |
| TC5 | Suggestion Text, Product Detail, Image Validation | Validate suggestion text, product detail and images       |
| TC6 | Mobile Widget Presence (Screenshot API) | Mobile widget presence, judged on the Screenshot API's answer |

```mermaid
flowchart LR
    classDef step  fill:#1c2128,color:#e6edf3,stroke:#30363d,rx:8
    classDef pass  fill:#3fb950,color:#fff,stroke:none,rx:8
    classDef fail  fill:#f85149,color:#fff,stroke:none,rx:8
    classDef check fill:#d29922,color:#fff,stroke:none,rx:8

    S(["🌐 Site URL"]):::step

    subgraph TC1["TC1 — Open Chat"]
        A1["Navigate\n+ dismiss popups"]:::step -->
        A2["Find entry point\n(icon / nav / iframe)"]:::step -->
        A3{"Chat log\nvisible?"}:::check
        A3 -->|No| A4["✖ Fail"]:::fail
        A3 -->|Yes| A5["✔ Pass"]:::pass
    end

    subgraph TC2["TC2 — Left Suggestion"]
        B1["Click LEFT\nsuggestion"]:::step -->
        B2["Wait for\nproduct cards"]:::step -->
        B3["Add to cart\nleft card"]:::step -->
        B4{"Cart ≥ 1?"}:::check
        B4 -->|Yes| B5["✔ Pass"]:::pass
        B4 -->|No| B6["✖ Fail"]:::fail
    end

    subgraph TC3["TC3 — Middle + Sub"]
        C1["New chat"]:::step -->
        C2["Click MIDDLE\nsuggestion"]:::step -->
        C3{"Cards\nvisible?"}:::check
        C3 -->|No| C4["Click sub-\nsuggestion"]:::step --> C3
        C3 -->|Yes| C5["Add to cart\nmiddle card"]:::step -->
        C6["✔ Pass"]:::pass
    end

    subgraph TC4["TC4 — Right + Carousel"]
        D1["New chat"]:::step -->
        D2["Click RIGHT\nsuggestion"]:::step -->
        D3["Scroll\ncarousel"]:::step -->
        D4["Add to cart\nright card"]:::step -->
        D5["✔ Pass"]:::pass
    end

    S --> TC1 --> TC2 --> TC3 --> TC4
```

### `sanity.spec.ts` — Smoke Tests (S1–S6)

Lightweight per-site checks, each test **independent**:

| S#  | Name                                  | What it does                                         |
| --- | ------------------------------------- | ---------------------------------------------------- |
| S1  | Site opens, no JS errors, chat entry visible | Navigate + open chat — passes if chat log is visible and no JS errors |
| S2  | At least 3 initial suggestions appear | Assert `getSuggestionCount() >= 3`                   |
| S3  | Suggestions respond within SLA and products add to cart | left / middle / right → add to cart → verify count |
| S4  | Product cards have image, name, price and add button | Card integrity per suggestion        |
| S5  | Cumulative cart count matches items added | Cart count after every add                       |
| S6  | Chat response language matches site language | Response language vs `<html lang>`            |

---

## Screenshot Fallback

**File:** `tests/screenshot-fallback.spec.ts`

### Per-Site Decision Flow

```mermaid
flowchart TD
    classDef step   fill:#1c2128,color:#e6edf3,stroke:#30363d,rx:8
    classDef pass   fill:#3fb950,color:#fff,stroke:none,rx:8
    classDef fail   fill:#f85149,color:#fff,stroke:none,rx:8
    classDef skip   fill:#79c0ff,color:#000,stroke:none,rx:8
    classDef check  fill:#d29922,color:#fff,stroke:none,rx:8

    START(["📋 Site from sites.json"]):::step

    START --> CHK1{"📁 after.png\nalready exists?"}:::check
    CHK1 -->|Yes| SKIP(["⏭ Skip"]):::skip
    CHK1 -->|No| API["☁ Call Azure\nScreenshot API"]:::step

    API --> CHK2{"ok?"}:::check
    CHK2 -->|Yes| DONE_API(["✔ API Success\ndone"]):::pass

    CHK2 -->|No| STATUS["🔍 checkSiteStatus"]:::step

    STATUS --> CHK3{"Site\naccessible?"}:::check
    CHK3 -->|No| REASON(["✖ Return reason\nadd to manual list"]):::fail

    CHK3 -->|Yes| CHAT["💬 openChat"]:::step
    CHAT --> CHK4{"Chat\nopened?"}:::check
    CHK4 -->|No| REASON

    CHK4 -->|Yes| TRY_L["⬅ Try LEFT\nsuggestion + cart"]:::step
    TRY_L --> CHK5{"Cart ≥ 1?"}:::check
    CHK5 -->|Yes| SAVE

    CHK5 -->|No| NEW1["🔄 New chat"]:::step --> TRY_M["⬅ Try MIDDLE\nsuggestion + cart"]:::step
    TRY_M --> CHK6{"Cart ≥ 1?"}:::check
    CHK6 -->|Yes| SAVE

    CHK6 -->|No| NEW2["🔄 New chat"]:::step --> TRY_R["⬅ Try RIGHT\nsuggestion + cart"]:::step
    TRY_R --> CHK7{"Cart ≥ 1?"}:::check
    CHK7 -->|Yes| SAVE
    CHK7 -->|No| HARDFAIL(["✖ All 3 failed\nadd to manual list"]):::fail

    SAVE(["📸 Save screenshot\nDesktop/today/site/after.calpng"]):::pass
```

### Failure Reasons Detected

| Reason                     | Source                       | Description                                  |
| -------------------------- | ---------------------------- | -------------------------------------------- |
| Coming Soon / Opening Soon | `checkSiteStatus`            | Pre-launch page — store not yet public       |
| Password wall              | `checkSiteStatus`            | Shopify `/password` form                     |
| HTTP 403                   | `checkSiteStatus`            | Access forbidden                             |
| HTTP 404                   | `checkSiteStatus`            | Store URL not found                          |
| SSL/TLS error              | `checkSiteStatus`            | Certificate error on navigation              |
| DNS resolution failed      | `checkSiteStatus`            | Domain does not exist                        |
| Chat entry not found       | `findEntrypointWithFallback` | Page loaded but no Brand Agent widget        |
| Failed to open chat        | `openChat`                   | Widget found but interaction failed          |
| All 3 suggestions failed   | `trySuggestion × 3`          | Add-to-cart did not register on any position |

### Output Location

```
Desktop/
  2026-04-03/             ← YYYY-MM-DD (today)
    brand0126/
      after.png
    whistlesample/
      after.png
```

---

## Page Object Model

### Class Hierarchy

```mermaid
flowchart TD
    classDef base   fill:#2f81f7,color:#fff,stroke:none,rx:8
    classDef page   fill:#1c2128,color:#e6edf3,stroke:#30363d,rx:8
    classDef helper fill:#3fb950,color:#fff,stroke:none,rx:8

    BASE["🏗 BasePage\n─────────────────\nnavigate(url)\nsafeClick(locator)\nwaitForElement()\nfill / getText / isVisible\nscreenshot()"]:::base

    CHAT["💬 ChatAgent\n─────────────────\nopenChat(url)\ncheckSiteStatus(url)\nclickSuggestionByPosition()\nwaitForResponseOrError()\nstartNewChat()\ngetLastAIResponseText()"]:::page

    PROD["🛒 ProductPage\n─────────────────\nsetContext(root)\naddToCartByPosition()\ngetCurrentCartCount()\nverifyCartCount()\nverifyCardIntegrity()\nscrollProductCarousel()"]:::page

    API["☁ ScreenshotApi\n─────────────────\ncheckWidget(shopId)\nfetchResult(shopId, opts)\nbuildShopId(url)"]:::helper

    LOG["📝 Logger\n─────────────────\ninfo(msg)\nerror(msg)\ndebug(msg)"]:::helper

    DEBUG["🐛 DebugHelper\n─────────────────\ncaptureOnFailure()\n → screenshot\n → button list\n → chat content"]:::helper

    BASE --> CHAT
    BASE --> PROD
    CHAT -. uses .-> LOG
    PROD -. uses .-> LOG
    CHAT -. uses .-> DEBUG
    API -. used by .-> CHAT
```

### `ChatAgent` — Entry Point Detection

```mermaid
flowchart LR
    classDef step  fill:#1c2128,color:#e6edf3,stroke:#30363d,rx:8
    classDef pass  fill:#3fb950,color:#fff,stroke:none,rx:8
    classDef check fill:#d29922,color:#fff,stroke:none,rx:8

    START(["findEntrypointWithFallback()"]):::step

    START --> T1["🔍 Tier 1 — Primary\nads-agent-host · entrypoint-text\nShopping Agent group · AI icon\n(15 s timeout)"]:::step
    T1 --> C1{"Found?"}:::check
    C1 -->|Yes| DONE(["✔ Return locator"]):::pass

    C1 -->|No| T2["🔍 Tier 2 — Fallback\naria-label · data-testid\nchat button patterns\n(5 s timeout)"]:::step
    T2 --> C2{"Found?"}:::check
    C2 -->|Yes| DONE

    C2 -->|No| T3["🔍 Tier 3 — Named Iframes\niframe title/name/id patterns\n(5 s timeout)"]:::step
    T3 --> C3{"Found?"}:::check
    C3 -->|Yes| DONE

    C3 -->|No| T4["🔍 Tier 4 — Dynamic Frames\nScan all page.frames()\nskip google / youtube\n(500 ms each)"]:::step
    T4 --> C4{"Found?"}:::check
    C4 -->|Yes| DONE
    C4 -->|No| FALLBACK(["↩ Default entrypoint\ngetByTestId('entrypoint-text')"]):::step
```

### `ProductPage` — Add to Cart Scenarios

```mermaid
flowchart TD
    classDef step  fill:#1c2128,color:#e6edf3,stroke:#30363d,rx:8
    classDef pass  fill:#3fb950,color:#fff,stroke:none,rx:8
    classDef check fill:#d29922,color:#fff,stroke:none,rx:8
    classDef retry fill:#d29922,color:#fff,stroke:none,rx:8

    CLICK(["Click Add to Cart button"]):::step

    CLICK --> S1{"/cart/add.js\nwithin 3 s?"}:::check
    S1 -->|Yes| P1(["✔ Scenario 1\nDirect add"]):::pass

    S1 -->|No| S2{"Variant picker\nmodal open?"}:::check
    S2 -->|Yes| A2["Click picker's\nAdd to Cart\nforce: true"]:::step --> P2(["✔ Scenario 2\nVariant picker"]):::pass

    S2 -->|No| S3{"URL →\n/products/*?"}:::check
    S3 -->|Yes| A3["Click PDP\nAdd to Cart"]:::step --> P3(["✔ Scenario 3\nPDP navigation"]):::pass

    S3 -->|No| S4{"Cart count\n> 0?"}:::check
    S4 -->|Yes| P4(["✔ Scenario 4\nSilent add"]):::pass

    S4 -->|No| RETRY{"Retry\n< 3?"}:::retry
    RETRY -->|Yes| ESC["Esc — close modal\nretry"]:::step --> CLICK
    RETRY -->|No| WARN(["⚠ Return — may\nnot have added"]):::step
```

### `ProductPage` — Cart Count Fallback Chain

```mermaid
flowchart LR
    classDef step fill:#1c2128,color:#e6edf3,stroke:#30363d,rx:8
    classDef pass fill:#3fb950,color:#fff,stroke:none,rx:8
    classDef check fill:#d29922,color:#fff,stroke:none,rx:8

    START(["getCurrentCartCount()"]):::step

    START --> T1["1️⃣ /cart.js API\nfetch('/cart.js')\n→ item_count"]:::step
    T1 --> C1{"Number\nreturned?"}:::check
    C1 -->|Yes| DONE(["✔ Return count"]):::pass

    C1 -->|No| T2["2️⃣ aria-label\n'Shopping cart with N items'\nDawn / Retro Game theme"]:::step
    T2 --> C2{"Match\nfound?"}:::check
    C2 -->|Yes| DONE

    C2 -->|No| T3["3️⃣ DOM badge\n.cart-count-bubble\n#cart-icon-bubble\n[data-cart-count]"]:::step
    T3 --> C3{"Match\nfound?"}:::check
    C3 -->|Yes| DONE
    C3 -->|No| ZERO(["Return 0"]):::step
```

---

## Configuration

### Playwright Settings

| Setting            | Value                                                | Notes                             |
| ------------------ | ---------------------------------------------------- | --------------------------------- |
| Test timeout       | 240 s                                                | Per test case                     |
| Expect timeout     | 15 s                                                 | Assertion waits                   |
| Action timeout     | 15 s                                                 | Click, fill, etc.                 |
| Navigation timeout | 30 s                                                 | `page.goto`                       |
| Workers            | 1                                                    | Serial — TC1–TC6 share page state |
| Retries            | 1                                                    | First retry captures trace        |
| Viewport           | 1280 × 720                                           | Desktop                           |
| Browsers           | Chromium (incognito), Firefox, WebKit, Mobile Chrome |                                   |
| Headless           | true                                                 | Override: `--headed`              |

### URL Parameters

```bash
# Default flight flag injected to every URL:
?setflight=test_traffic%2Caichat

# Override via environment variable:
URL_PARAMS="setflight=test_traffic%2Caichat" npm test
```

### Reports

| Output              | Location                           | How to open                 |
| ------------------- | ---------------------------------- | --------------------------- |
| HTML report         | `reports/html/`                    | `npm run report`            |
| JSON report         | `reports/report.json`              | Any JSON viewer             |
| Screenshots         | `screenshots/`                     | File explorer               |
| Debug reports       | `reports/`                         | Opened on failure           |
| Playwright traces   | `test-results/`                    | `npx playwright show-trace` |
| Screenshot captures | `Desktop/<today>/<site>/after.png` | File explorer               |

---

## Repo Skills

This is the human-facing catalogue and the only place the skills are listed — the agent
gets them from the harness, so `OPERATING-RULES.md` deliberately does not restate them.
When you add a file to `.claude/commands/`, add its row here.

### Test Management

| Skill               | Command                | Description                                  |
| ------------------- | ---------------------- | -------------------------------------------- |
| Run Tests           | `/run-tests`           | Run full suite or filter by site/TC          |
| New Test Case       | `/new-tc`              | Scaffold TC5+ into shopping-agent.spec.ts    |
| Add Store           | `/add-store`           | Add a new Shopify store to all test suites   |
| Show Report         | `/show-report`         | Open HTML / JSON / table report              |
| Coverage Report     | `/coverage-report`     | Pass/fail matrix — all sites × all TCs       |
| Screenshot Tool     | `/screenshot-tool`     | Open the hub's 🧰 Testing Tools → 📸 Screenshot |
| Screenshot Fallback | `/screenshot-fallback` | API-first + auto Playwright fallback capture |
| Test UI             | `/test-ui`             | Legacy server archived — use the hub's 🧰 Testing Tools → 🧪 Test Runner |
| Hub                 | `/hub`                 | Start / open Merchant Issue Detection (localhost:3336) |

### Debugging & Repair

| Skill          | Command           | Description                               |
| -------------- | ----------------- | ----------------------------------------- |
| Debug Test     | `/debug-test`     | Diagnose failures from report.json        |
| Fix Bug        | `/fix-bug`        | Edit page objects, helpers, or test logic |
| Heal Selectors | `/heal-selectors` | Auto-detect and fix broken locators       |
| Flaky Detect   | `/flaky-detect`   | Classify and fix flaky test root causes   |
| Trace Analyze  | `/trace-analyze`  | Parse Playwright `.zip` traces            |

### Site Inspection

| Skill              | Command               | Description                                         |
| ------------------ | --------------------- | --------------------------------------------------- |
| Inspect Site       | `/inspect-site`       | Dump accessibility tree, identify chat widget       |
| Find Locator       | `/find-locator`       | Best Playwright locator for any UI element          |
| Validate Selectors | `/validate-selectors` | Check all ChatAgent/ProductPage selectors live      |
| Bulk Scan          | `/bulk-scan`          | Batch presence check — chat widget health dashboard |
| Codegen            | `/codegen`            | Launch Playwright recorder                          |

### Quality & Analysis

| Skill         | Command          | Description                                          |
| ------------- | ---------------- | ---------------------------------------------------- |
| Visual Diff   | `/visual-diff`   | Before/after screenshot comparison                   |
| Check Network | `/check-network` | Map 4xx/5xx requests to root causes                  |
| Perf Check    | `/perf-check`    | Core Web Vitals + chat widget load time              |
| A11y Check    | `/a11y-check`    | WCAG 2.1 AA accessibility audit                      |
| AI Validate   | `/ai-validate`   | AI response quality — relevance, language, integrity |

### Development

| Skill       | Command        | Description                                |
| ----------- | -------------- | ------------------------------------------ |
| Add Feature | `/add-feature` | Plan and implement a new framework feature |
| Use Tool    | `/use-tool`    | Run or inspect tools in `tools/`           |

---

_Last updated: 2026-04-03_
