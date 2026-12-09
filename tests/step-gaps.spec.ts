/**
 * tests/step-gaps.spec.ts
 *
 * The 2026-08-24 build:
 *   1. Waitlisted is OUT OF SCOPE for MCP again.
 *   2. "Step Gaps" — every expected step that is not a clean Success, for the working
 *      states only (Shipped / Merchant Testing / Processing).
 *   3. "Shipped - Why Not BA" — all-readiness-green vs step gaps, cross-tabbed, to answer
 *      why a Shipped MCP merchant has not upgraded.
 *
 * The reference step table is the live all-Success merchant supplied 2026-08-24 (15 steps).
 *
 * Pure logic — no browser, no network. Run with: npm run test:unit
 */

import { test, expect } from "@playwright/test";
import * as XLSX from "xlsx";
import {
  buildOutputExcel, categorize, onboardingErrorsByGroup, stateGroup as stateGroupOf,
  enrichmentExpectedMissing, type ParsedResult,
} from "../tools/modules/mcp-validation";
import { partSheet, mergedSheetOf } from "../tools/modules/mcp-validation";
import {
  stepGaps, stepGapSummary, EXPECTED_STEPS, stepMatches, OUT_OF_SCOPE_STATUSES,
  isClientBlocked, clientBlockedReason, isMerchantBlocked, merchantBlockedReason, analyzeSteps,
  type PiRow, type StepIssue,
} from "../tools/modules/product-index";
import { smCell, SM_CELLS } from "../tools/modules/step-matrix";

type Row = Record<string, string>;

const row = (over: Partial<Row> & { AdID: string }): Row => ({
  Status: "Shipped", Experience: "MCP", CosmosMetadata: '{"isEligible":"Eligible"}', SafetyCheckStatus: "Safe",
  EnrichmentStage2Status: "Completed", IsBrandVoiceEnabled: "True", IsClientConfigEnabled: "True",
  ...over,
});

const pi = (over: Partial<PiRow> & { adID: string }): PiRow => ({
  verdict: "pass", statusLabel: "OK", errorDetails: "",
  failedSteps: [], skippedSteps: [], missingRequired: [], allSteps: [],
  readinessEnrichmentStatus: "Completed", discussionRead: true,
  ...over,
} as PiRow);

const s = (stepName: string, status = "Success", elapsedSec?: number, errorMessage = ""): StepIssue =>
  ({ stepName, status, errorMessage, elapsedSec });

/**
 * The live all-Success merchant, verbatim. 15 steps; Brand Voice Configuration and Entry
 * Point Creation are the two the portal renders with Time Elapsed "N/A".
 */
const FULL_TABLE: StepIssue[] = [
  s("Webhook Registration", "Success", 5.115),
  s("Product Ingestion", "Success", 82.286),
  s("Collection Ingestion", "Success", 24.370),
  s("Milvus Product Index Creation", "Success", 0.357),
  s("Milvus Collection Index Creation", "Success", 0.361),
  s("Search Configuration", "Success", 0.037),
  s("Brand Voice Configuration", "Success"),            // N/A
  s("Shop Policies Configuration", "Success", 7.379),
  s("Client Configuration", "Success", 0.040),
  s("Set Configs on CosmosDB", "Success", 8.137),
  s("Enrichment Pipeline", "Success", 3.180),
  s("Entry Point Creation", "Skipped"),                 // N/A
  s("Metadata Update", "Success", 0.346),
  s("Enrichment Completion", "Success", 503.399),
  s("Enrichment Trigger Index", "Success", 0.186),
];

const parse = (rows: Row[]): ParsedResult =>
  categorize(rows, { sheetName: "Index", sheetNames: ["Index"], reupload: false });

// ── 1. Waitlisted out of scope ────────────────────────────────────────────────

test.describe("Waitlisted is out of scope", () => {
  test("the status set carries it", () => {
    expect(OUT_OF_SCOPE_STATUSES.has("waitlisted")).toBe(true);
  });

  test("a Waitlisted merchant never reaches inScope", () => {
    const r = parse([row({ AdID: "ship" }), row({ AdID: "wait", Status: "Waitlisted" })]);
    expect(r.inScope.map(x => x.AdID)).toEqual(["ship"]);
    expect(r.inScopeAdIds).not.toContain("wait");
    expect(r.outOfScope.map(x => x.AdID)).toContain("wait");
  });

  test("Waitlisted nested in CosmosMetadata is caught too", () => {
    const r = parse([row({ AdID: "cos", Status: "Processing", CosmosMetadata: '{"status":"Waitlisted"}' })]);
    expect(r.inScopeAdIds).not.toContain("cos");
  });

  test("it is excluded from the enrichment buckets, not just the roster", () => {
    const r = parse([row({ AdID: "wait", Status: "Waitlisted", EnrichmentStage2Status: "" })]);
    expect([...r.enrichmentMissing, ...r.enrichmentFailed, ...r.enrichmentInProgress]).toHaveLength(0);
  });
});

// ── 2. The expected step list ─────────────────────────────────────────────────

test.describe("EXPECTED_STEPS matches the reference table", () => {
  test("all 15 reference steps are recognised", () => {
    expect(EXPECTED_STEPS).toHaveLength(15);
    for (const step of FULL_TABLE) {
      expect(EXPECTED_STEPS.some(e => stepMatches(e, step.stepName)), `unmatched: ${step.stepName}`).toBe(true);
    }
  });

  test("only Webhook Registration is Shopify-only", () => {
    expect(EXPECTED_STEPS.filter(e => e.shopifyOnly).map(e => e.label)).toEqual(["Webhook Registration"]);
  });

  test("camelCase payload keys resolve too", () => {
    const byKey = (k: string) => EXPECTED_STEPS.find(e => stepMatches(e, "", k))?.label;
    expect(byKey("triggerIndexerFromEnrichment")).toBe("Enrichment Trigger Index");
    expect(byKey("cosmosDBOnboarding")).toBe("Set Configs on CosmosDB");
    expect(byKey("shopPoliciesConfig")).toBe("Shop Policies Configuration");
  });
});

// ── 3. Gap classification — "flag any non-Success" ────────────────────────────

test.describe("the reference merchant", () => {
  const gaps = () => stepGaps(pi({ adID: "m", allSteps: FULL_TABLE }), "Shopify")!;

  test("its two N/A rows are flagged, per the chosen rule", () => {
    const byStep = new Map(gaps().map(g => [g.step, g]));
    expect(byStep.get("Entry Point Creation")?.kind).toBe("skipped");
    expect(byStep.get("Brand Voice Configuration")?.kind).toBe("na_timing");
    expect(gaps()).toHaveLength(2);
  });

  test("nothing is reported missing or failed — all 15 steps are present", () => {
    expect(gaps().filter(g => g.kind === "missing" || g.kind === "failed")).toHaveLength(0);
  });

  test("the cosmetic gaps sort BELOW real ones, so the sheet stays workable", () => {
    const withFail = stepGaps(pi({
      adID: "m", allSteps: [...FULL_TABLE.slice(0, 1), s("Product Ingestion", "Failed", 3, "Shopify 401"), ...FULL_TABLE.slice(2)],
    }), "Shopify")!;
    expect(withFail[0].step).toBe("Product Ingestion");
    expect(withFail[0].kind).toBe("failed");
    expect(withFail[withFail.length - 1].kind).toBe("na_timing");
  });
});

test.describe("each gap kind", () => {
  const only = (steps: StepIssue[], platform = "Shopify") => stepGaps(pi({ adID: "m", allSteps: steps }), platform)!;

  test("a step absent from the payload is MISSING", () => {
    const g = only(FULL_TABLE.filter(x => x.stepName !== "Enrichment Completion"));
    const m = g.find(x => x.step === "Enrichment Completion")!;
    expect(m.kind).toBe("missing");
    expect(m.status).toBe("");
    expect(m.detail).toContain("no row on the Onboarding tab");
  });

  test("a failed step carries its error text", () => {
    const g = only([...FULL_TABLE.slice(0, 2), s("Collection Ingestion", "Failed", 3.4, "Value cannot be null")]);
    expect(g.find(x => x.step === "Collection Ingestion")?.detail).toContain("Value cannot be null");
  });

  test("a verified-FALSE failure is listed but labelled, not chased", () => {
    const stale: StepIssue = { ...s("Collection Ingestion", "Failed", 3.4, "old error"), verified: "stale" };
    const g = only([stale]);
    expect(g.find(x => x.step === "Collection Ingestion")?.detail).toContain("verified FALSE");
  });

  test("a present step with no status reported is its own kind", () => {
    const g = only([s("Product Ingestion", "", 5)]);
    expect(g.find(x => x.step === "Product Ingestion")?.kind).toBe("no_status");
  });

  test("a step the expected list does not know about is reported as extra", () => {
    const g = only([...FULL_TABLE, s("Brand New Step", "Failed", 1, "boom")]);
    const x = g.find(y => y.step === "Brand New Step")!;
    expect(x.extra).toBe(true);
    expect(x.kind).toBe("failed");
  });

  test("an extra step that is a clean Success is NOT reported", () => {
    const g = only([...FULL_TABLE, s("Harmless Extra", "Success", 1)]);
    expect(g.find(y => y.step === "Harmless Extra")).toBeUndefined();
  });
});

test.describe("platform awareness", () => {
  const noWebhook = FULL_TABLE.filter(x => x.stepName !== "Webhook Registration");

  test("WooCommerce is never told Webhook Registration is missing", () => {
    const g = stepGaps(pi({ adID: "m", allSteps: noWebhook }), "WooCommerce")!;
    expect(g.find(x => x.step === "Webhook Registration")).toBeUndefined();
  });

  test("Shopify IS told", () => {
    const g = stepGaps(pi({ adID: "m", allSteps: noWebhook }), "Shopify")!;
    expect(g.find(x => x.step === "Webhook Registration")?.kind).toBe("missing");
  });

  test("an UNKNOWN platform is not assumed Shopify", () => {
    const g = stepGaps(pi({ adID: "m", allSteps: noWebhook }), "")!;
    expect(g.find(x => x.step === "Webhook Registration")).toBeUndefined();
  });
});

test("a merchant with no PiRow is undefined, never an empty gap list", () => {
  expect(stepGaps(undefined, "Shopify")).toBeUndefined();
  expect(stepGapSummary(undefined)).toBe("not indexed");
  expect(stepGapSummary([])).toBe("");
});

// ── 4. The workbook ───────────────────────────────────────────────────────────

test.describe("the new sheets", () => {
  const build = async () => {
    const rows = [
      row({ AdID: "green-clean" }),
      row({ AdID: "green-gaps" }),
      row({ AdID: "blocked", EnrichmentStage2Status: "Failed" }),
      row({ AdID: "not-indexed" }),
      row({ AdID: "mt", Status: "Merchant Testing" }),
      row({ AdID: "proc", Status: "Processing" }),
      row({ AdID: "wait", Status: "Waitlisted" }),
    ];
    const piRows = [
      pi({ adID: "green-clean", allSteps: FULL_TABLE.map(x => ({ ...x, status: "Success", elapsedSec: x.elapsedSec ?? 1 })) }),
      pi({ adID: "green-gaps",  allSteps: FULL_TABLE.filter(x => x.stepName !== "Enrichment Completion") }),
      pi({ adID: "blocked",     allSteps: FULL_TABLE, readinessEnrichmentStatus: "Failed" }),
      pi({ adID: "mt",   allSteps: FULL_TABLE }),
      pi({ adID: "proc", allSteps: FULL_TABLE }),
    ];
    return XLSX.read(await buildOutputExcel(parse(rows), piRows, null), { type: "buffer" });
  };
  const rowsOf = (wb: XLSX.WorkBook, n: string) =>
    XLSX.utils.sheet_to_json<Record<string, string | number>>(partSheet(wb, n));

  test("the Step Matrix and Why Not BA sheets exist; Step Gaps is retired (2026-12-02)", async () => {
    const wb = await build();
    for (const n of ["Step Matrix", "Shipped - Why Not BA"]) {
      expect(wb.SheetNames, `missing ${n}`).toContain(n);
    }
    // Every gap the row-per-gap sheet listed is a cell on Step Matrix.
    expect(wb.SheetNames).not.toContain("Step Gaps");
  });

  // ── The list-building sheet: one column per step, one short value per cell ────

  test("every expected step gets its own column", async () => {
    const aoa = XLSX.utils.sheet_to_json<string[]>(partSheet(await build(), "Step Matrix"), { header: 1, blankrows: false });
    for (const e of EXPECTED_STEPS) expect(aoa[0], `no column for ${e.label}`).toContain(e.label);
  });

  test("cell values are a CLOSED set — every one is a single filter dropdown entry", async () => {
    const wb = await build();
    const aoa = XLSX.utils.sheet_to_json<string[]>(partSheet(wb, "Step Matrix"), { header: 1, blankrows: false });
    const firstStepCol = aoa[0].indexOf(EXPECTED_STEPS[0].label);
    const allowed = new Set(["Success", "Success (N/A)", "Failed", "Skipped", "MISSING", "(no status)", "n/a (Shopify only)"]);
    for (const r of aoa.slice(1)) {
      for (const v of r.slice(firstStepCol)) {
        expect(allowed, `unexpected cell value "${v}"`).toContain(v);
      }
    }
  });

  test("filtering one step column yields the adID list for that step", async () => {
    const rows = rowsOf(await build(), "Step Matrix");
    const missing = rows.filter(r => r["Enrichment Completion"] === "MISSING").map(r => r.adID);
    expect(missing).toEqual(["green-gaps"]);
  });

  test('the reference merchant reads "Success (N/A)" and "Skipped" in exactly the two N/A cells', async () => {
    const r = rowsOf(await build(), "Step Matrix").find(x => x.adID === "mt")!;
    expect(r["Brand Voice Configuration"]).toBe("Success (N/A)");
    expect(r["Entry Point Creation"]).toBe("Skipped");
    expect(r["Product Ingestion"]).toBe("Success");
  });

  test("WooCommerce reads n/a on the Shopify-only column, never MISSING", async () => {
    const rows = [row({ AdID: "woo-store-com", Platform: "WooCommerce", AgentKind: "commerce" })];
    const piRows = [pi({ adID: "woo-store-com", allSteps: FULL_TABLE.filter(x => x.stepName !== "Webhook Registration") })];
    const wb = XLSX.read(await buildOutputExcel(parse(rows), piRows, null), { type: "buffer" });
    const r = rowsOf(wb, "Step Matrix").find(x => x.adID === "woo-store-com")!;
    expect(r.Platform).toBe("WooCommerce");
    expect(r["Webhook Registration"]).toBe("n/a (Shopify only)");
  });

  // Three platforms exist and only Shopify is provable from the adID. A non-Shopify slug
  // with no Platform column used to be ASSERTED as WooCommerce, silently relabelling every
  // WordPress advertiser.
  test("a non-Shopify adID with no Platform column reads UNKNOWN, never WooCommerce", async () => {
    const rows = [row({ AdID: "some-store-com" })];
    const piRows = [pi({ adID: "some-store-com", allSteps: FULL_TABLE.filter(x => x.stepName !== "Webhook Registration") })];
    const wb = XLSX.read(await buildOutputExcel(parse(rows), piRows, null), { type: "buffer" });
    const r = rowsOf(wb, "Step Matrix").find(x => x.adID === "some-store-com")!;
    expect(r.Platform).toBe("Non-Shopify (unknown)");
    expect(String(r.Platform)).not.toContain("WooCommerce");
  });

  // Measured 2026-09-09: a WordPress advertiser's payload carries brandVoiceConfig +
  // productIngestion and nothing else. Expecting the other twelve manufactured 12 MISSING
  // gaps on every one of them.
  test("a WordPress content agent reads n/a on the commerce-only steps, never MISSING", async () => {
    const rows = [row({ AdID: "wp-site-com", Platform: "WordPress", AgentKind: "content" })];
    const piRows = [pi({ adID: "wp-site-com", allSteps: [
      s("Brand Voice Configuration", "Completed"), s("Product Ingestion", "Completed", 12),
    ] })];
    const wb = XLSX.read(await buildOutputExcel(parse(rows), piRows, null), { type: "buffer" });
    const r = rowsOf(wb, "Step Matrix").find(x => x.adID === "wp-site-com")!;
    expect(r.Platform).toBe("WordPress");
    expect(r["Collection Ingestion"]).toBe("n/a (content agent)");
    expect(r["Milvus Product Index Creation"]).toBe("n/a (content agent)");
    expect(r["Client Configuration"]).toBe("n/a (content agent)");
    expect(r["Product Ingestion"]).toBe("Success");
    expect(Number(r.Missing)).toBe(0);
  });

  test("rows are sorted worst-first before any filter is applied", async () => {
    const rows = rowsOf(await build(), "Step Matrix");
    const failed = rows.map(r => Number(r.Failed));
    expect(failed).toEqual([...failed].sort((a, b) => b - a));
  });

  test("Total Gaps reconciles with the step cells that are not a clean Success", async () => {
    const wb = await build();
    const mx = rowsOf(wb, "Step Matrix").find(r => r.adID === "green-gaps")!;
    const cells = EXPECTED_STEPS.map(s => String(mx[s.label] ?? ""));
    const gaps = cells.filter(v => v !== "Success" && !/^n\/a/i.test(v)).length;
    expect(Number(mx["Total Gaps"])).toBe(gaps);
  });

  test("Step Matrix covers Shipped / Merchant Testing / Processing and nothing else", async () => {
    const states = new Set(rowsOf(await build(), "Step Matrix").map(r => String(r.State)));
    expect([...states].sort()).toEqual(["Merchant Testing", "Processing", "Shipped"]);
  });

  test("a Waitlisted merchant appears on none of them", async () => {
    const wb = await build();
    for (const n of ["Step Matrix", "Shipped - Why Not BA"]) {
      expect(rowsOf(wb, n).some(r => r.adID === "wait"), `wait leaked onto ${n}`).toBe(false);
    }
  });

  test("the missing step lands on Step Matrix as MISSING", async () => {
    const mx = rowsOf(await build(), "Step Matrix").find(r => r.adID === "green-gaps")!;
    expect(String(mx["Enrichment Completion"])).toBe("MISSING");
  });

  test("Why Not BA separates green+gaps from green+clean", async () => {
    const VERDICT = "Verdict — why not upgraded to BA";
    const rows = rowsOf(await build(), "Shipped - Why Not BA");
    expect(Object.keys(rows[0]), "the verdict column was renamed").toContain(VERDICT);
    const byAd = new Map(rows.map(r => [r.adID, r]));
    expect(String(byAd.get("green-gaps")![VERDICT])).toContain("Readiness GREEN but");
    expect(String(byAd.get("green-clean")![VERDICT])).toContain("NO BLOCKER FOUND");
    expect(String(byAd.get("blocked")![VERDICT])).toContain("Blocked");
    expect(String(byAd.get("not-indexed")![VERDICT])).toContain("UNKNOWN");
  });

  test("green+gaps sorts to the top — that is the population the sheet exposes", async () => {
    expect(rowsOf(await build(), "Shipped - Why Not BA")[0].adID).toBe("green-gaps");
  });

  test("a not-indexed merchant is never reported green or clean", async () => {
    const r = rowsOf(await build(), "Shipped - Why Not BA").find(x => x.adID === "not-indexed")!;
    expect(r["All Readiness Green"]).toBe("No");
    expect(r["Step Gaps"]).toBe("not indexed");
  });

  // ── The 2026-08-24 cleanup: ~30 sheets → 17 ──────────────────────────────────

  test("the removed sheets are gone and their content is still reachable", async () => {
    const wb = await build();
    const rowsFor = (n: string) => XLSX.utils.sheet_to_json<Record<string, string | number>>(partSheet(wb, n));
    for (const gone of [
      "BrandVoice Missing", "ClientConfig Missing", "Missing Steps", "Enrichment Failed",
      "Not Live (Enr Skipped)", "BA Upgrade Ready",
    ]) {
      expect(wb.SheetNames, `${gone} came back`).not.toContain(gone);
    }
    // …and each one's content survived on the sheet that absorbed it.
    expect(Object.keys(rowsFor("Readiness")[0])).toEqual(
      expect.arrayContaining(["BrandVoice", "ClientConfig"]));          // BrandVoice/ClientConfig Missing
    expect(Object.keys(rowsFor("Step Matrix")[0])).toContain("Portal Missing Steps");   // Missing Steps
    expect(Object.keys(rowsFor("EnrichmentStage2 Issues")[0])).toEqual(
      expect.arrayContaining(["Enrichment (Onboarding)", "Enrichment Step Timing",
                              "Enrichment Total Time (secs)", "Blocker Source"]));      // Enrichment Failed + Not Live
    expect(Object.keys(rowsFor("Shipped - Why Not BA")[0])).toEqual(
      expect.arrayContaining(["Last Test At", "Session"]));             // BA Upgrade Ready
  });

  test("the test outcome lives on Readiness — one sheet, every state (State Readiness folded in 2026-12-02)", async () => {
    const wb = await build();
    expect(wb.SheetNames).not.toContain("State Readiness");
    expect(wb.SheetNames.filter(n => n.startsWith("RDY "))).toEqual([]);
    const rows = XLSX.utils.sheet_to_json<Record<string, string>>(partSheet(wb, "Readiness"));
    expect(Object.keys(rows[0])).toEqual(expect.arrayContaining(["Test Result", "Test Bucket", "JS Disabled", "Test Timeline"]));
    expect(new Set(rows.map(r => r.Status)).size).toBeGreaterThan(1);
  });

  test("the workbook stays well under the old sheet count", async () => {
    const wb = await build();
    // 18 after the 2026-08-24 cleanup, +1 for "Merchant Testing - Onb Errors" (2026-08-25),
    // +1 for "Merchant-Side Ingestion" (2026-08-27), +1 for "Error Catalog" (2026-09-01),
    // +1 for "JSON - Review" (2026-09-02),
    // +1 for "Safety Cleared Not Progressed" (2026-09-03),
    // +1 for "Onboarding Ignored (Complete)" (2026-09-11),
    // +1 for "Not Eligible (Out of Scope)" (2026-09-11),
    // +1 for "Enrichment Skipped (Discussion)" (2026-09-15),
    // +1 for "No Clarity Project" (2026-09-22),
    // +1 for "Store Unavailable (Confirmed)" (2026-09-24) — the browser-confirmed
    //    move-to-Store-Unavailable worklist; written even when the probe did not run,
    //    because an absent sheet and "nobody is down" must not look the same.
    // +1 for "Test Failed - JS Disabled" (2026-10-07) — JS-off failures were only findable
    //    by filtering one State Readiness column; they now sit right after Test Failed.
    // +1 for "SemantIQ UI Mismatch" (2026-10-12) — the portal contradicting itself, e.g.
    //    Enrichment Pipeline Success while Enrichment Stage 2 reads NotStarted.
    // Deliberately a hard bound, not a floor: the point of the cleanup was that sheets stop
    // accumulating unnoticed, so adding one should require touching this line.
    expect(wb.SheetNames.length).toBeLessThanOrEqual(30);
    expect(new Set(wb.SheetNames).size, "a sheet name is duplicated").toBe(wb.SheetNames.length);
  });

  test("no column drifted on any new sheet", async () => {
    const wb = await build();
    for (const n of ["Step Matrix", "Shipped - Why Not BA"]) {
      const aoa = XLSX.utils.sheet_to_json<string[]>(partSheet(wb, n), { header: 1, blankrows: false });
      expect(new Set(aoa[0]).size, `${n} has a duplicated column label`).toBe(aoa[0].length);
      for (const r of aoa.slice(1)) expect(r.length).toBeLessThanOrEqual(aoa[0].length);
    }
  });
});

// ── The Step Matrix hub tab (ns "sm") ────────────────────────────────────────
//
// The tab and the export sheet must agree cell-for-cell. They share EXPECTED_STEPS and
// stepGaps(), but the cell renderer is duplicated (the module cannot import the export's
// local closure), so the contract is asserted here rather than trusted.

test.describe("Step Matrix tab", () => {
  test("the cell vocabulary is the same closed set the sheet uses", () => {
    expect([...SM_CELLS].sort()).toEqual(
      ["(no status)", "Failed", "MISSING", "Skipped", "Success", "Success (N/A)",
       "n/a (Shopify only)", "n/a (content agent)"]);
  });

  // ── The tab and the export must remove the SAME merchants ──────────────────
  // Reported 2026-08-31: the tab kept reading `clientBlockedReason`, so a merchant excluded
  // from every export sheet on a TLS / DNS / 403 / REST-route cause was still on the tab's
  // grid. Both sides read `merchantBlockedReason` now; this locks them together.
  test("the tab removes every merchant the export removes — not just the credential ones", () => {
    const CASES: Array<[string, boolean]> = [
      ["WooCommerce credentials not found for advertiser m", true],
      ["Failed to fetch products from WooCommerce API: The SSL connection could not be established, see inner exception", true],
      ["Failed to fetch products from WooCommerce API: No such host is known. (nutrisample.dk:443)", true],
      ["Failed to fetch products from WooCommerce API: Request failed with status code NotFound", true],
      ["Failed to fetch products from WooCommerce API: Request failed with status code Forbidden", true],
      ["Failed to fetch products from WooCommerce API: No connection could be made because the target machine actively refused it. (x.com:443)", true],
      // A 5xx / 429 from the merchant's OWN WooCommerce origin is theirs (2026-09-01).
      ["Failed to fetch products from WooCommerce API: Request failed with status code InternalServerError", true],
      ["Failed to fetch products from WooCommerce API: Request failed with status code TooManyRequests", true],
      // …and the ones that are OURS stay on the grid, exactly as on the sheets. Shopify is a
      // platform the merchant does not run, so its 5xx/429 is never theirs.
      ["Exception of type 'System.OutOfMemoryException' was thrown.", false],
      ["Shopify API error: 502 Bad Gateway", false],
      ["Shopify API error: 429 Too Many Requests", false],
    ];
    for (const [err, removed] of CASES) {
      const a = analyzeSteps({
        onboardingSummary: { steps: {
          productIngestion: { stepName: "Product Ingestion", success: false, status: "Failed", errorMessage: err },
        } },
      });
      const pr = { adID: "m", verdict: "pass", statusLabel: "", errorDetails: "",
                   failedSteps: a.failedSteps, skippedSteps: a.skippedSteps,
                   missingRequired: a.missingRequired, allSteps: a.allSteps } as unknown as PiRow;
      // The tab sets `clientBlocked` from exactly this call.
      expect(merchantBlockedReason(pr) !== "", `tab: ${err.slice(0, 60)}`).toBe(removed);
      // The export uses this one. They must agree, merchant by merchant.
      expect(isMerchantBlocked(pr), `export: ${err.slice(0, 60)}`).toBe(removed);
    }
  });

  // A myshopify adID, because BOTH sides derive isShopify from the adID — using a
  // WooCommerce one here would compare a Shopify reading against a WooCommerce one.
  const SHOP = "m.myshopify.com";

  test("smCell matches the sheet's cell for every step of the reference merchant", async () => {
    const r = pi({ adID: SHOP, allSteps: FULL_TABLE });
    const wb = XLSX.read(await buildOutputExcel(parse([row({ AdID: SHOP })]), [r], null), { type: "buffer" });
    const sheetRow = XLSX.utils
      .sheet_to_json<Record<string, string>>(partSheet(wb, "Step Matrix")).find(x => x.adID === SHOP)!;
    for (const e of EXPECTED_STEPS) {
      expect(smCell(r, e, true), `${e.label} disagrees between the tab and the sheet`).toBe(sheetRow[e.label]);
    }
  });

  test("it disagrees with nothing on a merchant carrying every gap kind", async () => {
    const steps: StepIssue[] = [
      s("Product Ingestion", "Failed", 3, "Shopify 401"),
      s("Collection Ingestion", "", 1),
      s("Entry Point Creation", "Skipped"),
      s("Metadata Update", "Success"),
    ];
    const r = pi({ adID: SHOP, allSteps: steps });
    const wb = XLSX.read(await buildOutputExcel(parse([row({ AdID: SHOP })]), [r], null), { type: "buffer" });
    const sheetRow = XLSX.utils
      .sheet_to_json<Record<string, string>>(partSheet(wb, "Step Matrix")).find(x => x.adID === SHOP)!;
    for (const e of EXPECTED_STEPS) expect(smCell(r, e, true)).toBe(sheetRow[e.label]);
    expect(smCell(r, EXPECTED_STEPS.find(e => e.label === "Product Ingestion")!, true)).toBe("Failed");
    expect(smCell(r, EXPECTED_STEPS.find(e => e.label === "Collection Ingestion")!, true)).toBe("(no status)");
    expect(smCell(r, EXPECTED_STEPS.find(e => e.label === "Metadata Update")!, true)).toBe("Success (N/A)");
    expect(smCell(r, EXPECTED_STEPS.find(e => e.label === "Enrichment Completion")!, true)).toBe("MISSING");
  });

  test("WooCommerce gets the by-design cell on the Shopify-only step, in the tab too", () => {
    const r = pi({ adID: "m", allSteps: FULL_TABLE.filter(x => x.stepName !== "Webhook Registration") });
    const wh = EXPECTED_STEPS.find(e => e.label === "Webhook Registration")!;
    expect(smCell(r, wh, false)).toBe("n/a (Shopify only)");
    expect(smCell(r, wh, true)).toBe("MISSING");
  });
});

// ── Merchant Testing onboarding errors (2026-08-25) ──────────────────────────
//
// Merchant Testing was ALWAYS in scope; what it lacked was a headline number and a
// worklist. These lock both — and lock that the enrichment carve-out did NOT move.

test.describe("Merchant Testing onboarding errors", () => {
  const mtRows = () => [
    row({ AdID: "mt-failed",  Status: "Merchant Testing" }),
    row({ AdID: "mt-missing", Status: "Merchant Testing" }),
    row({ AdID: "mt-cosmetic", Status: "Merchant Testing" }),
    row({ AdID: "mt-clean",   Status: "Merchant Testing" }),
    row({ AdID: "shipped" }),
  ];
  const mtPi = () => [
    pi({ adID: "mt-failed",  allSteps: [...FULL_TABLE.slice(0, 1), s("Product Ingestion", "Failed", 3, "Shopify 401"), ...FULL_TABLE.slice(2)] }),
    pi({ adID: "mt-missing", allSteps: FULL_TABLE.filter(x => x.stepName !== "Enrichment Completion") }),
    // Only Skipped + N/A timing — cosmetic, must NOT land on the worklist.
    pi({ adID: "mt-cosmetic", allSteps: FULL_TABLE }),
    pi({ adID: "mt-clean",   allSteps: FULL_TABLE.map(x => ({ ...x, status: "Success", elapsedSec: x.elapsedSec ?? 1 })) }),
    pi({ adID: "shipped",    allSteps: FULL_TABLE }),
  ];
  const build = async () =>
    XLSX.read(await buildOutputExcel(parse(mtRows()), mtPi(), null), { type: "buffer" });
  const sheetRows = async () => XLSX.utils
    .sheet_to_json<Record<string, string | number>>(partSheet(await build(), "Step Matrix"))
    .filter(r => r.State === "Merchant Testing");   // the MT worklist since 2026-12-02

  test("Merchant Testing is in scope — it always was", () => {
    expect(OUT_OF_SCOPE_STATUSES.has("merchanttesting")).toBe(false);
    expect(parse(mtRows()).inScopeAdIds).toContain("mt-failed");
  });

  test("Step Matrix filtered to Merchant Testing is the worklist: actionable errors read as Failed / MISSING", async () => {
    const rows = await sheetRows();
    const by = new Map(rows.map(r => [r.adID, r]));
    expect(Number(by.get("mt-failed")!.Failed)).toBe(1);
    expect(Number(by.get("mt-missing")!.Missing)).toBeGreaterThan(0);
    // Cosmetic-only merchants are on the grid but carry no Failed step.
    expect(Number(by.get("mt-cosmetic")!.Failed)).toBe(0);
    // …and the filter is Merchant Testing ONLY.
    expect(rows.map(r => r.adID)).not.toContain("shipped");
  });

  test("the cosmetic counts are still ON the row, just not qualifying", async () => {
    const r = (await sheetRows()).find(x => x.adID === "mt-failed")!;
    expect(Number(r.Failed)).toBe(1);
    expect(Number(r.Skipped)).toBe(1);      // Entry Point Creation
    expect(Number(r["N/A"])).toBe(1);       // Brand Voice Configuration
  });

  test("onboardingErrorsByGroup counts Merchant Testing separately", () => {
    const g = onboardingErrorsByGroup(parse(mtRows()), mtPi());
    expect(g.merchant_testing.total).toBe(4);
    expect(g.merchant_testing.merchants).toBe(2);
    expect(g.merchant_testing.failed).toBe(1);
    expect(g.merchant_testing.missing).toBe(1);
    expect(g.merchant_testing.clean).toBe(2);      // mt-cosmetic + mt-clean
    expect(g.shipped_flighting.total).toBe(1);
  });

  test("a merchant with no PiRow is notIndexed, never clean", () => {
    const g = onboardingErrorsByGroup(parse(mtRows()), []);
    expect(g.merchant_testing.notIndexed).toBe(4);
    expect(g.merchant_testing.clean).toBe(0);
    expect(g.merchant_testing.merchants).toBe(0);
  });

  test("⚠ the enrichment carve-out did NOT move — Missing before Live is still by design", () => {
    // The whole point of scoping this change to ONBOARDING. A Merchant Testing merchant
    // with no enrichment must still read "expected", not as a defect.
    expect(stateGroupOf("Merchant Testing")).toBe("merchant_testing");
    expect(enrichmentExpectedMissing("merchant_testing")).toBe(true);
    expect(enrichmentExpectedMissing("shipped_flighting")).toBe(false);
  });
});

// ── Client-blocked merchants are OFF the step sheets (2026-08-26) ─────────────
//
// "WooCommerce credentials not found" is a MERCHANT-side re-OAuth: the catalog can never
// ingest, so every step below ingestion reads Failed/MISSING for one reason that is not
// ours. Readiness has treated it as fully out of scope since 2026-07-27; the step-table
// sheets were the last surface still listing them.
//
// The carve-out is REMOVAL, not deletion — these lock both halves: gone from the work
// sheets, still present on "Client Blocked (Re-OAuth)" and in a count of its own.

test.describe("client-blocked merchants are removed from the step sheets", () => {
  const CRED = "WooCommerce credentials not found for advertiser cb-shop";
  const blockedSteps = (): StepIssue[] => [
    s("Webhook Registration", "Success", 5),
    s("Product Ingestion", "Failed", 3, CRED),
    // Everything downstream of a dead catalog — the noise the carve-out removes.
    s("Collection Ingestion", "Failed", 1, "Value cannot be null. (Parameter 'source')"),
  ];
  // Same shape, but an ingestion failure that is OURS. Must NOT be carved out.
  const realSteps = (): StepIssue[] => [
    s("Webhook Registration", "Success", 5),
    s("Product Ingestion", "Failed", 3, "Shopify 502 Bad Gateway"),
  ];

  const rows = () => [
    row({ AdID: "cb-shop" }),
    row({ AdID: "cb-mt", Status: "Merchant Testing" }),
    row({ AdID: "real-shop" }),
    row({ AdID: "real-mt", Status: "Merchant Testing" }),
  ];
  const piRows = () => [
    pi({ adID: "cb-shop",   failedSteps: blockedSteps().filter(x => x.status === "Failed"), allSteps: blockedSteps() }),
    pi({ adID: "cb-mt",     failedSteps: blockedSteps().filter(x => x.status === "Failed"), allSteps: blockedSteps() }),
    pi({ adID: "real-shop", failedSteps: realSteps().filter(x => x.status === "Failed"),    allSteps: realSteps() }),
    pi({ adID: "real-mt",   failedSteps: realSteps().filter(x => x.status === "Failed"),    allSteps: realSteps() }),
  ];
  const build = async () =>
    XLSX.read(await buildOutputExcel(parse(rows()), piRows(), null), { type: "buffer" });
  const rowsOf = (wb: XLSX.WorkBook, n: string) =>
    XLSX.utils.sheet_to_json<Record<string, string | number>>(partSheet(wb, n));

  test("the reason is the ingestion error verbatim, and \"\" when not blocked", () => {
    const blocked = piRows()[0], real = piRows()[2];
    expect(isClientBlocked(blocked)).toBe(true);
    expect(clientBlockedReason(blocked)).toBe(CRED);
    expect(isClientBlocked(real)).toBe(false);
    expect(clientBlockedReason(real)).toBe("");
    expect(clientBlockedReason(undefined)).toBe("");
  });

  test("gone from Step Matrix (the Merchant Testing worklist included)", async () => {
    const wb = await build();
    for (const n of ["Step Matrix"]) {
      const ads = rowsOf(wb, n).map(r => r.adID);
      expect(ads, `cb-shop leaked onto ${n}`).not.toContain("cb-shop");
      expect(ads, `cb-mt leaked onto ${n}`).not.toContain("cb-mt");
    }
  });

  test("⚠ an ingestion failure that is OURS still lands on every one of them", async () => {
    // The carve-out is scoped to the CREDENTIAL error, not to ingestion failures at large —
    // removing those would hide the single most common blocker we can actually fix.
    const wb = await build();
    const mx = rowsOf(wb, "Step Matrix").map(r => r.adID);
    expect(mx, "real-shop missing from Step Matrix").toContain("real-shop");
    expect(mx, "real-mt missing from Step Matrix").toContain("real-mt");
  });

  test("REMOVED, not dropped — they keep the Client Blocked sheet with the reason", async () => {
    const cb = rowsOf(await build(), "Client Blocked (Re-OAuth)");
    expect(cb.map(r => r.adID).sort()).toEqual(["cb-mt", "cb-shop"]);
    expect(String(cb.find(r => r.adID === "cb-shop")!["Blocker (client re-OAuth required)"])).toBe(CRED);
  });

  test("onboardingErrorsByGroup carves them out of the total and counts them separately", () => {
    const g = onboardingErrorsByGroup(parse(rows()), piRows());
    expect(g.shipped_flighting.total).toBe(1);          // real-shop only
    expect(g.shipped_flighting.clientBlocked).toBe(1);
    expect(g.shipped_flighting.merchants).toBe(1);
    expect(g.merchant_testing.total).toBe(1);           // real-mt only
    expect(g.merchant_testing.clientBlocked).toBe(1);
    // Never folded into "clean" — that would report a blocked merchant as healthy.
    expect(g.shipped_flighting.clean).toBe(0);
    expect(g.merchant_testing.clean).toBe(0);
  });

  test("the Summary says how many left, so the sheets never shrink silently", async () => {
    const aoa = XLSX.utils.sheet_to_json<string[]>(partSheet(await build(), "Summary"), { header: 1, blankrows: false });
    const line = aoa.find(r => String(r[0]).startsWith("STEP SHEETS — removed as merchant-side blocked"));
    expect(line, "the Summary does not report the carve-out").toBeTruthy();
    expect(Number(line![1])).toBe(2);
  });

  test("the Step Matrix TAB reads the same rule off a raw onboarding-summary payload", () => {
    // The tab has only the onboarding-summary to go on — no Product Index verdict — so it
    // relies on the failed-ingestion-step branch. Prove that branch fires end to end.
    const a = analyzeSteps({
      onboardingSummary: { steps: {
        productIngestion: { stepName: "Product Ingestion", success: false, status: "Failed", errorMessage: CRED },
      } },
    });
    const pr = { adID: "cb-shop", verdict: "pass", statusLabel: "", errorDetails: "",
                 failedSteps: a.failedSteps, skippedSteps: a.skippedSteps,
                 missingRequired: a.missingRequired, allSteps: a.allSteps } as unknown as PiRow;
    expect(clientBlockedReason(pr)).toBe(CRED);
  });
});
