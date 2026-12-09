# Test Runner UI

Open the Test Runner tab of Merchant Issue Detection (localhost:3336) — under 🧰 Testing Tools.

## Usage
```
/test-ui
```

## Tab Features

| Feature | Description |
|---------|-------------|
| **Sites** | Paste adIDs, domains or URLs → resolved via SemantIQ (status, JS, TestsPassed); unresolved are listed with the reason |
| **TC chips** | Toggle TC1–TC6 and S1–S6 individually (the suite follows the ticked TCs) |
| **Suite selector** | shopping-agent or sanity |
| **Browser selector** | Chrome, Firefox, WebKit, Mobile Chrome |
| **Headed toggle** | Run with visible browser window |
| **Test cards** | Live per-site result cards with pass/fail badges and expandable step rows |
| **Log tab** | Raw stdout from Playwright with badge counter |

## How test cards work

Cards are created when the first event arrives for a site:
- TC badge created on `kind:"start"` (emitted by `gui-reporter.js`)
- Step rows appended on `kind:"step-pass"` / `kind:"step-fail"`
- Failed cards auto-expand to show the error
- `gui-reporter.js` emits `PW_EVENT:{json}` lines; the server parses and broadcasts them as `testEvent`

## Instructions

When the user runs this skill, do the following:

1. Check if the hub is already running on port 3336:
   - Run: `curl -s -o /dev/null -w "%{http_code}" http://localhost:3336`
   - If `200` → already running, skip to step 3.

2. If not running, start the hub:
   - Run: `netstat -ano | findstr ":3336"` — if occupied, `taskkill //PID <pid> //F`
   - Run: `npm run hub` (background), wait ~3 seconds.

3. Open the hub in the browser:
   - Run: `start http://localhost:3336`

4. Tell the user the Test Runner is at `http://localhost:3336` (🧪 tab).

$ARGUMENTS
