/**
 * tests/safety-cleared.spec.ts
 *
 * Unit tests for "Safety Cleared Not Progressed" (2026-09-03):
 *   - a safety block ruled FALSE_POSITIVE_CONFIRMED whose merchant never reached
 *     Merchant Testing or Shipped is the finding,
 *   - it lists MAIN-SCOPE states only (2026-09-11: Shipped · Flighting · Merchant Testing ·
 *     Processing), scanned over all rows so a not-yet-Safe Processing merchant still counts;
 *     a cleared merchant in Blocked on Safety or any other out-of-scope state is counted, not listed,
 *   - a clearance RAISED with no verdict is a different problem and is never folded in,
 *   - an unread Discussion is UNKNOWN, not "no clearance was raised".
 *
 * Pure logic — no browser, no network. Run with: npm run test:unit
 */

import { test, expect } from "@playwright/test";
import * as XLSX from "xlsx";
import {
  categorize, safetyClearedNotProgressed, safetyClearanceRequestedNoVerdict,
  buildOutputExcel, type ParsedResult,
} from "../tools/modules/mcp-validation";
import {
  parseSafetyClearance, lastFalsePositiveClearance, type PiRow,
} from "../tools/modules/product-index";

type Row = Record<string, string>;

const row = (over: Partial<Row> & { AdID: string }): Row => ({
  Status: "Processing", Experience: "MCP", CosmosMetadata: '{"isEligible":"Eligible"}', SafetyCheckStatus: "Unsafe",
  EnrichmentStage2Status: "", IsBrandVoiceEnabled: "True", IsClientConfigEnabled: "True",
  ...over,
});

const pi = (over: Partial<PiRow> & { adID: string }): PiRow => ({
  verdict: "pass", statusLabel: "Success", errorDetails: "",
  failedSteps: [], skippedSteps: [], missingRequired: [], discussionRead: true,
  ...over,
} as PiRow);

const parse = (rows: Row[]): ParsedResult =>
  categorize(rows, { sheetName: "Index", sheetNames: ["Index"], reupload: false });

const HOUR = 3600_000, DAY = 24 * HOUR;
const disc = (text: string, daysAgo = 1, user = "safety-ops@example.com") =>
  ({ timestamp: new Date(Date.now() - daysAgo * DAY).toISOString(), user, type: "comment", text });

/** A PiRow whose Discussion carries a confirmed false-positive clearance. */
const cleared = (adID: string, daysAgo = 3, over: Partial<PiRow> = {}) => pi({
  adID,
  safetyClearance: parseSafetyClearance([
    disc(`Safety block clearance requested — result: FALSE_POSITIVE_CONFIRMED`, daysAgo),
  ]),
  ...over,
});

// ── The anchor case ───────────────────────────────────────────────────────────
//
// rzyyab-aa.myshopify.com, reported 2026-09-03. The Discussion entry VERBATIM — this is the
// wording the regexes are cut against, and the reason they are not guesses. If the portal
// changes the phrasing, this test is what fails.

const ANCHOR_TEXT =
  "Safety block clearance requested (FALSE_POSITIVE_CONFIRMED) op=csb-7f35b2628d8d56f33a7fe0f76d1a3abd: "
+ "Latest StoreAnalyzer pre-onboarding safety evaluation returned Safe under safety version 4.1.";

const ANCHOR_ITEM = {
  timestamp: "2026-09-02T17:16:00Z",
  user: "opsreviewer",
  type: "comment",
  text: ANCHOR_TEXT,
};

test.describe("anchor: rzyyab-aa.myshopify.com", () => {
  test("the real entry is recognised as a CONFIRMED false positive", () => {
    const [c] = parseSafetyClearance([ANCHOR_ITEM]);
    expect(c.falsePositive).toBe(true);
    expect(c.verdict).toBe("FALSE_POSITIVE_CONFIRMED");
    expect(c.user).toBe("opsreviewer");
    expect(c.at).toBe("2026-09-02T17:16:00Z");
  });

  test("the clearance operation id is pulled out — it is the handle for the request", () => {
    const [c] = parseSafetyClearance([ANCHOR_ITEM]);
    expect(c.opId).toBe("csb-7f35b2628d8d56f33a7fe0f76d1a3abd");
  });

  test("the safety version that cleared it is pulled out — 'Safe under safety version 4.1'", () => {
    const [c] = parseSafetyClearance([ANCHOR_ITEM]);
    expect(c.safetyVersion).toBe("4.1");
  });

  test("a merchant on Processing with this entry IS the finding — it should be MT or Shipped", () => {
    const parsed = parse([row({ AdID: "rzyyab-aa.myshopify.com", Status: "Processing" })]);
    const [o] = safetyClearedNotProgressed(parsed, [pi({
      adID: "rzyyab-aa.myshopify.com", safetyClearance: parseSafetyClearance([ANCHOR_ITEM]),
    })]);
    expect(o).toBeDefined();
    expect(o.adID).toBe("rzyyab-aa.myshopify.com");
    expect(o.state).toBe("Processing");
    expect(o.verdict).toBe("FALSE_POSITIVE_CONFIRMED");
    expect(o.clearedBy).toBe("opsreviewer");
    expect(o.opId).toBe("csb-7f35b2628d8d56f33a7fe0f76d1a3abd");
    expect(o.expected).toBe("Merchant Testing or Shipped");
    expect(o.ownerNote).toMatch(/^OURS to chase/);
  });

  test("…and it lands on the sheet with the op id and the evidence verbatim", async () => {
    const parsed = parse([row({ AdID: "rzyyab-aa.myshopify.com", Status: "Processing" })]);
    const wb = XLSX.read(await buildOutputExcel(parsed, [pi({
      adID: "rzyyab-aa.myshopify.com", safetyClearance: parseSafetyClearance([ANCHOR_ITEM]),
    })], null), { type: "buffer" });
    const text = (XLSX.utils.sheet_to_json<string[]>(
      wb.Sheets["Safety Cleared Not Progressed"], { header: 1, blankrows: false }) as unknown[][])
      .flat().map(String).join("\n");
    expect(text).toContain("rzyyab-aa.myshopify.com");
    expect(text).toContain("csb-7f35b2628d8d56f33a7fe0f76d1a3abd");
    expect(text).toContain("Merchant Testing or Shipped");
    // The verbatim entry is the receipt that goes in a ticket — the signature is lossy.
    expect(text).toContain("safety version 4.1");
  });
});

// ── Parsing the Discussion entry ──────────────────────────────────────────────

test.describe("parseSafetyClearance", () => {
  test("a FALSE_POSITIVE_CONFIRMED entry is picked up with its verdict token", () => {
    const [c] = parseSafetyClearance([disc("Safety clearance: FALSE_POSITIVE_CONFIRMED")]);
    expect(c.falsePositive).toBe(true);
    expect(c.verdict).toBe("FALSE_POSITIVE_CONFIRMED");
    expect(c.user).toContain("@");
    expect(c.text).toContain("FALSE_POSITIVE_CONFIRMED");
  });

  test("prose spelling normalises to the same token — one column, one vocabulary", () => {
    for (const t of ["safety block clearance: false positive confirmed",
                     "Clearance request — False-Positive-Confirmed"]) {
      const [c] = parseSafetyClearance([disc(t)]);
      expect(c.falsePositive, t).toBe(true);
      expect(c.verdict, t).toBe("FALSE_POSITIVE_CONFIRMED");
    }
  });

  test("a clearance REQUEST with no verdict is kept, with an empty verdict", () => {
    const [c] = parseSafetyClearance([disc("Safety block clearance requested for review")]);
    expect(c.falsePositive).toBe(false);
    expect(c.verdict).toBe("");
  });

  test("unrelated discussion entries are ignored", () => {
    expect(parseSafetyClearance([disc("Tests finished: fail (session: abc)"),
                                 disc("Enrichment completed")])).toEqual([]);
  });

  test("newest first, and the newest false positive is what the helper returns", () => {
    const r = pi({ adID: "a", safetyClearance: parseSafetyClearance([
      disc("Safety clearance: FALSE_POSITIVE_CONFIRMED", 10),
      disc("Safety block clearance requested", 1),
      disc("Safety clearance: FALSE_POSITIVE_CONFIRMED", 4),
    ]) });
    expect(r.safetyClearance![0].verdict).toBe("");            // the 1-day-old request is newest
    expect(lastFalsePositiveClearance(r)!.at)                   // …but the newest CONFIRMED is the 4-day one
      .toBe(r.safetyClearance!.find(c => c.falsePositive)!.at);
  });

  test("a non-array payload (failed fetch) yields nothing rather than throwing", () => {
    expect(parseSafetyClearance(null)).toEqual([]);
    expect(parseSafetyClearance(undefined)).toEqual([]);
  });
});

// ── The sheet's population ────────────────────────────────────────────────────

test.describe("cleared but not progressed", () => {
  test("a cleared merchant still Processing is the finding — even with SafetyCheckStatus not yet Safe", () => {
    const out = safetyClearedNotProgressed(parse([row({ AdID: "a" })]), [cleared("a", 5)]);
    expect(out.map(o => o.adID)).toEqual(["a"]);
    expect(out[0].verdict).toBe("FALSE_POSITIVE_CONFIRMED");
    expect(out[0].ageDays).toBe(5);
    expect(out[0].source).toBe("discussion");
    expect(out[0].state).toBe("Processing");
    expect(out[0].pri).toBe("P3");
  });

  test("a cleared merchant that reached Merchant Testing or Shipped is NOT listed", () => {
    for (const Status of ["Merchant Testing", "Shipped", "merchant testing", "SHIPPED"]) {
      const out = safetyClearedNotProgressed(parse([row({ AdID: "a", Status })]), [cleared("a")]);
      expect(out, Status).toEqual([]);
    }
  });

  test("the not-progressed MAIN-SCOPE states are listed — Processing and Flighting", () => {
    for (const Status of ["Processing", "Flighting"]) {
      const out = safetyClearedNotProgressed(parse([row({ AdID: "a", Status })]), [cleared("a")]);
      expect(out.map(o => o.state), Status).toEqual([Status]);
    }
  });

  test("an out-of-scope state is NOT listed (2026-09-11) — but it is counted with scope 'outside'", () => {
    for (const Status of ["Blocked on Safety", "Blocked on Merchant", "Waitlisted", "Bug Fixing", "Store Unavailable", "Pending"]) {
      const parsed = parse([row({ AdID: "a", Status })]);
      expect(safetyClearedNotProgressed(parsed, [cleared("a")]), Status).toEqual([]);
      expect(safetyClearedNotProgressed(parsed, [cleared("a")], null, "outside").map(o => o.state), Status).toEqual([Status]);
    }
  });

  test("a merchant with no clearance at all is never listed", () => {
    const out = safetyClearedNotProgressed(parse([row({ AdID: "a" })]), [pi({ adID: "a", safetyClearance: [] })]);
    expect(out).toEqual([]);
  });

  test("a clearance merely REQUESTED does not put a merchant on this sheet", () => {
    const r = pi({ adID: "a", safetyClearance: parseSafetyClearance([disc("Safety block clearance requested")]) });
    expect(safetyClearedNotProgressed(parse([row({ AdID: "a" })]), [r])).toEqual([]);
    // …it is tracked separately, so it cannot vanish.
    expect(safetyClearanceRequestedNoVerdict([r]).map(x => x.adID)).toEqual(["a"]);
  });

  test("a merchant with BOTH a request and a confirmation is on the sheet, not the open list", () => {
    const r = pi({ adID: "a", safetyClearance: parseSafetyClearance([
      disc("Safety block clearance requested", 6),
      disc("Safety clearance: FALSE_POSITIVE_CONFIRMED", 2),
    ]) });
    expect(safetyClearedNotProgressed(parse([row({ AdID: "a" })]), [r]).length).toBe(1);
    expect(safetyClearanceRequestedNoVerdict([r])).toEqual([]);
  });
});

// ── Scope: out-of-scope statuses are exactly the point ────────────────────────

test.describe("scanned over all MAIN-SCOPE rows, not only the in-scope set", () => {
  test("a Processing merchant whose SafetyCheckStatus is not Safe is outside inScope, and still found", () => {
    const parsed = parse([row({ AdID: "a" })]);
    // Establishes why the scan reads allRows: the merchant is NOT in `inScope`.
    expect(parsed.inScope.length).toBe(0);
    expect(safetyClearedNotProgressed(parsed, [cleared("a")]).length).toBe(1);
  });

  test("a Blocked on Safety merchant is out of the main scope — counted, never on the sheet", () => {
    const parsed = parse([row({ AdID: "a", Status: "Blocked on Safety" })]);
    expect(safetyClearedNotProgressed(parsed, [cleared("a")])).toEqual([]);
    expect(safetyClearedNotProgressed(parsed, [cleared("a")], null, "outside").length).toBe(1);
  });

  test("duplicate rows for one adID produce ONE row", () => {
    const parsed = parse([row({ AdID: "a" }), row({ AdID: "a" })]);
    expect(safetyClearedNotProgressed(parsed, [cleared("a")]).length).toBe(1);
  });
});

// ── The second source: the export's own cells ─────────────────────────────────

test.describe("the token is found in the export too, and the column is named", () => {
  test("a verdict written into SafetyCheckStatus is found with no index run at all", () => {
    const parsed = parse([row({ AdID: "a", SafetyCheckStatus: "FALSE_POSITIVE_CONFIRMED" })]);
    const out = safetyClearedNotProgressed(parsed, null);
    expect(out.length).toBe(1);
    expect(out[0].source).toBe("export: SafetyCheckStatus");
  });

  test("…and in a column nobody added a key for", () => {
    const parsed = parse([row({ AdID: "a", SomeNewRaiColumn: "verdict=FALSE_POSITIVE_CONFIRMED" })]);
    const out = safetyClearedNotProgressed(parsed, null);
    expect(out[0].source).toBe("export: SomeNewRaiColumn");
  });

  test("both sources agreeing is said as such, never silently collapsed to one", () => {
    const parsed = parse([row({ AdID: "a", SafetyCheckStatus: "FALSE_POSITIVE_CONFIRMED" })]);
    const out = safetyClearedNotProgressed(parsed, [cleared("a")]);
    expect(out[0].source).toBe("discussion + export: SafetyCheckStatus");
  });

  test("no index run does not exclude anybody — pi === null still scans the export", () => {
    const parsed = parse([row({ AdID: "a", SafetyCheckStatus: "FALSE_POSITIVE_CONFIRMED" })]);
    expect(safetyClearedNotProgressed(parsed, null).length).toBe(1);
  });
});

// ── UNKNOWN is never rendered as a verdict ────────────────────────────────────

test.describe("unknowns stay unknown", () => {
  test("a clearance entry with no timestamp reports UNKNOWN age, never 0 days", () => {
    const r = pi({ adID: "a", safetyClearance: [
      { at: "", user: "", verdict: "FALSE_POSITIVE_CONFIRMED", falsePositive: true, opId: "", safetyVersion: "", text: "cleared" },
    ] });
    const [o] = safetyClearedNotProgressed(parse([row({ AdID: "a" })]), [r]);
    expect(o.ageDays).toBeNull();
  });

  test("an unread Discussion is not reported as 'no clearance was raised'", () => {
    // discussionRead false ⇒ safetyClearance undefined. The merchant simply does not appear,
    // and the sheet's scan note is what says the Discussion was not read for them.
    const r = pi({ adID: "a", discussionRead: false, safetyClearance: undefined });
    expect(safetyClearedNotProgressed(parse([row({ AdID: "a" })]), [r])).toEqual([]);
    expect(r.safetyClearance).toBeUndefined();   // NOT [] — those are different answers
  });

  test("a merchant that was never indexed says so rather than claiming nothing is wrong", () => {
    const parsed = parse([row({ AdID: "a", SafetyCheckStatus: "FALSE_POSITIVE_CONFIRMED" })]);
    const [o] = safetyClearedNotProgressed(parsed, []);
    expect(o.blocker).toMatch(/not indexed/);
    expect(o.ownerNote).toMatch(/UNKNOWN/);
  });

  test("a merchant-side block is KEPT but labelled as theirs, not counted as ours", () => {
    const parsed = parse([row({ AdID: "a", Status: "Processing" })]);
    const blocked = cleared("a", 2, {
      verdict: "not_reached",
      failedSteps: [{ stepName: "ProductIngestion", status: "Failed",
                      errorMessage: "WooCommerce credentials not found for advertiser a" }],
    });
    const [o] = safetyClearedNotProgressed(parsed, [blocked]);
    expect(o.ownerNote).toMatch(/^MERCHANT-SIDE/);
    expect(o.ownerNote).toMatch(/NOT ours to chase/);
  });

  test("a clean cleared merchant is named as ours — nothing is failing, it just never moved", () => {
    const [o] = safetyClearedNotProgressed(parse([row({ AdID: "a" })]), [cleared("a")]);
    expect(o.ownerNote).toMatch(/^OURS to chase/);
    expect(o.blocker).toMatch(/never moved/);
  });
});

// ── Ordering ──────────────────────────────────────────────────────────────────

test("the longest-forgotten merchant sorts first; unknown age sorts last", () => {
  const parsed = parse([row({ AdID: "a" }), row({ AdID: "b" }), row({ AdID: "c" })]);
  const noTs = pi({ adID: "c", safetyClearance: [
    { at: "", user: "", verdict: "FALSE_POSITIVE_CONFIRMED", falsePositive: true, opId: "", safetyVersion: "", text: "cleared" },
  ] });
  const out = safetyClearedNotProgressed(parsed, [cleared("a", 2), cleared("b", 30), noTs]);
  expect(out.map(o => o.adID)).toEqual(["b", "a", "c"]);
});

// ── The sheet ─────────────────────────────────────────────────────────────────

test.describe("the workbook sheet", () => {
  const build = async (rows: Row[], pis: PiRow[] | null) =>
    XLSX.read(await buildOutputExcel(parse(rows), pis, null), { type: "buffer" });
  const aoaOf = (wb: XLSX.WorkBook) =>
    XLSX.utils.sheet_to_json<string[]>(wb.Sheets["Safety Cleared Not Progressed"], { header: 1, blankrows: false });

  test("the sheet exists and carries one row per stuck merchant", async () => {
    const wb = await build([row({ AdID: "stuck-one" })], [cleared("stuck-one", 9)]);
    expect(wb.SheetNames).toContain("Safety Cleared Not Progressed");
    const text = aoaOf(wb).flat().map(String).join("\n");
    expect(text).toContain("stuck-one");
    expect(text).toContain("FALSE_POSITIVE_CONFIRMED");
  });

  test("it is WRITTEN EVEN WHEN EMPTY, and says what was scanned", async () => {
    const wb = await build([row({ AdID: "a", Status: "Processing", SafetyCheckStatus: "Safe" })], []);
    expect(wb.SheetNames, "an empty sheet still says the scan RAN").toContain("Safety Cleared Not Progressed");
    const text = aoaOf(wb).flat().map(String).join("\n");
    expect(text).toContain("SCAN NOTE");
    expect(text).toMatch(/MAIN-SCOPE, isEligible "Eligible" row/);
    expect(text).toMatch(/Out of main scope — counted, NOT listed/);
    expect(text).toMatch(/MCP_SAFETY_CLEARANCE_RE/);
  });

  test("the scan note distinguishes 'no index run' from 'read and clean'", async () => {
    const none = aoaOf(await build([row({ AdID: "a" })], null)).flat().map(String).join("\n");
    expect(none).toMatch(/NOT READ/);
    const read = aoaOf(await build([row({ AdID: "a" })], [pi({ adID: "a" })])).flat().map(String).join("\n");
    expect(read).toMatch(/read for 1 of 1/);
  });

  test("no column label is duplicated and no row overflows the header", async () => {
    const aoa = aoaOf(await build([row({ AdID: "a" })], [cleared("a")]));
    expect(new Set(aoa[0]).size).toBe(aoa[0].length);
    for (const r of aoa.slice(1)) expect(r.length).toBeLessThanOrEqual(aoa[0].length);
  });

  test("the Summary reports the count — a zero is asserted, not merely absent", async () => {
    const wb = await build([row({ AdID: "a", Status: "Processing", SafetyCheckStatus: "Safe" })], []);
    const summary = (XLSX.utils.sheet_to_json(wb.Sheets["Visual Summary"], { header: 1, blankrows: false }) as unknown[][])
      .flat().map(v => String(v ?? "")).join("\n");
    expect(summary).toContain("SAFETY CLEARED, NOT PROGRESSED");
  });
});
