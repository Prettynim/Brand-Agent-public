/**
 * tests/export-scope.spec.ts
 *
 * The export's MAIN SCOPE (2026-09-11, per ops): Shipped · Flighting · Merchant Testing ·
 * Processing — "everything else should be not in scope", and "not displayed in export sheet".
 *
 * The gate used to be a BLACKLIST (OUT_OF_SCOPE_STATUSES), so any state nobody had named went
 * straight in: on the 2026-09-11 MCP pull, 170 Bug Fixing rows sat on Index, Readiness, Test
 * Failed, Onboarding Failures …, 37 Blocked on Merchant rows were re-attached to Test Failed on
 * purpose, and "Safety Cleared Not Progressed" listed Blocked on Safety / Store Unavailable /
 * Uninstalled merchants. It is now a WHITELIST cut from the one state-band table.
 *
 *   in scope     → the four states, on every sheet as before
 *   out of scope → no row on ANY sheet; counted by state in the Summary
 *
 * And the case log must not read "left the main scope" as "upgraded to BA".
 *
 * Pure logic — no browser, no network. Run with: npm run test:unit
 */
import { test, expect } from "@playwright/test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as XLSX from "xlsx";
import {
  buildOutputExcel, categorize, extractCosmosEligibility, eligibilityBucket, type ParsedResult,
} from "../tools/modules/mcp-validation";
import { partSheet, mergedSheetOf } from "../tools/modules/mcp-validation";
import { inMainScope, MAIN_SCOPE_PRIORITIES } from "../tools/modules/retrigger-policy";
import { parseSafetyClearance, type PiRow, type StepIssue } from "../tools/modules/product-index";
import { snapshotCaseLog, loadCaseLog, latestByMerchant } from "../tools/modules/case-log";

const IN = ["Shipped", "Flighting", "Merchant Testing", "Processing"];
const OUT = ["Bug Fixing", "Blocked on Merchant", "Blocked on Safety", "Pending", "Pending Analysis",
             "Waitlisted", "Merchant Uninstalled", "Store Unavailable", "Some New Lifecycle State", ""];

const row = (AdID: string, Status: string, over: Record<string, string> = {}) => ({
  AdID, Status, Experience: "MCP", Platform: "Shopify", CosmosMetadata: '{"isEligible":"Eligible"}', SafetyCheckStatus: "Safe",
  EnrichmentStage2Status: "Failed", IsBrandVoiceEnabled: "", IsClientConfigEnabled: "", ...over,
});
const parse = (rows: Record<string, string>[]): ParsedResult =>
  categorize(rows, { sheetName: "Index", sheetNames: ["Index"], reupload: false });
const idOf = (state: string) => `st-${(state || "blank").toLowerCase().replace(/[^a-z]+/g, "-")}`;

test.describe("the main scope is the four states — and nothing else", () => {
  test("P1-P3 are exactly Shipped · Flighting · Merchant Testing · Processing", () => {
    expect([...MAIN_SCOPE_PRIORITIES]).toEqual([1, 2, 3]);
    for (const s of IN) expect(inMainScope(s), s).toBe(true);
    for (const s of ["shipped", "MERCHANT TESTING", "merchant_testing"]) expect(inMainScope(s), s).toBe(true);
  });

  test("every other state is out — including a blank and a state nobody has named", () => {
    for (const s of OUT) expect(inMainScope(s), JSON.stringify(s)).toBe(false);
  });

  test("categorize keeps the four and removes the rest, counting every removed row", () => {
    const r = parse([...IN, ...OUT].map(s => row(idOf(s), s)));
    expect(r.inScopeAdIds.sort()).toEqual(IN.map(idOf).sort());
    expect(r.outOfScope.map(x => x.AdID).sort()).toEqual(OUT.map(idOf).sort());
    expect(r.inScope.length + r.outOfScope.length + r.safetyExcluded.length).toBe(IN.length + OUT.length);
  });

  test("Blocked on Merchant is no longer re-attached anywhere", () => {
    const r = parse([row("bom", "Blocked on Merchant"), row("ship", "Shipped")]);
    expect(r.blockedOnMerchant).toEqual([]);
    expect(r.blockedOnMerchantAdIds).toEqual([]);
  });

  test("a KNOWN non-main status nested in CosmosMetadata excludes; an UNKNOWN Cosmos value does not", () => {
    const r = parse([
      row("cos-wait", "Processing", { CosmosMetadata: '{"status":"Waitlisted"}' }),
      row("cos-clarity", "Shipped", { CosmosMetadata: '{"status":"ClarityAppInstalled"}' }),
      row("cos-odd", "Shipped", { CosmosMetadata: '{"status":"SomethingNew","isEligible":"Eligible"}' }),
    ]);
    expect(r.inScopeAdIds).toEqual(["cos-odd"]);
  });
});

test.describe("no out-of-scope merchant is displayed on ANY export sheet", () => {
  const step = (): StepIssue => ({ stepName: "Shop Policies Configuration", status: "Failed",
                                   errorMessage: "Policy sync aborted: unexpected state 'PARTIAL'" } as StepIssue);
  const pi = (adID: string): PiRow => ({
    adID, verdict: "failed", statusLabel: "Failed", errorDetails: "",
    failedSteps: [step()], skippedSteps: [], missingRequired: ["Enrichment"], allSteps: [step()],
    onboardingFully: false, readinessEnrichmentStatus: "Failed", discussionRead: true, testStatus: "fail",
    safetyClearance: parseSafetyClearance([{ timestamp: "2026-09-01T10:00:00Z", user: "ops", type: "comment",
                                             text: "Safety block clearance requested — result: FALSE_POSITIVE_CONFIRMED" }]),
  } as PiRow);

  const build = async () => {
    // Out-of-scope rows carry every signal that used to put them on a sheet: a failed test,
    // failed steps, a confirmed safety clearance (in their own cells too), enrichment failed.
    const rows = [...IN, ...OUT].map(s => row(idOf(s), s, OUT.includes(s) ? { SafetyCheckStatus: "FALSE_POSITIVE_CONFIRMED" } : {}));
    const inPi  = IN.map(s => pi(idOf(s)));
    const outPi = OUT.map(s => pi(idOf(s)));   // a legacy caller handing PiRows in through piBlocked
    return XLSX.read(await buildOutputExcel(parse(rows), inPi, outPi), { type: "buffer" });
  };
  const textOf = (wb: XLSX.WorkBook, name: string) =>
    (XLSX.utils.sheet_to_json(partSheet(wb, name), { header: 1, blankrows: false }) as unknown[][]).flat().map(v => String(v ?? "")).join("\n");

  test("every sheet, every cell — Summary and Test Failed included", async () => {
    const wb = await build();
    const leaks: string[] = [];
    for (const name of wb.SheetNames) {
      const text = textOf(wb, name);
      for (const s of OUT) if (new RegExp(`\\b${idOf(s)}\\b`).test(text)) leaks.push(`${name} → ${idOf(s)} (${s || "blank"})`);
    }
    expect(leaks, `out-of-scope merchants still displayed:\n  ${leaks.join("\n  ")}`).toEqual([]);
  });

  test("…while the in-scope merchants are still there", async () => {
    const wb = await build();
    for (const sheet of ["Index", "Test Failed", "Onboarding Failures", "Readiness"]) {   // State Readiness folded into Readiness 2026-12-02
      const text = textOf(wb, sheet);
      for (const s of IN) expect(new RegExp(`\\b${idOf(s)}\\b`).test(text), `${idOf(s)} on ${sheet}`).toBe(true);
    }
  });

  test("the Summary counts every removed row by its state — removed, never dropped", async () => {
    const text = textOf(await build(), "Summary");
    expect(text).toContain("main scope is Shipped · Flighting · Merchant Testing · Processing");
    for (const s of ["Bug Fixing", "Blocked on Merchant", "Blocked on Safety", "Waitlisted", "Some New Lifecycle State"]) {
      expect(text, s).toContain(`↳ ${s} — no row on any sheet`);
    }
    expect(text).toContain("↳ (blank state) — no row on any sheet");
  });

  test("Safety Cleared Not Progressed counts the out-of-scope cleared merchants on its note", async () => {
    const text = textOf(await build(), "Safety Cleared Not Progressed");
    expect(text).toMatch(/Out of main scope — counted, NOT listed[\s\S]*\b10 cleared merchant\(s\)/);
  });
});

// ── Eligibility: only CosmosMetadata isEligible "Eligible" is tracked ───────────────
//
// Asked 2026-09-11: "isEligible": "Eligible" is the only scope; everything else goes to its own
// sheet, bucketed. On that day's MCP pull the key was a STRING on all 1,478 rows — Eligible
// 1,471 · InProgress 6 · NotEligible 1.

test.describe("eligibility — only isEligible \"Eligible\" is tracked", () => {
  const cm = (v: unknown) => JSON.stringify({ id: "x", status: "Onboarded", waitListed: false, isEligible: v });
  const stepE = (): StepIssue => ({ stepName: "Shop Policies Configuration", status: "Failed", errorMessage: "Policy sync aborted" } as StepIssue);
  const piE = (adID: string): PiRow => ({
    adID, verdict: "failed", statusLabel: "Failed", errorDetails: "", failedSteps: [stepE()], skippedSteps: [],
    missingRequired: ["Enrichment"], allSteps: [stepE()], onboardingFully: false, readinessEnrichmentStatus: "Failed",
    discussionRead: true, testStatus: "fail",
  } as PiRow);
  const textOfE = (wb: XLSX.WorkBook, name: string) =>
    (XLSX.utils.sheet_to_json(partSheet(wb, name), { header: 1, blankrows: false }) as unknown[][]).flat().map(v => String(v ?? "")).join("\n");

  const ROWS = [
    row("el-ship", "Shipped", { CosmosMetadata: cm("Eligible") }),
    row("ne-ship", "Shipped", { CosmosMetadata: cm("NotEligible") }),
    row("ip-proc", "Processing", { CosmosMetadata: cm("InProgress") }),
    row("unk-mt", "Merchant Testing", { CosmosMetadata: '{"id":"x","status":"Onboarded"}' }),
    row("oth-flight", "Flighting", { CosmosMetadata: cm("PendingReview") }),
    row("bug-ne", "Bug Fixing", { CosmosMetadata: cm("NotEligible") }),
  ];
  const NOT_ELIGIBLE = ["ne-ship", "ip-proc", "unk-mt", "oth-flight"];

  test("the real CosmosMetadata shape — isEligible is a STRING", () => {
    const real = '{"id": "bf8cxv-vk.myshopify.com", "advertiserId": "bf8cxv-vk.myshopify.com", "status": "Onboarded", ' +
                 '"waitListed": false, "isEligible": "Eligible", "isOldLiveMerchant": false, "platform": "Shopify"}';
    expect(extractCosmosEligibility(real)).toBe("Eligible");
    expect(eligibilityBucket("Eligible")).toBe("Eligible");
    expect(eligibilityBucket("NotEligible")).toBe("Not Eligible");
    expect(eligibilityBucket("InProgress")).toBe("In Progress");
  });

  test("absent, blank or unreadable is UNKNOWN — never Eligible; an unnamed value is OTHER, not folded in", () => {
    expect(eligibilityBucket(extractCosmosEligibility(""))).toBe("Unknown");
    expect(eligibilityBucket(extractCosmosEligibility('{"status":"Onboarded"}'))).toBe("Unknown");
    expect(eligibilityBucket(extractCosmosEligibility("not json at all"))).toBe("Unknown");
    expect(eligibilityBucket(extractCosmosEligibility(cm(true)))).toBe("Other");
    expect(eligibilityBucket(extractCosmosEligibility(cm("PendingReview")))).toBe("Other");
  });

  test("categorize: Eligible stays, every other main-scope row goes to notEligible, an out-of-scope state stays outOfScope", () => {
    const r = parse(ROWS);
    expect(r.inScopeAdIds).toEqual(["el-ship"]);
    expect(r.notEligible.map(x => x.AdID).sort()).toEqual([...NOT_ELIGIBLE].sort());
    expect(r.outOfScope.map(x => x.AdID)).toEqual(["bug-ne"]);
  });

  const build = async (rows = ROWS) =>
    XLSX.read(await buildOutputExcel(parse(rows), [piE("el-ship")], NOT_ELIGIBLE.map(piE)), { type: "buffer" });

  test("a not-Eligible merchant is on NO sheet except 'Not Eligible (Out of Scope)'", async () => {
    const wb = await build();
    const leaks: string[] = [];
    for (const name of wb.SheetNames) {
      if (name === "Not Eligible (Out of Scope)") continue;
      // 2026-11-04, ops: Safe + Cosmos Onboarded but not Eligible — listing them is the point
      // (not-eligible-safe.spec.ts).
      if (name === "Not Eligible - Safe Onboarded") continue;
      const text = textOfE(wb, name);
      for (const id of [...NOT_ELIGIBLE, "bug-ne"]) if (new RegExp(`\\b${id}\\b`).test(text)) leaks.push(`${name} → ${id}`);
    }
    expect(leaks, `not-eligible merchants still displayed:\n  ${leaks.join("\n  ")}`).toEqual([]);
    expect(textOfE(wb, "Test Failed")).toMatch(/\bel-ship\b/);
  });

  test("the new sheet buckets them worst-first, with the raw value verbatim — and never lists an out-of-scope state", async () => {
    const rows = XLSX.utils.sheet_to_json<Record<string, string>>(partSheet(await build(), "Not Eligible (Out of Scope)"));
    expect(rows.map(r => [r.adID, r.Eligibility])).toEqual([
      ["ne-ship", "Not Eligible"], ["ip-proc", "In Progress"], ["unk-mt", "Unknown"], ["oth-flight", "Other"],
    ]);
    expect(rows.find(r => r.adID === "oth-flight")!["isEligible (CosmosMetadata, verbatim)"]).toBe("PendingReview");
    expect(rows.find(r => r.adID === "unk-mt")!["isEligible (CosmosMetadata, verbatim)"]).toBe("(key absent or unreadable)");
    expect(rows.find(r => r.adID === "unk-mt")!["Why It Is Out of Scope"]).toMatch(/UNKNOWN is never treated as Eligible/);
    expect(rows.map(r => r.adID)).not.toContain("bug-ne");
  });

  test("it is written even when every merchant is Eligible", async () => {
    const wb = await build([row("el-ship", "Shipped", { CosmosMetadata: cm("Eligible") })]);
    expect(wb.SheetNames).toContain("Not Eligible (Out of Scope)");
    expect(XLSX.utils.sheet_to_json(partSheet(wb, "Not Eligible (Out of Scope)"))).toEqual([]);
  });

  test("the Summary counts them per bucket — removed, never dropped", async () => {
    const text = textOfE(await build(), "Summary");
    expect(text).toContain("Not eligible (removed) — only CosmosMetadata isEligible \"Eligible\" is in scope");
    for (const b of ["Not Eligible", "In Progress", "Unknown", "Other"]) expect(text, b).toContain(`↳ ${b}`);
  });
});

test.describe("case log — leaving the main scope is NOT an upgrade to BA", () => {
  let file = "";
  const prev = process.env.CASE_LOG_PATH;
  test.beforeEach(() => {
    file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "case-log-")), "case-log.csv");
    process.env.CASE_LOG_PATH = file;
  });
  test.afterEach(() => {
    if (prev === undefined) delete process.env.CASE_LOG_PATH; else process.env.CASE_LOG_PATH = prev;
  });

  const piRow = (adID: string): PiRow => ({ adID, verdict: "failed", statusLabel: "Failed", errorDetails: "", failedSteps: [] } as PiRow);

  test("still in the pull but now Bug Fixing → Deferred; gone from the pull → Upgraded to BA", () => {
    const open = (m: string) => `${m},2026-09-01T10:00:00,2026-09-01T10:00:00,Open`;
    fs.writeFileSync(file, ["Merchant_ID,Case_Created_Timestamp,Case_Status_Timestamp,Current_Status",
      open("live-1"), open("live-2"), open("live-3"), open("now-bug-fixing"), open("left-the-pull")].join("\r\n") + "\r\n");
    const state: Record<string, string> = { "live-1": "Shipped", "live-2": "Shipped", "live-3": "Flighting", "now-bug-fixing": "Bug Fixing" };

    // The index run only scans the main scope now — the Bug Fixing merchant is not in `results`.
    const s = snapshotCaseLog(["live-1", "live-2", "live-3"].map(piRow), new Date("2026-09-11T12:00:00"), ad => state[ad] ?? "");

    const latest = latestByMerchant(loadCaseLog());
    expect(latest.get("now-bug-fixing")!.status).toBe("Deferred");
    expect(latest.get("left-the-pull")!.status).toBe("Upgraded to BA");
    expect(latest.get("live-1")!.status).toBe("Open");
    expect(s.deferred).toBe(1);
    expect(s.graduated).toBe(1);
  });

  test("a LIVE merchant still in the pull but no longer scanned (now NotEligible) is Deferred, never Upgraded to BA", () => {
    const open = (m: string) => `${m},2026-09-01T10:00:00,2026-09-01T10:00:00,Open`;
    fs.writeFileSync(file, ["Merchant_ID,Case_Created_Timestamp,Case_Status_Timestamp,Current_Status",
      open("live-1"), open("live-2"), open("live-3"), open("shipped-now-not-eligible")].join("\r\n") + "\r\n");
    const state: Record<string, string> = { "live-1": "Shipped", "live-2": "Shipped", "live-3": "Flighting", "shipped-now-not-eligible": "Shipped" };
    const s = snapshotCaseLog(["live-1", "live-2", "live-3"].map(piRow), new Date("2026-09-11T12:00:00"), ad => state[ad] ?? "");
    expect(latestByMerchant(loadCaseLog()).get("shipped-now-not-eligible")!.status).toBe("Deferred");
    expect(s.graduated).toBe(0);
  });

  test("the real case log is never touched by this spec", () => {
    expect(process.env.CASE_LOG_PATH).toBe(file);
    expect(file).not.toContain(path.join("tools", "data"));
  });
});
