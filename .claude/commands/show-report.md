# Show Report

Open the latest test run report.

## Usage
```
/show-report [json|html|table]
```

- `/show-report` — open HTML report in browser (default)
- `/show-report json` — print summary from reports/report.json
- `/show-report table` — print a pass/fail table by store and TC

## Instructions

When the user runs this skill, do the following:

1. **Default (html):** Run `npm run report` to open the HTML report in the browser.

2. **json mode:**
   - Read `reports/report.json`
   - Parse and summarize:
     - Total: passed / failed / skipped
     - Duration
     - Failed tests: list with store name, TC number, and first error line

3. **table mode:**
   - Read `reports/report.json`
   - Build a markdown table grouped by store:

   | Store               | TC1 | TC2 | TC3 | TC4 |
   |---------------------|-----|-----|-----|-----|
   | Retro Game and Setup | ✅  | ✅  | ❌  | ⏸  |
   | q7demo-zz           | ✅  | ✅  | ✅  | ✅  |

   Status icons:
   - ✅ passed
   - ❌ failed
   - ⏸ skipped
   - 🔄 flaky (passed on retry)

4. If `reports/report.json` does not exist, tell the user to run `npm test` first.

$ARGUMENTS
