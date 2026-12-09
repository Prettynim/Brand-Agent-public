# Screenshot Fallback

Run API-first screenshot capture with automatic Playwright manual fallback for failed sites.

## Usage
```
/screenshot-fallback [site-name]
```

## How it works

| Step | What happens |
|---|---|
| **0 — Skip** | If `Desktop/<today>/<site>/after.png` already exists, skip the site |
| **1 — API** | Call Azure Screenshot API (`ScreenshotApi.fetchResult`) — same options as GUI |
| **2 — Fallback** | If API fails: run `ChatAgent.checkSiteStatus()` to detect specific failure reason, then attempt left → middle → right suggestion + add-to-cart |
| **3 — Save** | Screenshot saved to `Desktop/<today>/<site-name>/after.png` (viewport only, 1280×720) |
| **4 — Summary** | `test.afterAll()` prints numbered list of sites that need manual screenshot with reasons |

## Failure reasons detected

- Coming Soon / Opening Soon page
- Password wall
- HTTP 403 / 404
- SSL / DNS error
- Chat entry not found
- All 3 suggestions failed — add to cart did not register
- Failed to open chat

## Run commands

```bash
# All sites in sites.json (API-first + auto fallback)
npx playwright test tests/screenshot-fallback.spec.ts --project=Chrome --headed

# Skip API, force manual Playwright capture for all sites
SKIP_API=true npx playwright test tests/screenshot-fallback.spec.ts --project=Chrome --headed

# Single site only
npx playwright test tests/screenshot-fallback.spec.ts --project=Chrome --headed -g "brand0126"
```

## Output location

```
Desktop/
  2026-04-03/
    brand0126/
      after.png
    whistlesample/
      after.png
    ...
```

## Instructions

When the user runs this skill, do the following:

1. If `$ARGUMENTS` contains a site name, confirm which site(s) to run against.
2. Check that `tests/screenshot-fallback.spec.ts` exists — if not, alert the user.
3. Check that `test-data/sites.json` contains the requested site(s).
4. Suggest the appropriate run command from the examples above.
5. If the user wants to run it now, execute:
   ```
   npx playwright test tests/screenshot-fallback.spec.ts --project=Chrome --headed
   ```
6. After the run, check `Desktop/<today>/` for captured screenshots and report the results.

$ARGUMENTS
