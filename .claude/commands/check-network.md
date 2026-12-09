# Check Network

Monitor and report all network activity (requests, responses, errors) during a test run or live page load — useful for diagnosing API failures, rate limits, and 4xx/5xx errors.

## Usage
```
/check-network [store-name] [--tc TC1] [--filter <keyword>]
```

## Examples
- `/check-network` — monitor network during a full test run for all stores
- `/check-network "brand0126"` — monitor one store
- `/check-network --filter "api"` — show only requests containing "api" in the URL
- `/check-network --tc TC2` — monitor during TC2 only

## Instructions

When the user runs this skill, do the following:

### 1. Check existing reports first

Before running a new session, check `reports/report.json` for already-captured network errors:
- Look for `"Network"` entries in stdout sections
- Extract all `Network 4xx/5xx — <url>` lines from test output
- Group by HTTP status code and domain

### 2. Run a monitored session (if needed)

Run the test with network logging enabled. Generate a temporary Playwright script that captures all responses and logs them:

```bash
URL_PARAMS="setflight=test_traffic%2Caichat" npx playwright test --grep "<store>" --project=Chrome 2>&1 | grep -E "(Network|4[0-9]{2}|5[0-9]{2})"
```

Or run a dedicated network-monitor script using `page.on('response', ...)` and `page.on('requestfailed', ...)`.

### 3. Report findings

Organize by severity:

#### Critical (5xx — server errors)
```
✖ 500 POST https://store.myshopify.com/api/2024-01/graphql.json
   → Shopify Admin API error — possible store configuration issue
```

#### High (4xx — client/auth errors)
```
⚠ 401 GET https://api.example.com/ai/suggestions
   → Auth token missing or expired — check URL_PARAMS flight param
⚠ 404 GET https://store.myshopify.com/apps/ai-agent/init.js
   → AI agent script not installed on this store
⚠ 429 POST https://api.example.com/chat
   → Rate limited — tests running too fast, add delay between requests
```

#### Medium (CORS / blocked)
```
⚠ BLOCKED https://analytics.google.com/...
   → Expected — 3rd party analytics blocked in test context
```

#### Info (redirects)
```
ℹ 301 https://store.myshopify.com/ → https://www.customdomain.com/
   → Store uses custom domain — update sites.json URL
```

### 4. Diagnose AI agent availability

Key requests to look for that indicate the AI agent is active:
- `POST /apps/ads-agent/*` or `POST */ai/chat*` → AI chat API
- `GET */ads-agent/init*` or `GET */ai-agent*.js` → Widget script loading
- `GET */cart.js` → Cart count API (used by ProductPage)

If none of these appear, the AI agent flight param may not be active for the store.

### 5. Suggest fixes

| Network symptom | Suggested fix |
|---|---|
| 404 on AI agent script | Store not on `test_traffic` flight — verify URL_PARAMS |
| 401 on chat API | Flight param wrong or store not enrolled |
| 429 rate limit | Add `page.waitForTimeout(2000)` between suggestion clicks |
| 301 redirect to custom domain | Update URL in `test-data/sites.json` |
| CORS blocked on chat API | Normal in some browsers — use Chrome for these tests |
| 5xx on cart API | Shopify store may be in maintenance mode |

$ARGUMENTS
