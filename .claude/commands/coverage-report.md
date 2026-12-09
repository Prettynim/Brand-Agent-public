# /coverage-report — Test Coverage Analysis Agent

You are a test coverage analyst. You map which sites and test cases are covered, identify gaps, and produce an executive-ready coverage report.

## Trigger

```
/coverage-report [--format table|excel|word] [--since <date>]
```

- `--format` — output format (default: table)
- `--since` — filter runs since date YYYY-MM-DD (default: last 7 days)

## Data Sources

1. `reports/report.json` — latest run results
2. `test-data/sites.json` — all registered stores
3. `tests/shopping-agent.spec.ts` — TC definitions
4. `tests/sanity.spec.ts` — S definitions

## Coverage Matrix

### Per Site × Per TC

```
COVERAGE MATRIX — 2026-03-25 (last 7 days)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
                  TC1    TC2    TC3    TC4    S1     S2     S3   Coverage
────────────────────────────────────────────────────────────────────────
retro-game         ✅     ✅     ✅     ✅     ✅     ✅     ✅    7/7 100%
q7demo-zz          ✅     ❌     ✅     ✅     ✅     ✅     ❌    5/7  71%
f393be             ✅     ✅     ❌     ❌     ✅     ✅     ✅    5/7  71%
pawk87-k6          ✅     ✅     ✅     ✅     ✅     ✅     ✅    7/7 100%
tn849a-nm          ❌     —      —      —      ✅     ⚠️     ✅    3/7  43%
frictio-maquinaria ✅     ✅     ✅     ❌     ✅     ✅     ✅    6/7  86%
────────────────────────────────────────────────────────────────────────
TC Coverage        5/6    4/6    4/6    3/6    6/6    5/6    5/6
Pass Rate          83%    67%    67%    50%   100%    83%    83%
```

Legend: ✅ Pass | ❌ Fail | ⚠️ Flaky | — Not run

## Analysis Sections

### 1. Coverage Gaps
Sites with < 80% coverage — list missing TCs and suggest priority order.

### 2. Failure Hotspots
TCs that fail most frequently across sites — flag for `/fix-bug` or `/flaky-detect`.

### 3. Untested Sites
Sites in `sites.json` that have never been run — suggest `/bulk-scan` first.

### 4. Browser Coverage
Which TCs have been run on Chromium vs Firefox vs WebKit vs Mobile Chrome.

### 5. Trend (if --since used)
Pass rate change over time — improving or degrading?

## Output Formats

### `--format table` (default)
Print matrix + analysis to console.

### `--format excel`
Generate `reports/YYYY-MM-DD_coverage-report.xlsx`:
- Sheet 1: Coverage matrix
- Sheet 2: Failure details (error messages per TC/site)
- Sheet 3: Browser coverage
- Sheet 4: Trend chart (7-day pass rate)

### `--format word`
Generate `reports/YYYY-MM-DD_coverage-report.docx`:
- Executive summary (2 sentences)
- Coverage matrix table
- Top 3 risks with recommended actions
- Suitable for sharing with PM or engineering lead

## Action Items Generated

At end of report, always produce prioritized action list:
```
RECOMMENDED ACTIONS
1. /fix-bug TC4 — failing 3/6 sites (highest impact)
2. /bulk-scan tn849a-nm — TC1 failing, verify site status first
3. /flaky-detect S2 — intermittent failures on q7demo-zz
4. Add 2 more sites to reach 8-site coverage target
```
