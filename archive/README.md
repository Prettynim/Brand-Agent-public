# Archive

Tools retired from the hub on **2026-12-02**, when the hub was narrowed to **Merchant Issue
Detection on SemantIQ data**. They are storefront QA or Clarity tooling, which SemantIQ
cannot host. Kept here, not deleted, so any of them can be restored. Nothing in `tools/`
imports from this folder, and `npm run typecheck` / `npm run test:unit` do not cover it.

| Archived | Was | Why |
|---|---|---|
| `tools/modules/team-map.ts` · `tools/clarity-team-map.ts` · `tests/team-map.spec.ts` | 👥 Team Map tab + `npm run clarity:team` | Clarity project → owner emails; not SemantIQ |
| `tools/screenshot-server.ts`, `test-runner-server.ts`, `accessibility-server.ts` · `tools/public/index.html`, `test-runner.html`, `accessibility.html` | Pre-hub standalone servers (ports 3333–3335) | Superseded by the hub; last changed Apr–Aug 2026 |

**Retired 2026-12-07** (SemantIQ doc §4.4 A — superseded, nothing imports them):

| Archived | Was | Replaced by |
|---|---|---|
| `scripts/electron-main.js` · `tools/pack.js` · `tools/tsconfig.server.json` | Electron desktop packaging (`npm run build:server` · `electron` · `dist`; `package.json` `main` + `build`) | `npm run hub` in the browser. The `electron` / `electron-builder` / `@electron/packager` devDependencies were uninstalled the same day — `npm i -D` them to restore packaging |
| `tools/export-results.js` · `bulk-accessibility-excel.ts` · `clarity-semantiq-join.ts` · `js-disabled-report.ts` · `merchant-status-report.ts` · `remaining-join.ts` · `verify-portal-testfail.ts` | One-off report / join scripts | Workbook sheets (Test Failed, Test Failed - JS Disabled, JS Unknown) · 🔦 Status & JS |
| `tools/processing-report.js` · `processing-missing-steps.js` | `npm run report:processing` | All Processing / Merchant Testing run (Step Matrix, Missing Steps) |
| `tools/scan-sites.ts` · `check-accessibility.ts` | `npm run scan` / `scan:list` / `check:accessibility` — bypassed the single classifier | The storefront probe (`site-verdict.ts`); 🔍 Accessibility under 🧰 Testing Tools. `npm run verify:access` stays |
| `tools/ba-ship-analysis.ts` · `tools/data/ba-ship-cache.jsonl` (56 MB, gitignored, last written 6 Aug) | `npm run ba:ship` | MCP tab → 📸 Report, Shipped → BA card |
| `tools/clarity-domain-lookup.ts` | `npm run clarity:domain` | 🔦 Status & JS (takes a Clarity project ID) |

To run one: `npx ts-node --project tools/tsconfig.json archive/tools/<file>.ts` (paths inside may need `../`).

**Back in the hub behind 🧰 Testing Tools (2026-12-02, same day)** — one muted entry at the far
right of the tab bar, never a main tab: **📸 Screenshot** (`screenshot.ts`, `csv-runner.ts`,
`skip-list.ts`, `report.ts`, `tools/screenshot-csv.ts` + `npm run screenshot:csv`,
`report-viewer.html` moved back — CSV mode, skip list and the report viewer included),
**🧪 Test Runner** (`tools/modules/test-runner.ts`, `tools/gui-reporter.js`,
`tests/test-runner-review.spec.ts` moved back) and **🔍 Accessibility** (`accessibility.ts` never
left). Local storefront QA — still outside the SemantIQ proposal.

**Still in `tools/`, on purpose**

- `tools/modules/accessibility.ts` + `site-verdict.ts`: the MCP index run's opt-in storefront
  probe (`probeStorefronts`) confirms "store down" before a Store Unavailable move.
- `tools/modules/tr-diagnose.ts`: the storefront Playwright suites (`tests/sanity.spec.ts`,
  `tests/shopping-agent.spec.ts`) still use it; `npm test` is unchanged.

**Restore one:** `git mv` it back, re-add its import, `create*Module()` and route line in
`tools/hub-server.ts`, its `ns` line in the hub's SSE dispatch, and its tab. The hub page as it
was before the archive is `tools/public/hub.html` at the parent of the archiving commit.
