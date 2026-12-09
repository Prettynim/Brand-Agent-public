import { defineConfig, devices } from "@playwright/test";
import dotenv from "dotenv";

dotenv.config({ quiet: true });

export default defineConfig({
  testDir: "./tests",
  outputDir: "./test-results",

  timeout:  process.env.FAST ? 90_000 : 120_000,
  expect:  { timeout: 10_000 },
  retries:   process.env.FAST ? 0 : 1,

  // Each browser project runs on its own worker in parallel.
  // test.describe.serial() keeps TC1→TC5 ordered within each project.
  workers: process.env.PRESENCE ? 5 : 4,
  fullyParallel: false,

  reporter: [
    ["html", { open: "never", outputFolder: "reports/html" }],
    ["json", { outputFile: "reports/report.json" }],
    ["./table-reporter.ts"],
  ],

  use: {
    baseURL: process.env.BASE_URL || "https://brandf3f3.com",
    screenshot: "on",
    trace: "on-first-retry",
    video: "retain-on-failure",
    actionTimeout: 10_000,
    navigationTimeout: 30_000,
    headless: true,
  },

  projects: [
    // ── Unit ─────────────────────────────────────────────────────────────────
    // Pure-logic specs — no browser, no network. Run with: --project=unit
    {
      name: "unit",
      testMatch: ["**/site-verdict.spec.ts", "**/ba-upgrade.spec.ts", "**/tr-diagnose.spec.ts", "**/test-runner-review.spec.ts", "**/test-failed-variations.spec.ts", "**/missing-steps.spec.ts", "**/verify.spec.ts", "**/enrichment-blocker.spec.ts", "**/step-gaps.spec.ts", "**/email-adids.spec.ts", "**/merchant-ingest.spec.ts", "**/error-catalog.spec.ts", "**/retrigger-policy.spec.ts", "**/safety-cleared.spec.ts", "**/xlsx-cell-limit.spec.ts", "**/echoed-response.spec.ts", "**/onboarding-complete.spec.ts", "**/export-scope.spec.ts", "**/enrichment-skipped.spec.ts", "**/state-reversions.spec.ts", "**/merchant-ingest-all-states.spec.ts", "**/no-products-ingest.spec.ts", "**/clarity-project-gap.spec.ts", "**/focus-columns.spec.ts", "**/test-failed-js-disabled.spec.ts", "**/missing-except-enrichment.spec.ts", "**/step-candidates.spec.ts", "**/daily-triage.spec.ts", "**/storefront-probe.spec.ts", "**/failure-units.spec.ts", "**/nonmcp-datasets.spec.ts", "**/mf-merchant-testing.spec.ts", "**/state-compare.spec.ts", "**/split-roster-merge.spec.ts", "**/email-ledger.spec.ts", "**/retrigger-outcomes.spec.ts", "**/enrichment-not-started.spec.ts", "**/issue-tracker.spec.ts", "**/bugfixing-mcp.spec.ts", "**/rollout.spec.ts", "**/ui-mismatch.spec.ts", "**/split-runs.spec.ts", "**/webhook-list.spec.ts", "**/webhook-no-config.spec.ts", "**/green-test-not-run.spec.ts", "**/merged-sheets.spec.ts", "**/waitlisted-readiness.spec.ts", "**/run-journal.spec.ts", "**/waitlisted-retrigger.spec.ts", "**/real-unsafe.spec.ts", "**/exclude-wordpress.spec.ts", "**/real-unsafe-repair.spec.ts", "**/block-revert.spec.ts", "**/not-eligible-safe.spec.ts", "**/enrichment-only.spec.ts", "**/test-failed-states.spec.ts", "**/safety-shown.spec.ts", "**/waitlisted-ingestion.spec.ts", "**/rfm-offwaitlist.spec.ts", "**/pending-all.spec.ts", "**/enrichment-skip-check.spec.ts", "**/skip-webhooks.spec.ts", "**/webhook-check.spec.ts", "**/webhook-store-signal.spec.ts"],
      fullyParallel: true,
      retries: 0,
    },
    // Browser-backed but hermetic — fixtures via page.setContent, no network.
    {
      name: "unit-browser",
      testMatch: ["**/site-verdict-browser.spec.ts"],
      use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 720 } },
      fullyParallel: true,
      retries: 0,
    },
    // ── Desktop ──────────────────────────────────────────────────────────────
    {
      name: "Chrome",
      testMatch: ["**/sanity.spec.ts", "**/shopping-agent.spec.ts", "**/chat-presence.spec.ts", "**/screenshot-fallback.spec.ts", "**/site-accessibility.spec.ts", "**/merchant-accessibility.spec.ts"],
      use: {
        ...devices["Desktop Chrome"],
        viewport: { width: 1280, height: 720 },
        launchOptions: { args: ["--incognito"] },
      },
    },
    {
      name: "Firefox",
      testMatch: ["**/sanity.spec.ts", "**/shopping-agent.spec.ts"],
      use: {
        ...devices["Desktop Firefox"],
        viewport: { width: 1280, height: 720 },
      },
    },
    // ── Mobile ───────────────────────────────────────────────────────────────
    {
      name: "Mobile Chrome",
      testMatch: ["**/sanity.spec.ts", "**/shopping-agent.spec.ts"],
      use: {
        ...devices["Pixel 7"],
        launchOptions: { args: ["--incognito"] },
      },
    },
  ],
});
