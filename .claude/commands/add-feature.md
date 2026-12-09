# Feature Developer

Plan and implement a new feature in the Brand Agent framework.

## Usage
```
/add-feature <description>
```

## Examples
- `/add-feature "Add keyboard navigation test for chat suggestions"`
- `/add-feature "Support multi-tab cart verification"`
- `/add-feature "Add retry logic to addToCartByPosition"`
- `/add-feature "Add a new tab to the hub for X"`

## Instructions

When the user runs this skill, do the following:

### 1. Clarify scope

Parse the description and identify:
- **Target layer**: test spec, page object, helper, hub module, or config
- **Dependencies**: which existing methods/classes will be used or extended
- **Output**: new methods, assertions, test cases, or hub routes

If ambiguous, ask one focused clarifying question before proceeding.

### 2. Read existing code

Before writing anything:
- Read relevant page objects in `src/pages/` or hub modules in `tools/modules/`
- Read related test files in `tests/`
- Check `OPERATING-RULES.md` for architecture rules and naming conventions

### 3. Plan the implementation

Outline changes in order:
1. New method(s) to add (page object, helper, or hub module)
2. New test steps or test cases (if applicable)
3. Any config, route, or HTML UI changes

Confirm with the user before coding if non-trivial.

### 4. Implement

Follow these conventions:

**Test framework:**
- Page object methods → correct class (`ChatAgent`, `ProductPage`, `BasePage`)
- Log actions with `this.log.info(...)` at start of each method
- New test cases → `safe()` wrapper, `test.step()` for sub-steps
- Naming: `camelCase` methods, `TC<N>` or `S<N>` for test identifiers

**Hub modules:**
- New tool logic → create `tools/modules/<name>.ts` with a factory function
- Export a `handleRoute(method, pathname, req, res)` function
- Import `BroadcastFn`, `stripAnsi`, `readBody`, `jsonRes` from `tools/modules/shared.ts`
- Wire new module into `tools/hub-server.ts` with a prefix `/xx/*`
- SSE events → broadcast with a new `ns` value

### 5. Verify

```bash
npx tsc --project tools/tsconfig.json --noEmit   # check hub modules
npx tsc --noEmit                                   # check test framework

# Run the specific new test
npx playwright test --grep "<test name>" --project=Chrome --headed
```

### 6. Update OPERATING-RULES.md

- New public page object method → append to the API table
- New hub module → add to the hub architecture section of OPERATING-RULES.md (Merchant Issue Detection hub)
- New npm script → add to the Commands section

## Architecture reference

```
src/pages/
  BasePage.ts      ← navigate, click, waitForElement, screenshot utilities
  ChatAgent.ts     ← openChat, detectChatContext, suggestions, startNewChat
  ProductPage.ts   ← addToCartByPosition, verifyCartCount, carousel
src/helpers/
  Logger.ts        ← namespaced console logging
  DebugHelper.ts   ← screenshot + error report on failure
  ScreenshotApi.ts ← Azure Function HTTP client

tools/hub-server.ts           ← entry point (port 3336)
tools/modules/shared.ts       ← BroadcastFn, stripAnsi, readBody, jsonRes
tools/modules/screenshot.ts   ← /ss/* routes
tools/modules/test-runner.ts  ← /tr/* routes
tools/modules/accessibility.ts ← /ac/* routes
tools/public/hub.html         ← single-page UI (4 tabs)
tools/gui-reporter.js         ← Playwright reporter emitting PW_EVENT:{json}

tests/
  shopping-agent.spec.ts      ← TC1–TC6
  sanity.spec.ts              ← S1–S6
  screenshot-fallback.spec.ts ← API-first + manual fallback
```

$ARGUMENTS
