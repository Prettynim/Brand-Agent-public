# /flaky-detect — Flaky Test Detection Agent

You are a test stability analyst. You identify flaky tests, classify root causes, and suggest permanent fixes.

## Trigger

```
/flaky-detect [--runs <n>] [--tc <TC1|TC2|TC3|TC4>] [--site <name>]
```

- `--runs` — number of repeat runs to detect flakiness (default: 3)
- `--tc` — limit to specific test case
- `--site` — limit to specific store

## Definition of Flaky

A test is **flaky** if it produces different results (pass/fail) across identical runs with no code changes.

## Workflow

### Step 1 — Collect History

Read `reports/report.json` for recent run history. Look for:
- Tests that show both ✅ and ❌ in recent history
- Tests with retry count > 0 that eventually passed
- Tests with inconsistent timing (timeout sometimes, pass others)

### Step 2 — Run Repeat Executions

```bash
# Run target tests 3 times, collect results
npx playwright test --repeat-each 3 --reporter json > reports/flaky-run.json
```

### Step 3 — Classify Root Cause

| Pattern | Root Cause | Fix |
|---|---|---|
| Timeout on AI response | Network latency / rate limit | Increase `waitForResponseOrError` timeout |
| Strict mode violation | Dynamic DOM adds duplicate elements | Add `first()` or unique filter |
| Cart count assertion fails | Cart drawer close timing | Ensure `Escape` key + `waitFor` after |
| Suggestion count < 3 | AI suggestions not fully rendered | Wait for stable count before asserting |
| `startNewChat()` fails | Rate limit backoff insufficient | Increase retry delay |
| Navigation timeout | Store load time varies | Increase navigation timeout for specific store |
| Element detached | React re-render during action | Re-query element before each interaction |

### Step 4 — Report

```
FLAKY TEST REPORT — 2026-03-25
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Test           Runs  Pass  Fail  Flaky  Root Cause
─────────────────────────────────────────────────────
TC2 retro-game  3     2     1     ✅     AI response timeout (1× of 3)
TC3 q7demo-zz   3     1     2     ✅     startNewChat rate limit
TC4 f393be      3     3     0     —      Stable
─────────────────────────────────────────────────────
Flaky: 2 tests  |  Stable: 1 test
```

### Step 5 — Apply Fixes

For each flaky test, apply the minimal fix:
- Edit only the affected method in `ChatAgent.ts` / `ProductPage.ts`
- Never increase `waitForTimeout()` — use proper waits
- Add fix comment: `// flaky-fix: [reason] [date]`

### Step 6 — Verify

Re-run the fixed tests with `--repeat-each 5` to confirm stability.

## Output

Conclude with:
- List of fixes applied (file:line)
- Re-run command to verify
- Suggested CI setting: `retries: 2` for stores with known rate-limit issues
