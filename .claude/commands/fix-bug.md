# Bug Fix Agent

Diagnose and fix a bug in the Brand Agent framework (page objects, helpers, hub modules, or test logic).

## Usage
```
/fix-bug [description or file]
```

## Examples
- `/fix-bug` — fix the most recent test failure automatically
- `/fix-bug "openChat times out on Firefox"` — fix a described symptom
- `/fix-bug src/pages/ChatAgent.ts` — review and fix a specific file
- `/fix-bug "manual screenshot not showing image in hub"` — fix a hub issue

## Instructions

When the user runs this skill, do the following:

### 1. Understand the bug

- **No args**: read `reports/report.json`, find the most recent failure, extract error + stack trace.
- **Description**: search the codebase for related code using the description as keywords.
- **File path**: read that file directly and look for issues.

### 2. Read the failing code

- Read the exact file and line from the stack trace.
- Read surrounding context (±30 lines) to understand intent.
- Read related page objects, helpers, or hub module files.

### 3. Identify root cause

| Category | Examples |
|----------|---------|
| **Selector mismatch** | Wrong role, aria-label, or iframe title; site updated its DOM |
| **Timing / race condition** | Missing `waitFor`, action before element is interactive |
| **Wrong frame context** | Locator scoped to page when widget is in iframe, or vice versa |
| **Logic error** | Off-by-one, wrong index, broken regex, incorrect boolean |
| **Unhandled edge case** | Null value, empty array, missing optional element |
| **Config / env issue** | Wrong URL param, missing env var, timeout too short |
| **Hub SSE mismatch** | Event `kind` from `gui-reporter.js` doesn't match what `hub.html` expects |
| **Hub state bug** | Module state (results array, running flag) not reset correctly between runs |

### 4. Implement the fix

- Edit only the broken code — do not refactor unrelated areas.
- Preserve existing method signatures and return types.
- Add a brief comment only if the fix is non-obvious.
- Verify TypeScript compiles:
  ```bash
  npx tsc --project tools/tsconfig.json --noEmit   # hub modules
  npx tsc --noEmit                                   # test framework
  ```

### 5. Summarize

Report:
- Root cause (one sentence)
- File(s) changed and what changed
- Command to verify the fix:
  ```bash
  npx playwright test --grep "<test>" --project=Chrome --headed
  ```

## Key files

| File | Purpose |
|------|---------|
| `src/pages/ChatAgent.ts` | `openChat`, `detectChatContext`, `findEntrypointWithFallback` |
| `src/pages/ProductPage.ts` | `addToCartByPosition`, `verifyCartCount` |
| `src/pages/BasePage.ts` | Navigation, click, waitForElement utilities |
| `src/helpers/Logger.ts` | Namespaced console logger |
| `src/helpers/DebugHelper.ts` | Screenshot + error report on failure |
| `src/helpers/ScreenshotApi.ts` | Azure Function HTTP client |
| `tests/shopping-agent.spec.ts` | TC1–TC6 full flow |
| `tests/sanity.spec.ts` | S1–S6 smoke tests |
| `tests/screenshot-fallback.spec.ts` | API-first + Playwright fallback |
| `tools/hub-server.ts` | Hub entry point |
| `tools/modules/screenshot.ts` | Screenshot module (ss) |
| `tools/modules/test-runner.ts` | Test runner module (tr) |
| `tools/modules/accessibility.ts` | Accessibility module (ac) |
| `tools/modules/shared.ts` | Shared utilities |
| `tools/gui-reporter.js` | Playwright reporter (PW_EVENT events) |
| `tools/public/hub.html` | Hub UI (SSE handlers, card rendering) |
| `reports/report.json` | Test report |
| `playwright.config.ts` | Timeouts, browsers, reporters |

$ARGUMENTS
