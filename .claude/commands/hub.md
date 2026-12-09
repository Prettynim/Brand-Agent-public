# Hub

Open Merchant Issue Detection (the hub) — six SemantIQ tabs plus 🧰 Testing Tools, one URL.

## Usage
```
/hub
```

## Tabs

| Tab | What it does |
|-----|-------------|
| 📋 MCP | Lands on 🎯 Overview (one screen: key numbers, top blockers / errors, new today, today's runs). Drill-downs: All Details (pull · index · export) · Today · Report |
| 🔎 Ready for Merchant | Discussion timeline (dwell, blocks, reverts); off-waitlist email one adID at a time |
| 🛠 Merchant Fixer | Segment audit, guarded step retriggers, webhook check / register |
| 🔦 Status & JS | Any adID / domain / Clarity ID → status, JS, safety, enrichment |
| 🧩 Step Matrix | Pasted adIDs → onboarding step grid with MISSING shown |
| 📧 Email Tools | Merchant email streams + sent ledger |
| 🧰 Testing Tools (far right, muted) | 📸 Screenshot · 🧪 Test Runner · 🔍 Accessibility — local storefront QA |

## Instructions

When the user runs this skill, do the following:

1. Check if the hub is already running on port 3336:
   - Run: `curl -s -o /dev/null -w "%{http_code}" http://localhost:3336`
   - If it returns `200` → already running, skip to step 3.

2. If not running: `npm run hub` (background). It frees port 3336 itself (`kill-port`).
   Wait ~5 seconds for startup. On start it pulls the MCP fleet for the case log in the
   background (`CASE_LOG=off` disables).

3. Open the hub in the browser:
   - Run: `start http://localhost:3336`

4. Tell the user the hub is available at `http://localhost:3336`.

## Server architecture

```
tools/hub-server.ts             ← entry point (port 3336)
tools/modules/mcp-validation.ts ← /mcp/*  (daily runs, workbook, Overview / Today / Report data)
tools/modules/merchant-fixer.ts ← /mf/*
tools/modules/status-check.ts   ← /sc/*
tools/modules/step-matrix.ts    ← /sm/*
tools/modules/discussion-scraper.ts · rfm-offwaitlist.ts ← /ds/* · /rfm/*
tools/modules/email-ledger.ts   ← /em/*
tools/modules/screenshot.ts · csv-runner.ts · report.ts  ← /ss/* · /report/*  (Testing Tools)
tools/modules/test-runner.ts    ← /tr/*  (Testing Tools)
tools/modules/accessibility.ts  ← /ac/*  (Testing Tools)
tools/public/hub.html           ← single-page UI
```

SSE events share `/events`, namespaced by `ns` (`mcp` · `mf` · `sc` · `sm` · `ds` · `rfm` · `em` · `ss` · `csv` · `tr` · `ac`).

$ARGUMENTS
