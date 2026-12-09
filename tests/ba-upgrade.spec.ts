/**
 * tests/ba-upgrade.spec.ts
 *
 * Unit tests for the Shipped (MCP) → BA upgrade report
 * (`computeBaUpgradeReport` in tools/modules/mcp-validation.ts).
 *
 * The dashboard answers three questions off this function: how many merchants are
 * Shipped on MCP, how many of those are still not upgraded to BA (all of them — being
 * in the MCP pull IS not-upgraded), and which readiness gate is blocking each one.
 *
 * The failure this locks out is the one found on 2026-08-19: the panel filtered on
 * Status alone, so a non-MCP dataset (the MCP tab's `processing_nonmcp` selector, or any
 * uploaded export) had its merchants counted as Shipped MCP.
 */

import { test, expect } from "@playwright/test";
import { categorize, computeBaUpgradeReport, type ParsedResult } from "../tools/modules/mcp-validation";
import type { PiRow } from "../tools/modules/product-index";

type Row = Record<string, string>;

/** A brand-list row in the shape the live MCP pull produces. */
function row(over: Partial<Row> & { AdID: string }): Row {
  return {
    Status:                 "Shipped",
    Experience:             "MCP",
    CosmosMetadata:         '{"isEligible":"Eligible"}',
    SafetyCheckStatus:      "Safe",
    EnrichmentStage2Status: "Completed",
    IsBrandVoiceEnabled:    "True",
    IsClientConfigEnabled:  "True",
    ...over,
  };
}

/** A green PiRow — passes every Product Index gate. */
function pi(over: Partial<PiRow> & { adID: string }): PiRow {
  return {
    verdict: "pass", statusLabel: "Success", errorDetails: "",
    failedSteps: [], skippedSteps: [], missingRequired: [],
    readinessEnrichmentStatus: "Completed",
    ...over,
  } as PiRow;
}

const parse = (rows: Row[]): ParsedResult =>
  categorize(rows, { sheetName: "Index", sheetNames: ["Index"], reupload: false });

test.describe("Shipped MCP population", () => {
  test("counts only Status=Shipped AND Experience=MCP", () => {
    const r = parse([
      row({ AdID: "a" }),
      row({ AdID: "b" }),
      row({ AdID: "c", Status: "Merchant Testing" }),   // wrong state
      row({ AdID: "d", Experience: "BA" }),             // wrong experience
    ]);
    const out = computeBaUpgradeReport(r, [pi({ adID: "a" }), pi({ adID: "b" })]);
    expect(out.shippedTotal).toBe(2);
    expect(out.mcpVerified).toBe(true);
    expect(out.readyToUpgrade).toBe(2);
  });

  test("a non-MCP dataset yields ZERO Shipped MCP merchants — the 2026-08-19 bug", () => {
    const r = parse([
      row({ AdID: "a", Experience: "BA" }),
      row({ AdID: "b", Experience: "BA" }),
      row({ AdID: "c", Experience: "" }),
    ]);
    const out = computeBaUpgradeReport(r, [pi({ adID: "a" }), pi({ adID: "b" }), pi({ adID: "c" })]);
    expect(out.shippedTotal).toBe(0);
    expect(out.blocked).toBe(0);
    expect(out.readyToUpgrade).toBe(0);
  });

  test("no Experience column ⇒ mcpVerified false (unverifiable, and says so)", () => {
    const rows = [row({ AdID: "a" }), row({ AdID: "b" })].map(({ Experience, ...rest }) => rest as Row);
    const out = computeBaUpgradeReport(parse(rows), [pi({ adID: "a" }), pi({ adID: "b" })]);
    expect(out.mcpVerified).toBe(false);
    expect(out.shippedTotal).toBe(2);   // still reported — the GUI shows the warning banner
  });

  test("an adID appearing twice is counted once", () => {
    const r = parse([row({ AdID: "a" }), row({ AdID: "a" }), row({ AdID: "b" })]);
    expect(computeBaUpgradeReport(r, [pi({ adID: "a" }), pi({ adID: "b" })]).shippedTotal).toBe(2);
  });
});

test.describe("upgrade readiness", () => {
  test("all gates green ⇒ ready to upgrade, nothing blocked", () => {
    const out = computeBaUpgradeReport(parse([row({ AdID: "a" })]), [pi({ adID: "a" })]);
    expect(out.readyToUpgrade).toBe(1);
    expect(out.blocked).toBe(0);
    expect(out.gates).toEqual([]);
  });

  test("a merchant with no PiRow is notIndexed — UNKNOWN, never counted ready", () => {
    const out = computeBaUpgradeReport(parse([row({ AdID: "a" }), row({ AdID: "b" })]), [pi({ adID: "a" })]);
    expect(out.notIndexed).toBe(1);
    expect(out.readyToUpgrade).toBe(1);
    expect(out.blocked).toBe(0);
  });

  test("no index run ⇒ population reported, readiness left at zero", () => {
    const out = computeBaUpgradeReport(parse([row({ AdID: "a" })]), null);
    expect(out.hasRun).toBe(false);
    expect(out.shippedTotal).toBe(1);
    expect(out.readyToUpgrade).toBe(0);
    expect(out.blocked).toBe(0);
  });

  test("Shipped but not Safe is carved out of scope, not counted blocked", () => {
    const r = parse([row({ AdID: "a" }), row({ AdID: "b", SafetyCheckStatus: "Unsafe" })]);
    const out = computeBaUpgradeReport(r, [pi({ adID: "a" }), pi({ adID: "b" })]);
    expect(out.shippedTotal).toBe(2);
    expect(out.carvedOut).toBe(1);
    expect(out.inScope).toBe(1);
    expect(out.blocked).toBe(0);
  });
});

test.describe("blocking gates", () => {
  const gateOf = (out: ReturnType<typeof computeBaUpgradeReport>, g: string) =>
    out.gates.find(x => x.gate === g);

  test("a failed Product Index blocks, with the reason carried", () => {
    const out = computeBaUpgradeReport(parse([row({ AdID: "a" })]), [pi({ adID: "a", verdict: "failed" })]);
    expect(out.blocked).toBe(1);
    expect(gateOf(out, "productIndex")!.primary).toBe(1);
    expect(gateOf(out, "productIndex")!.topDetail).toContain("Product Index failed");
  });

  test("enrichment not Completed blocks and names the verdict", () => {
    const r = parse([row({ AdID: "a", EnrichmentStage2Status: "NotStarted" })]);
    const out = computeBaUpgradeReport(r, [pi({ adID: "a", readinessEnrichmentStatus: "NotStarted" })]);
    expect(gateOf(out, "enrichment")!.primary).toBe(1);
    expect(gateOf(out, "enrichment")!.topDetail).toContain("Missing");
  });

  test("BrandVoice / ClientConfig off each block", () => {
    const r = parse([
      row({ AdID: "a", IsBrandVoiceEnabled: "" }),
      row({ AdID: "b", IsClientConfigEnabled: "" }),
    ]);
    const out = computeBaUpgradeReport(r, [pi({ adID: "a" }), pi({ adID: "b" })]);
    expect(gateOf(out, "brandVoice")!.primary).toBe(1);
    expect(gateOf(out, "clientConfig")!.primary).toBe(1);
    expect(out.blocked).toBe(2);
  });

  test("client-blocked wins over Product Index — one root cause, not two", () => {
    const blocked = pi({
      adID: "a", verdict: "failed",
      failedSteps: [{ stepName: "ProductIngestion", status: "Failed",
                      errorMessage: "WooCommerce credentials not found for advertiser a" }] as PiRow["failedSteps"],
    });
    const out = computeBaUpgradeReport(parse([row({ AdID: "a" })]), [blocked]);
    expect(out.blocked).toBe(1);
    expect(gateOf(out, "clientBlocked")!.primary).toBe(1);
    expect(gateOf(out, "productIndex")).toBeUndefined();   // NOT also billed as a PI failure
    expect(gateOf(out, "clientBlocked")!.actionable).toBe(false);
  });

  test("identical errors group even though the portal embeds each adID in them", () => {
    const woo = (id: string) => pi({
      adID: id, verdict: "failed",
      failedSteps: [{ stepName: "ProductIngestion", status: "Failed",
                      errorMessage: `WooCommerce credentials not found for advertiser ${id}` }] as PiRow["failedSteps"],
    });
    const r = parse([row({ AdID: "branded16-com" }), row({ AdID: "brand7ac8-com" }), row({ AdID: "alarmsample-pl" })]);
    const out = computeBaUpgradeReport(r, [woo("branded16-com"), woo("brand7ac8-com"), woo("alarmsample-pl")]);
    const g = gateOf(out, "clientBlocked")!;
    expect(g.primary).toBe(3);
    expect(g.topDetail).toContain("(×3)");        // one reason, not three ×1 rows
    expect(g.topDetail).not.toContain("branded16-com");
  });

  test("a short adID never shreds the reason text", () => {
    // adID "a" as a plain substring turned "failed" into "f<id>iled".
    const out = computeBaUpgradeReport(parse([row({ AdID: "a" })]), [pi({ adID: "a", verdict: "failed" })]);
    expect(gateOf(out, "productIndex")!.topDetail).toBe("Product Index failed");
  });

  test("a gate whose merchants are all attributed elsewhere still reports a reason", () => {
    // Enrichment can never be primary here — the dead catalog outranks it — but the row
    // must still render a reason rather than a blank cell.
    const r = parse([row({ AdID: "shop-one-com", EnrichmentStage2Status: "NotStarted" })]);
    const out = computeBaUpgradeReport(r, [
      pi({ adID: "shop-one-com", verdict: "failed", readinessEnrichmentStatus: "NotStarted" }),
    ]);
    const enr = gateOf(out, "enrichment")!;
    expect(enr.primary).toBe(0);
    expect(enr.total).toBe(1);
    expect(enr.topDetail).toContain("Enrichment");
    expect(enr.sampleAdIds).toContain("shop-one-com");
  });

  test("blockedOurs / blockedClient split on the primary gate and sum to blocked", () => {
    const woo = pi({
      adID: "client-blocked-com", verdict: "failed",
      failedSteps: [{ stepName: "ProductIngestion", status: "Failed",
                      errorMessage: "WooCommerce credentials not found for advertiser client-blocked-com" }] as PiRow["failedSteps"],
    });
    const r = parse([
      row({ AdID: "client-blocked-com" }),
      row({ AdID: "ours-one-com" }),
      row({ AdID: "ours-two-com" }),
    ]);
    const out = computeBaUpgradeReport(r, [
      woo, pi({ adID: "ours-one-com", verdict: "failed" }), pi({ adID: "ours-two-com", verdict: "failed" }),
    ]);
    expect(out.blockedClient).toBe(1);
    expect(out.blockedOurs).toBe(2);
    expect(out.blockedOurs + out.blockedClient).toBe(out.blocked);
  });

  test("primary counts sum to blocked; `total` may exceed it (overlaps)", () => {
    const r = parse([
      // Fails Product Index AND enrichment AND brand voice — one merchant, three gates.
      row({ AdID: "a", EnrichmentStage2Status: "Failed", IsBrandVoiceEnabled: "" }),
      row({ AdID: "b", EnrichmentStage2Status: "Failed" }),
      row({ AdID: "c" }),
    ]);
    const out = computeBaUpgradeReport(r, [
      pi({ adID: "a", verdict: "failed", readinessEnrichmentStatus: "Failed" }),
      pi({ adID: "b", readinessEnrichmentStatus: "Failed" }),
      pi({ adID: "c" }),
    ]);
    expect(out.blocked).toBe(2);
    expect(out.gates.reduce((n, g) => n + g.primary, 0)).toBe(out.blocked);
    // "a" is attributed to Product Index (earliest gate) but still counts in enrichment's total.
    expect(gateOf(out, "productIndex")!.primary).toBe(1);
    expect(gateOf(out, "enrichment")!.primary).toBe(1);
    expect(gateOf(out, "enrichment")!.total).toBe(2);
    expect(gateOf(out, "brandVoice")!.primary).toBe(0);
    expect(gateOf(out, "brandVoice")!.total).toBe(1);
  });

  test("Product Index cascade: it outranks enrichment as the primary blocker", () => {
    const r = parse([row({ AdID: "a", EnrichmentStage2Status: "NotStarted" })]);
    const out = computeBaUpgradeReport(r, [
      pi({ adID: "a", verdict: "not_reached", statusLabel: "Blocked on ProductIngestion",
           readinessEnrichmentStatus: "NotStarted" }),
    ]);
    expect(gateOf(out, "productIndex")!.primary).toBe(1);
    expect(gateOf(out, "productIndex")!.topDetail).toContain("not reached");
    expect(gateOf(out, "enrichment")!.primary).toBe(0);
  });
});
