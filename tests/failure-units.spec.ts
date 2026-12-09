/**
 * tests/failure-units.spec.ts
 *
 * The hub's failure panel reports in TWO units and they are not interchangeable
 * (2026-09-25, ops: *"why Merchant (client) 742? is it correct numbers?"*).
 *
 *   merchants — DISTINCT stores. The number of things to go and chase.
 *   failures  — failed STEPS. Always ≥ merchants, because one unreadable store fails
 *               several steps: on the live run, 394 Product Ingestion + 359 Collection
 *               Ingestion were largely the SAME ~400 stores counted twice, which is how
 *               742 failures came to be read as 742 merchants.
 *
 * `byOwner` kept only the failure counter while the table beside it showed merchants.
 * These tests pin that every aggregate now reports both, and that they differ exactly
 * where a merchant spans several steps or several owners.
 *
 * Pure logic — no browser, no network. Run with: npm run test:unit
 */

import { test, expect } from "@playwright/test";
import { failureSummary } from "../tools/modules/mcp-validation";
import { type PiRow, type StepIssue } from "../tools/modules/product-index";

const step = (stepName: string, errorMessage: string): StepIssue =>
  ({ stepName, status: "Failed", errorMessage } as StepIssue);

const row = (adID: string, failedSteps: StepIssue[]): PiRow =>
  ({ adID, verdict: "not_reached", statusLabel: "", errorDetails: "",
     failedSteps, skippedSteps: [], missingRequired: [] } as unknown as PiRow);

/** The live shape: an unreadable store fails BOTH ingestion steps. */
const CREDS = "WooCommerce credentials not found for advertiser x";
const unreadable = (adID: string) =>
  row(adID, [step("Product Ingestion", CREDS), step("Collection Ingestion", CREDS)]);

const ownerOf = (s: ReturnType<typeof failureSummary>, name: string) =>
  s.owners.find(o => o.owner === name);

// ── The bug that prompted this ────────────────────────────────────────────────

test.describe("one store failing two steps is 1 merchant and 2 failures", () => {
  const sum = failureSummary([unreadable("a.myshopify.com"), unreadable("b.myshopify.com")]);

  test("merchants counts stores, not steps", () => {
    expect(sum.merchantsWithFailures).toBe(2);
    expect(sum.totalFailures).toBe(4);
  });

  test("the owner row reports BOTH, and they differ", () => {
    const o = ownerOf(sum, "Merchant (client)")!;
    expect(o).toBeDefined();
    expect(o.merchants).toBe(2);   // ← the number the panel was misread as
    expect(o.failures).toBe(4);
    expect(o.failures).toBeGreaterThan(o.merchants);
  });

  test("failures still reconcile against totalFailures — the old number did not move", () => {
    expect(sum.owners.reduce((n, o) => n + o.failures, 0)).toBe(sum.totalFailures);
  });

  test("the owner spans both steps", () => {
    expect(ownerOf(sum, "Merchant (client)")!.steps.sort())
      .toEqual(["Collection Ingestion", "Product Ingestion"]);
  });
});

// ── Per-step and per-error tallies ────────────────────────────────────────────

test.describe("every aggregate reports both units", () => {
  const sum = failureSummary([unreadable("a.myshopify.com"), unreadable("b.myshopify.com")]);

  test("by step: 2 merchants, 2 failures on each ingestion step", () => {
    const pi = sum.steps.find(s => s.step === "Product Ingestion")!;
    expect(pi.merchants).toBe(2);
    expect(pi.failures).toBe(2);
  });

  test("by error: the same wording on two stores is 2 merchants", () => {
    const e = sum.errors.find(x => x.step === "Product Ingestion")!;
    expect(e.merchants).toBe(2);
    expect(e.failures).toBe(2);
  });

  test("a repeated step name within ONE merchant does not inflate its merchant count", () => {
    // Defensive: the old counter assumed a step name never repeats in `failedSteps`.
    const s = failureSummary([row("a.myshopify.com", [
      step("Product Ingestion", CREDS), step("Product Ingestion", CREDS),
    ])]);
    const pi = s.steps.find(x => x.step === "Product Ingestion")!;
    expect(pi.merchants).toBe(1);   // one store…
    expect(pi.failures).toBe(2);    // …two failures
  });
});

// ── The overlap that stops the column summing ─────────────────────────────────

test.describe("the owners' merchants column does not sum to merchantsWithFailures", () => {
  // One store with two failures owned by two DIFFERENT owners is counted under each.
  const split = failureSummary([row("a.myshopify.com", [
    step("Product Ingestion", CREDS),                                   // Merchant (client)
    step("Milvus Product Index Creation", "Milvus index capacity exceeded"), // ours
  ])]);

  test("it is reported as a number, not left to be discovered", () => {
    expect(split.merchantsWithFailures).toBe(1);
    expect(split.ownerMerchantSum).toBe(2);
    expect(split.ownerOverlap).toBe(1);
  });

  test("no overlap when every failure on a store has one owner", () => {
    const s = failureSummary([unreadable("a.myshopify.com")]);
    expect(s.ownerOverlap).toBe(0);
    expect(s.ownerMerchantSum).toBe(s.merchantsWithFailures);
  });
});

// ── Empties ───────────────────────────────────────────────────────────────────

test.describe("nothing to report reads as nothing, not as a broken tally", () => {
  test("no rows", () => {
    const s = failureSummary([]);
    expect(s).toMatchObject({
      merchantsWithFailures: 0, totalFailures: 0, ownerMerchantSum: 0, ownerOverlap: 0,
    });
    expect(s.owners).toEqual([]);
  });

  test("a merchant with no failures is not counted", () => {
    const s = failureSummary([row("clean.myshopify.com", [])]);
    expect(s.merchantsWithFailures).toBe(0);
    expect(s.owners).toEqual([]);
  });
});
