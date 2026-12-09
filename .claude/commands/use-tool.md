# Tool Agent

Run or inspect Brand Agent tools in the `tools/` directory.

## Usage
```
/use-tool [tool-name] [args]
```

## Examples
- `/use-tool` — list all available tools
- `/use-tool hub` — start Merchant Issue Detection (the hub)
- `/use-tool screenshot` — open 🧰 Testing Tools → Screenshot
- `/use-tool accessibility` — open 🧰 Testing Tools → Accessibility

## Available tools

| Tool | How to run | Where |
|------|-----------|-------|
| **Merchant Issue Detection** (the hub) | `npm run hub` | localhost:3336 — six SemantIQ tabs + 🧰 Testing Tools |
| Screenshot | hub → 🧰 Testing Tools → 📸 Screenshot · CLI: `npm run screenshot:csv -- --file=batch.csv` | /ss/* |
| Test Runner | hub → 🧰 Testing Tools → 🧪 Test Runner | /tr/* |
| Accessibility | hub → 🧰 Testing Tools → 🔍 Accessibility | /ac/* |
| CLIs | `npm run semantiq:status` · `npm run case-report` · `npm run woo:errors` | standalone (ba:ship / clarity:domain archived 2026-12-07) |

The pre-hub standalone servers (`screenshot:tool`, `test:ui`, `accessibility:tool`) and Team Map
(`clarity:team`) are archived — see `archive/README.md`.

## Hub module structure

```
tools/hub-server.ts            ← HTTP server + SSE + route delegation
tools/modules/shared.ts        ← BroadcastFn, stripAnsi, readBody, jsonRes, writeXlsx
tools/modules/mcp-validation.ts ← /mcp/* (daily runs, workbook, Overview data)
tools/modules/screenshot.ts    ← /ss/* routes (Azure API + Playwright fallback)
tools/modules/test-runner.ts   ← /tr/* routes (adID resolve → scoped Playwright run → classified failures)
tools/modules/accessibility.ts ← /ac/* routes (2-phase scan + Excel export)
tools/gui-reporter.js          ← Playwright reporter: PW_EVENT:{json} per test
tools/public/hub.html          ← single-page UI (6 tabs + Testing Tools)
```

## Instructions

When the user runs this skill, do the following:

### 1. If no tool name given
- List the tools above and ask which one the user wants.

### 2. Understand the tool
- Read the relevant module in `tools/modules/` or the entry point.
- Identify inputs (URLs, shopIds, env vars), outputs (screenshots, Excel, SSE events), and routes.

### 3. Run the tool
Use the hub for everything:
```bash
npm run hub   # starts at localhost:3336
```
Then open the appropriate tab (storefront tools are under 🧰 Testing Tools).

### 4. Debug tool issues
If a tool route fails:
- Check `tools/modules/<name>.ts` for the handler
- Verify `broadcast(ns, payload)` is sending the right namespace
- Check `tools/public/hub.html` for the `handleXxEvent(d)` function matching the namespace
- Check env vars (`SKIP_API`, `GREP_SITES`) when manual screenshot capture fails

$ARGUMENTS
