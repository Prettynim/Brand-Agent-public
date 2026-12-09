# Screenshot Tool

Open the Screenshot tab of Merchant Issue Detection (localhost:3336) — under 🧰 Testing Tools.

## Usage
```
/screenshot-tool
```

## Tab Features

| Feature | Description |
|---------|-------------|
| **Shop IDs input** | Paste one shopId per line (e.g. `mystore.myshopify.com`) |
| **Device picker** | Desktop or Phone viewport |
| **Auto Manual Fallback** | Toggle (default ON) — after API run, auto-launches Playwright for failed sites |
| **Skip if exists** | Skip sites that already have `Desktop/<today>/<site>/after.png` |
| **Results gallery** | Card grid with API / Manual / Skipped / Failed badges + screenshot thumbnails |
| **Log tab** | Live Playwright/API output with badge counter |
| **Manual Required panel** | Lists failed sites with specific reason (Coming Soon, password wall, DNS, chat not found) |
| **▶ Run Manual Capture** | Manually trigger Playwright fallback for listed failures |
| **HTML Report** | Opens in new tab after run completes (`/ss/report`) |

## Image serving

Screenshots are served from `Desktop/<today>/<shopId>/after.png`.
- API results: saved to disk via `ssSaveScreenshot()` after each successful API call
- Manual results: saved by `screenshot-fallback.spec.ts`
- If no local file: server proxies the remote URL from the stored API result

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

4. Tell the user the Screenshot tool is at `http://localhost:3336` (📸 tab).

$ARGUMENTS
