# Run Tests

Run the Brand Agent automation suite with optional filters.

## Usage
```
/run-tests [store-name] [tc-number] [--headed] [--browser chrome|firefox|webkit|mobile]
```

## Examples
- `/run-tests` — run all stores, all TCs
- `/run-tests "Retro Game"` — run only the Retro Game store
- `/run-tests "" TC2` — run TC2 across all stores
- `/run-tests "Retro Game" TC3 --headed` — run one store/TC headed

## Instructions

When the user runs this skill, do the following:

1. Parse arguments to determine:
   - `store`: optional store name filter (partial match OK)
   - `tc`: optional TC filter (e.g., `TC2`, `S1`)
   - `--headed`: visible browser
   - `--browser`: project name (`Chrome`, `Firefox`, `WebKit`, `Mobile Chrome`)

2. Build the `npx playwright test` command:
   - Store filter: `--grep "[store-name]"`
   - TC filter: `--grep "TC2"`
   - Combined: `--grep "store.*TC2"`
   - Headed: `--headed`
   - Browser: `--project=Chrome`

3. Run the command.

4. After the run:
   - Report pass/fail counts per store
   - List failed TCs with error summary
   - Suggest `/debug-test` for failures, `/hub` to run via GUI

## npm shortcuts

```bash
npm test                   # Full suite (all sites, TC1–TC6)
npm run test:sanity        # Smoke tests (S1–S6)
npm run test:shopping      # Shopping flow (TC1–TC6)
npm run test:chrome        # Chromium only
npm run test:headed        # Headed browser
npm run test:mobile        # Mobile Chrome viewport
npm run test:presence      # Chat widget presence check
npm run test:accessibility # Site accessibility spec
```

## Spec files

| Spec | What it tests |
|------|---------------|
| `tests/shopping-agent.spec.ts` | TC1–TC6 — open chat, add to cart, carousel, card / image checks, mobile widget (serial per site) |
| `tests/sanity.spec.ts` | S1–S6 — site open, suggestions, add to cart, card integrity, cart count, reply language (independent) |
| `tests/screenshot-fallback.spec.ts` | API-first capture + Playwright manual fallback |
| `tests/chat-presence.spec.ts` | Widget presence gate only |
| `tests/site-accessibility.spec.ts` | Single-site accessibility check |
| `tests/merchant-accessibility.spec.ts` | Bulk merchant accessibility scan |

## Sites

Sites are loaded from `test-data/sites.json`. Use `/add-store` to add new ones.
For GUI-based test execution, use `/hub` (🧪 Test Runner tab).

$ARGUMENTS
