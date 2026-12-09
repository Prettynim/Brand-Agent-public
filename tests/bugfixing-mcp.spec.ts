/**
 * tests/bugfixing-mcp.spec.ts
 *
 * "Bug Fixing as MCP. These usually test failed and other issues might have. I may need to
 * retrigger or validate the test run." (2026-11-12, ops.) Pinned here:
 *
 *   1. the dataset pulls Bug Fixing · MCP only, retrigger-only, own baseline, the bugfix workbook;
 *   2. the ladder — one fixture per rung, first match wins, UNKNOWN never a verdict;
 *   3. test freshness: a fix AFTER the failing test makes it STALE (re-run), no time is UNKNOWN;
 *   4. JS disabled never reads FIX TEST; MOVE only after a pass newer than the Bug Fixing entry;
 *   5. the workbook carries the worklist (the Test Runner Queue was archived with the Test Runner, 2026-12-02);
 *   6. `stateStay` is `blockedStay`'s rule; the fixer segment is band 5;
 *   7. issue-tracker's Test category is never NEW against a snapshot that did not track it.
 */

import { test, expect } from "@playwright/test";
import * as XLSX from "xlsx";
import { buildOutputExcel, categorize, LIVE_DATASETS, msPrioritiesOf } from "../tools/modules/mcp-validation";
import { bugFixAction, testFreshness, type BugFixInput } from "../tools/modules/bug-fixing";
import { stateStay, blockedStay, type StateChange } from "../tools/modules/discussion-scraper";
import { MF_SEG_BAND, SEGMENTS } from "../tools/modules/merchant-fixer";
import { buildIssueSnap, diffIssueSnaps, type IssueSnap } from "../tools/modules/issue-tracker";
import type { PiRow } from "../tools/modules/product-index";

const base: BugFixInput = {
  read: true, discussionRead: true, jsDisabled: "", missing: [], enrichment: "Completed",
  test: { status: "fail", finishedAt: "2026-11-10T10:00:00Z", unavailable: "" },
  lastFixAt: "", lastFixWhat: "", enteredAt: "2026-11-10T10:01:00Z", green: true, notGreen: "",
};
const act = (o: Partial<BugFixInput>) => bugFixAction({ ...base, ...o }).action;

test("dataset: Bug Fixing · MCP only, retrigger-only, own baseline, bugfix workbook, P5", () => {
  const ds = LIVE_DATASETS.bugfixing_mcp;
  expect(ds.statuses).toEqual(["Bug Fixing"]);
  expect(ds.experience).toBe("MCP");
  expect(ds).toMatchObject({ retriggerOnly: true, workbook: "bugfix", baseline: "own", daily: true, persist: false });
  const r = categorize([
    { AdID: "a.myshopify.com", Status: "Bug Fixing", Experience: "MCP", CosmosMetadata: "{}" },
    { AdID: "b.myshopify.com", Status: "Merchant Testing", Experience: "MCP", CosmosMetadata: "{}" },
  ], { sheetName: "Index", sheetNames: ["Index"], reupload: false, population: ds.population, datasetLabel: ds.label,
       retriggerStates: ds.statuses, workbook: "bugfix" });
  expect(r.inScopeAdIds).toEqual(["a.myshopify.com"]);
  expect(r.retriggerOnly).toMatchObject({ priorities: [5], workbook: "bugfix" });
  expect(msPrioritiesOf(r)).toEqual([5]);
});

test("ladder: each rung, first match wins", () => {
  expect(act({ read: false })).toBe("UNKNOWN — re-pull");
  expect(act({ merchantSide: { label: "Store gone", determined: true, action: "x" } })).toBe("MOVE to Blocked on Merchant");
  expect(act({ merchantSide: { label: "Non-JSON page", determined: false, action: "x" } })).toBe("MERCHANT-SIDE — confirm first");
  expect(act({ discussionRead: false })).toBe("UNKNOWN — re-pull");
  expect(act({ jsDisabled: "Portal IsJSEnabled = false" })).toBe("SCRIPT EMAIL — JS disabled");
  expect(act({ failedStep: { name: "ProductIngestion", error: "boom" } })).toBe("FIX STEP");
  expect(act({ missing: [{ step: "WebhookRegistration", stepKey: "WebhookRegistration", fire: true, guard: "Yes", why: "" }] })).toBe("RETRIGGER STEP");
  expect(act({ missing: [{ step: "EntryPoint", stepKey: "EntryPoint", fire: false, guard: "No — already triggered", why: "" }] })).toBe("INVESTIGATE STEP — held");
  expect(act({ enrichment: "Failed" })).toBe("RETRIGGER ENRICHMENT");
  expect(act({ enrichment: "InProgress" })).toBe("WAIT — enrichment running");
  expect(act({ test: { status: undefined, finishedAt: "", unavailable: "" } })).toBe("UNKNOWN — re-pull");
  expect(act({ test: { status: "not_run", finishedAt: "", unavailable: "" } })).toBe("RE-RUN TEST");
  expect(act({})).toBe("FIX TEST — real failure");
  expect(act({ green: false, notGreen: "Enrichment Missing" })).toBe("FIX CONFIG — not green");
});

test("freshness: a fix after the failing test is STALE → re-run; no test time is UNKNOWN, never fresh", () => {
  expect(testFreshness({ test: base.test, lastFixAt: "" })).toBe("FRESH");
  expect(testFreshness({ test: base.test, lastFixAt: "2026-11-11T00:00:00Z" })).toBe("STALE");
  expect(testFreshness({ test: { ...base.test, finishedAt: "" }, lastFixAt: "" })).toBe("UNKNOWN");
  expect(act({ lastFixAt: "2026-11-11T00:00:00Z", lastFixWhat: "onboarding:ProductIngestion (hub ledger)" })).toBe("RE-RUN TEST");
  const unknown = bugFixAction({ ...base, test: { ...base.test, finishedAt: "" } });
  expect(unknown.action).toBe("FIX TEST — real failure");
  expect(unknown.why).toMatch(/UNKNOWN/);
});

test("pass: MOVE only when the pass is newer than the Bug Fixing entry; not green waits", () => {
  const pass = { status: "pass" as const, finishedAt: "2026-11-11T10:00:00Z", unavailable: "" };
  expect(act({ test: pass })).toBe("MOVE to Merchant Testing");
  expect(act({ test: pass, enteredAt: "2026-11-12T00:00:00Z" })).toBe("RE-RUN TEST");
  expect(act({ test: pass, green: false, notGreen: "BrandVoice not enabled" })).toBe("WAIT — not green");
  expect(bugFixAction({ ...base, test: pass, enteredAt: undefined }).why).toMatch(/UNKNOWN/);
});

test("stateStay is blockedStay's rule; the fixer can reach Bug Fixing · MCP at band 5", () => {
  const ch: StateChange[] = [
    { from: "Merchant Testing", to: "Blocked on Merchant", via: "manual", reason: "No JS", user: "ops", ts: "2026-11-01T00:00:00Z" },
    { from: "Blocked on Merchant", to: "Merchant Testing", via: "tests_finished_pass", reason: "", user: "tests_finished_notification_processor", ts: "2026-11-02T00:00:00Z" },
  ];
  expect(stateStay(ch, s => /^blocked on/i.test(s), 0)).toEqual(blockedStay(ch, 0));
  const bf: StateChange[] = [{ from: "Merchant Testing", to: "Bug Fixing", via: "tests_finished_fail", reason: "", user: "tests_finished_notification_processor", ts: "2026-11-05T00:00:00Z" }];
  expect(stateStay(bf, s => s === "Bug Fixing", 0)).toMatchObject({ enteredAt: "2026-11-05T00:00:00Z", fromState: "Merchant Testing", ongoing: true });
  expect(MF_SEG_BAND.bug_fixing_mcp).toBe(5);
  expect(SEGMENTS.bug_fixing_mcp.requireExperience).toBe("MCP");
});

test("workbook: Summary + Bug Fixing Worklist; no Test Runner Queue since the Test Runner was archived", async () => {
  const ds = LIVE_DATASETS.bugfixing_mcp;
  const r = categorize([
    { AdID: "fix.myshopify.com", Status: "Bug Fixing", Experience: "MCP", CosmosMetadata: "{}", EnrichmentStage2Status: "Completed", IsBrandVoiceEnabled: "true", IsClientConfigEnabled: "true", Platform: "Shopify" },
    { AdID: "rerun.myshopify.com", Status: "Bug Fixing", Experience: "MCP", CosmosMetadata: "{}", EnrichmentStage2Status: "Completed", IsBrandVoiceEnabled: "true", IsClientConfigEnabled: "true", Platform: "Shopify" },
    { AdID: "unread.myshopify.com", Status: "Bug Fixing", Experience: "MCP", CosmosMetadata: "{}", EnrichmentStage2Status: "Completed", Platform: "Shopify" },
  ], { sheetName: "Index", sheetNames: ["Index"], reupload: false, population: ds.population, datasetLabel: ds.label,
       retriggerStates: ds.statuses, workbook: "bugfix" });
  const p = (o: Partial<PiRow> & { adID: string }): PiRow => ({ verdict: "pass", statusLabel: "", errorDetails: "", failedSteps: [], missingRequired: [],
    manualTriggers: [], discussionRead: true, readinessEnrichmentStatus: "Completed", ...o } as PiRow);
  const buf = await buildOutputExcel(r, [
    p({ adID: "fix.myshopify.com", testStatus: "fail", testFinishedAt: "2026-11-10T10:00:00Z" }),
    p({ adID: "rerun.myshopify.com", testStatus: "not_run" }),
  ]);
  const wb = XLSX.read(buf, { type: "buffer" });
  expect(wb.SheetNames.slice(0, 2)).toEqual(["Summary", "Bug Fixing Worklist"]);
  expect(wb.SheetNames).not.toContain("Test Runner Queue");
  const wl = XLSX.utils.sheet_to_json<Record<string, string>>(wb.Sheets["Bug Fixing Worklist"], { defval: "" });
  expect(Object.fromEntries(wl.map(x => [x.adID, x.Action]))).toEqual({
    "fix.myshopify.com": "FIX TEST — real failure", "rerun.myshopify.com": "RE-RUN TEST", "unread.myshopify.com": "UNKNOWN — re-pull",
  });
  // The Waitlisted workbook is unchanged — no worklist there.
  const w = LIVE_DATASETS.waitlisted_retrigger;
  const rw = categorize([{ AdID: "w.myshopify.com", Status: "Waitlisted", Experience: "MCP", CosmosMetadata: "{}" }],
    { sheetName: "Index", sheetNames: ["Index"], reupload: false, population: w.population, datasetLabel: w.label, retriggerStates: w.statuses });
  const wbw = XLSX.read(await buildOutputExcel(rw, []), { type: "buffer" });
  expect(wbw.SheetNames).not.toContain("Bug Fixing Worklist");
});

test("issue-tracker: a failed test is tracked, JS-disabled is not, and an older snapshot never makes it NEW", () => {
  const pr = (adID: string, o: Partial<PiRow> = {}): PiRow => ({ adID, verdict: "pass", statusLabel: "", errorDetails: "", missingRequired: [], ...o } as PiRow);
  const cur = buildIssueSnap("ds", "", { a: "Bug Fixing", b: "Bug Fixing" }, ["a", "b"],
    [pr("a", { testStatus: "fail" }), pr("b", { testStatus: "fail" })], "2026-11-12T00:00:00.000Z", new Set(["b"]));
  expect(cur.issues).toEqual({ a: ["Test|failed"] });
  const old: IssueSnap = { ts: "2026-11-11T00:00:00.000Z", dataset: "ds", population: "", pulled: { a: "Bug Fixing" }, read: ["a"], unread: [], issues: {} };
  expect(diffIssueSnaps(old, cur, []).rows).toEqual([]);
  expect(diffIssueSnaps({ ...old, cats: cur.cats }, cur, []).rows.map(r => r.outcome)).toEqual(["NEW"]);
});
