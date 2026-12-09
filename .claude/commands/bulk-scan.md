# /bulk-scan — Bulk Site Scanner

Batch-check which Shopify stores have the Brand Agent chat widget active and report status.

## Trigger
```
/bulk-scan [--sites <file>] [--concurrency <n>] [--output table|json]
```

- `--sites` — path to site list JSON (default: `test-data/sites.json`)
- `--concurrency` — parallel browsers (default: 3, max: 5)
- `--output` — `table` (default) or `json`

## Options

For a full site accessibility scan with Excel export, use the 🔍 Accessibility tab in the hub (`/hub`).
This skill runs a lighter chat-widget-focused check directly from the CLI.

## What it checks per site

| Check | Pass condition |
|-------|---------------|
| Site loads | HTTP 200, no 5xx |
| Chat entry visible | Icon or nav bar entry found within 10s |
| Chat opens | Chat log visible after clicking entry |
| Suggestions appear | ≥ 3 suggestion buttons rendered |

## Workflow

### Step 1 — Load sites
Read from `test-data/sites.json` (or `--sites` path). Count total.

### Step 2 — Batch check (Playwright, headless)
For each site:
```typescript
await chatAgent.openChat(site.url);   // uses ChatAgent.findEntrypointWithFallback()
const count = await chatAgent.getSuggestionCount();
```

### Step 3 — Categorize results

- ✅ **Active** — entry found, chat opens, ≥ 3 suggestions
- ⚠️ **Partial** — site loads but chat missing or < 3 suggestions
- ❌ **Down** — site fails to load or throws error
- 🔒 **Blocked** — flight param rejected

### Step 4 — Report
```
BULK SCAN REPORT — 2026-04-10
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
 #   Store              Status      Chat  Suggest  Notes
──────────────────────────────────────────────────────
 1   retro-game         ✅ Active    ✅    3        —
 2   q7demo-zz          ⚠️ Partial   ✅    1        Only 1 suggestion
 3   f393be             ❌ Down      ✗     —        HTTP 503
──────────────────────────────────────────────────────
 Summary: 1 Active / 1 Partial / 1 Down  (3 sites)
```

### Step 5 — Action items
- **Down** → check deployment, run `/check-network`
- **Partial** → run `/inspect-site` for DOM investigation
- **Blocked** → verify `setflight=test_traffic%2Caichat` param

## Notes
- Never modify `sites.json` — read only
- Use `URL_PARAMS="setflight=test_traffic%2Caichat"` for all requests
- For a full 2-phase HTTP+Browser scan with Excel output → use `/hub` Accessibility tab

$ARGUMENTS
