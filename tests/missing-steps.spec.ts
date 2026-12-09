/**
 * tests/missing-steps.spec.ts
 *
 * Unit tests for the Processing / Merchant Testing work list (2026-08-21):
 *   - which missing steps actually need taking care of,
 *   - whether one was already retriggered and WHEN (so it is not fired every run),
 *   - enrichment: Missing before Live is BY DESIGN, but Failed is tracked in every state.
 *
 * Pure logic — no browser, no network. Run with: npm run test:unit
 */

import { test, expect } from "@playwright/test";
import {
  categorize, missingStepRows, enrichmentFailedRows, stateGroup, enrichmentExpectedMissing,
  type ParsedResult,
} from "../tools/modules/mcp-validation";
import { toStepKey, stepAction, agoLabel, type TriggerHistory } from "../tools/modules/retrigger-guard";
import { parseManualTriggers, type PiRow } from "../tools/modules/product-index";

type Row = Record<string, string>;

const row = (over: Partial<Row> & { AdID: string }): Row => ({
  Status: "Processing", Experience: "MCP", CosmosMetadata: '{"isEligible":"Eligible"}', SafetyCheckStatus: "Safe",
  EnrichmentStage2Status: "", IsBrandVoiceEnabled: "True", IsClientConfigEnabled: "True",
  ...over,
});

const pi = (over: Partial<PiRow> & { adID: string }): PiRow => ({
  verdict: "pass", statusLabel: "Success", errorDetails: "",
  failedSteps: [], skippedSteps: [], missingRequired: [],
  ...over,
} as PiRow);

const parse = (rows: Row[]): ParsedResult =>
  categorize(rows, { sheetName: "Index", sheetNames: ["Index"], reupload: false });

const HOUR = 3600_000;

/** A stub ledger: `{ "adID|StepKey": hoursAgo }`. */
function history(entries: Record<string, number>, count = 1) {
  const mk = (h: number | undefined): TriggerHistory =>
    h === undefined ? { last: "", count: 0, hoursAgo: null }
                    : { last: new Date(Date.now() - h * HOUR).toISOString(), count, hoursAgo: Math.floor(h) };
  return {
    forStep:     (adID: string, stepKey: string) => mk(entries[`${adID}|${stepKey}`]),
    forAction:   (adID: string, action: string)  => mk(entries[`${adID}|${action}`]),
    forMerchant: (adID: string)                  => mk(Object.entries(entries).find(([k]) => k.startsWith(adID + "|"))?.[1]),
    since: new Date(Date.now() - 30 * 24 * HOUR).toISOString(),
    size: Object.keys(entries).length,
  };
}

const rowsFor = (
  states: Record<string, string>,
  missing: Record<string, string[]>,
  hist: Record<string, number> = {},
  cooldown = 6,
) => {
  const parsed = parse(Object.entries(states).map(([AdID, Status]) => row({ AdID, Status })));
  const piRows = Object.entries(missing).map(([adID, missingRequired]) => pi({ adID, missingRequired }));
  return missingStepRows(parsed, piRows, history(hist), cooldown);
};

// ── State grouping ────────────────────────────────────────────────────────────

test.describe("state groups", () => {
  test("Processing is its own group now, not lumped into Other", () => {
    expect(stateGroup("Processing")).toBe("processing");
    expect(stateGroup("Merchant Testing")).toBe("merchant_testing");
    expect(stateGroup("Shipped")).toBe("shipped_flighting");
    expect(stateGroup("Bug Fixing")).toBe("other");
  });

  test("enrichment is only owed once the merchant is live", () => {
    expect(enrichmentExpectedMissing("shipped_flighting")).toBe(false);
    expect(enrichmentExpectedMissing("merchant_testing")).toBe(true);
    expect(enrichmentExpectedMissing("processing")).toBe(true);
    expect(enrichmentExpectedMissing("other")).toBe(true);
  });
});

// ── What needs taking care of ─────────────────────────────────────────────────

test.describe("missing steps — what to trigger", () => {
  test("a never-triggered step is the top of the work list", () => {
    const [m] = rowsFor({ a: "Processing" }, { a: ["ProductIngestion"] });
    expect(m.action).toBe("Yes — never triggered");
    expect(m.stepKey).toBe("ProductIngestion");
    expect(m.expected).toBe(false);
    expect(m.lastTriggered).toBe("");
  });

  test("a step fired inside the cooldown is NOT to be fired again", () => {
    const [m] = rowsFor({ a: "Processing" }, { a: ["ProductIngestion"] }, { "a|ProductIngestion": 2 }, 6);
    expect(m.action).toMatch(/^No — triggered/);
    expect(m.action).toContain("6h step cooldown");
    expect(m.why).toMatch(/still running/);
  });

  test("a step fired long ago and STILL missing comes back onto the list, with its history", () => {
    const [m] = rowsFor({ a: "Processing" }, { a: ["ProductIngestion"] }, { "a|ProductIngestion": 72 }, 6);
    expect(m.action).toMatch(/^Yes — last triggered/);
    expect(m.action).toContain("3d");
    expect(m.triggerCount).toBe(1);
  });

  test("the cooldown boundary is exclusive — exactly at the limit it is fireable again", () => {
    const [m] = rowsFor({ a: "Processing" }, { a: ["ProductIngestion"] }, { "a|ProductIngestion": 6 }, 6);
    expect(m.action).toMatch(/^Yes/);
  });

  test("a step with no valid retrigger key is never posted blind", () => {
    const [m] = rowsFor({ a: "Processing" }, { a: ["Advertiser eligibility check"] });
    expect(m.stepKey).toBe("");
    expect(m.action).toMatch(/not retriggerable/i);
  });

  test("work list is ordered: never-triggered, then retry, then cooling, then by-design", () => {
    const rows = rowsFor(
      { a: "Processing", b: "Processing", c: "Processing", d: "Processing" },
      { a: ["Enrichment"], b: ["ProductIngestion"], c: ["MetadataUpdate"], d: ["EntryPoint"] },
      { "c|MetadataUpdate": 1, "d|EntryPoint": 500 },
      6,
    );
    expect(rows.map(r => r.adID)).toEqual(["b", "d", "c", "a"]);
  });
});

// ── Enrichment before Live ────────────────────────────────────────────────────

test.describe("enrichment before Live", () => {
  test("missing enrichment on Processing is by design — not work", () => {
    const [m] = rowsFor({ a: "Processing" }, { a: ["Enrichment"] });
    expect(m.expected).toBe(true);
    expect(m.action).toBe("No — by design until Live");
    expect(m.why).toContain("does not run until the merchant is Live");
  });

  test("…and on Merchant Testing", () => {
    const [m] = rowsFor({ a: "Merchant Testing" }, { a: ["Enrichment"] });
    expect(m.expected).toBe(true);
  });

  test("but on Shipped it IS work — enrichment is owed there", () => {
    const [m] = rowsFor({ a: "Shipped" }, { a: ["Enrichment"] });
    expect(m.expected).toBe(false);
    expect(m.action).toBe("Yes — never triggered");
  });

  test("the carve-out is enrichment-only — other steps on Processing are still work", () => {
    const rows = rowsFor({ a: "Processing" }, { a: ["Enrichment", "ProductIngestion", "EntryPoint"] });
    expect(rows.filter(r => r.expected).map(r => r.step)).toEqual(["Enrichment"]);
    expect(rows.filter(r => !r.expected).length).toBe(2);
  });
});

// ── Enrichment FAILED is tracked everywhere ───────────────────────────────────

test.describe("enrichment failed", () => {
  const failed = (adID: string, Status: string) => ({
    parsed: parse([row({ AdID: adID, Status, EnrichmentStage2Status: "Failed" })]),
    pi: [pi({ adID, readinessEnrichmentStatus: "Failed" })],
  });

  test("a failure on Processing is reported — a failure is never 'by design'", () => {
    const f = failed("a", "Processing");
    const out = enrichmentFailedRows(f.parsed, f.pi);
    expect(out.map(o => o.adID)).toEqual(["a"]);
    expect(out[0].group).toBe("processing");
  });

  test("a failure on Merchant Testing is reported", () => {
    const f = failed("a", "Merchant Testing");
    expect(enrichmentFailedRows(f.parsed, f.pi)[0].group).toBe("merchant_testing");
  });

  test("a MISSING enrichment is not a failure — it stays off this list", () => {
    const parsed = parse([row({ AdID: "a", Status: "Processing", EnrichmentStage2Status: "" })]);
    expect(enrichmentFailedRows(parsed, [pi({ adID: "a" })])).toEqual([]);
  });

  test("client-blocked merchants stay excluded — they are out of scope everywhere", () => {
    const parsed = parse([row({ AdID: "a", Status: "Processing", EnrichmentStage2Status: "Failed" })]);
    const blocked = pi({
      adID: "a", readinessEnrichmentStatus: "Failed", verdict: "not_reached",
      failedSteps: [{ stepName: "ProductIngestion", status: "Failed", errorMessage: "WooCommerce credentials not found for advertiser a" }],
    });
    expect(enrichmentFailedRows(parsed, [blocked])).toEqual([]);
  });
});

// ── Manual triggers read from the Discussion ──────────────────────────────────

test.describe("manual triggers (Discussion)", () => {
  const disc = (text: string, hoursAgo = 1, user = "someone@example.com") =>
    ({ timestamp: new Date(Date.now() - hoursAgo * HOUR).toISOString(), user, type: "comment", text });

  test('a "triggered manually" post is picked up, with its step', () => {
    const [m] = parseManualTriggers([disc("ProductIngestion triggered manually by ops")]);
    expect(m.step).toBe("ProductIngestion");
    expect(m.user).toContain("@");
  });

  test("prose spelling of the step name still resolves", () => {
    const [m] = parseManualTriggers([disc("Product Ingestion was manually triggered")]);
    expect(m.step).toBe("ProductIngestion");
  });

  test("a post naming no step is kept, not dropped — it is still evidence", () => {
    const [m] = parseManualTriggers([disc("Onboarding triggered manually")]);
    expect(m.step).toBe("");
    expect(m.text).toContain("triggered manually");
  });

  test("unrelated discussion posts are ignored", () => {
    expect(parseManualTriggers([disc("Tests finished: fail (session: abc)")])).toEqual([]);
  });

  test("newest first", () => {
    const out = parseManualTriggers([
      disc("EntryPoint triggered manually", 50),
      disc("MetadataUpdate triggered manually", 2),
    ]);
    expect(out.map(o => o.step)).toEqual(["MetadataUpdate", "EntryPoint"]);
  });

  test("a manual trigger suppresses a step our ledger never saw", () => {
    const parsed = parse([row({ AdID: "a", Status: "Processing" })]);
    const piRows = [pi({
      adID: "a", missingRequired: ["ProductIngestion"],
      manualTriggers: parseManualTriggers([disc("ProductIngestion triggered manually", 1)]),
    })];
    const [m] = missingStepRows(parsed, piRows, history({}), 6);
    expect(m.action).toMatch(/^No — triggered/);
    expect(m.triggerSource).toBe("discussion (manual)");
    expect(m.manualNote).toContain("manual trigger");
  });

  test("the more recent source wins, and is named", () => {
    const parsed = parse([row({ AdID: "a", Status: "Processing" })]);
    // ledger 2h ago, discussion 40h ago → ledger is newer
    const piRows = [pi({
      adID: "a", missingRequired: ["ProductIngestion"],
      manualTriggers: parseManualTriggers([disc("ProductIngestion triggered manually", 40)]),
    })];
    const [m] = missingStepRows(parsed, piRows, history({ "a|ProductIngestion": 2 }), 6);
    expect(m.triggerSource).toBe("hub ledger + discussion (manual)");
    expect(m.action).toMatch(/^No — triggered/);
    expect(m.triggerCount).toBe(2);
  });

  test("an unattributed manual trigger NEVER suppresses a specific step", () => {
    const parsed = parse([row({ AdID: "a", Status: "Processing" })]);
    const piRows = [pi({
      adID: "a", missingRequired: ["ProductIngestion"],
      manualTriggers: parseManualTriggers([disc("Onboarding triggered manually", 1)]),
    })];
    const [m] = missingStepRows(parsed, piRows, history({}), 6);
    expect(m.action).toBe("Yes — never triggered");     // still actionable
    expect(m.merchantNote).toContain("naming no step");  // …but the context is reported
  });

  test("an unread Discussion is stated as such, not reported as a clean slate", () => {
    const parsed = parse([row({ AdID: "a", Status: "Processing" })]);
    const [m] = missingStepRows(parsed, [pi({ adID: "a", missingRequired: ["ProductIngestion"] })], history({}), 6);
    expect(m.action).toBe("Yes — never triggered");
    expect(m.why).toMatch(/Discussion was not read/);
  });

  test("a read-but-empty Discussion says the opposite — both sources clean", () => {
    const parsed = parse([row({ AdID: "a", Status: "Processing" })]);
    const [m] = missingStepRows(parsed, [pi({ adID: "a", missingRequired: ["ProductIngestion"], manualTriggers: [] })], history({}), 6);
    expect(m.why).toMatch(/both clean/);
  });
});

// ── The ledger keys ───────────────────────────────────────────────────────────

test.describe("retrigger ledger keys", () => {
  test("portal step names map to the API's own step keys", () => {
    expect(toStepKey("ProductIngestion (Shopify StoreFront API error)")).toBe("ProductIngestion");
    expect(toStepKey("productingestion")).toBe("ProductIngestion");
    expect(toStepKey("Advertiser eligibility check: NotEligible")).toBe("");
    expect(toStepKey(undefined)).toBe("");
  });

  test("history is keyed per STEP, not per merchant", () => {
    expect(stepAction("ProductIngestion")).toBe("onboarding:ProductIngestion");
    expect(stepAction("EntryPoint")).not.toBe(stepAction("ProductIngestion"));
  });

  test("agoLabel reads as elapsed time, and is blank for a non-date", () => {
    expect(agoLabel(new Date(Date.now() - 30 * 60_000).toISOString())).toBe("30m ago");
    expect(agoLabel(new Date(Date.now() - 50 * HOUR).toISOString())).toMatch(/^2d /);
    expect(agoLabel("")).toBe("");
  });
});
