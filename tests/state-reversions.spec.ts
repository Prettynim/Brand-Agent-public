/**
 * tests/state-reversions.spec.ts
 *
 * Unit tests for the blocked-episode / reversion layer in discussion-scraper.ts.
 *
 * The Discussion is the only surface that timestamps a state transition, so these
 * three questions have exactly one answer in the codebase:
 *   - when did this merchant go INTO Blocked on Merchant,
 *   - when did it come back OUT (the Blocked -> Shipped timestamp),
 *   - when did it last REVERT (a progressed merchant falling back into a block).
 *
 * The rules under test:
 *   - a sync bounce (flighting_sync / brand_data_sql_sync) is reconciliation noise,
 *     never a block and never a reversion,
 *   - Processing -> Blocked is a FIRST block, not a regression,
 *   - "never blocked", "still blocked" and "not read" are three different answers
 *     and none of them is a blank cell or a 0.
 *
 * Pure logic — no browser, no network. Run with: npm run test:unit
 */

import { test, expect } from "@playwright/test";
import * as XLSX from "xlsx";
import {
  parseStatusChanges, blockedStay, reversions, blockedCells, reversionCells,
  formatBlockedDwell, buildDsExcel, regressions, type StateChange, type DsRow,
} from "../tools/modules/discussion-scraper";

const NOW = Date.parse("2026-09-16T12:00:00Z");
const at  = (iso: string) => new Date(iso).toISOString();

const chg = (from: string, to: string, iso: string, via = "manual", reason = "", user = "ops"): StateChange =>
  ({ from, to, via, reason, user, ts: at(iso) });

/** Shipped -> blocked -> back to Shipped. The shape the whole feature exists for. */
const roundTrip: StateChange[] = [
  chg("Processing",          "Merchant Testing",    "2026-09-01T09:00:00Z", "rai_callback_received"),
  chg("Merchant Testing",    "Shipped",             "2026-09-03T10:00:00Z", "tests_finished_pass"),
  chg("Shipped",             "Blocked on Merchant", "2026-09-10T08:00:00Z"),
  chg("Blocked on Merchant", "Shipped",             "2026-09-12T14:30:00Z"),
];

// ── The episode ───────────────────────────────────────────────────────────────

test.describe("blockedStay", () => {
  test("carries both timestamps and where it went back to", () => {
    const s = blockedStay(roundTrip, NOW)!;
    expect(s.blockState).toBe("Blocked on Merchant");
    expect(s.fromState).toBe("Shipped");
    expect(s.enteredAt).toBe(at("2026-09-10T08:00:00Z"));
    expect(s.unblockedAt).toBe(at("2026-09-12T14:30:00Z"));
    expect(s.toState).toBe("Shipped");
    expect(s.ongoing).toBe(false);
    expect(formatBlockedDwell(s)).toBe("2d 6h → Shipped");
  });

  test("still blocked means the dwell runs to now, and says so", () => {
    const s = blockedStay(roundTrip.slice(0, 3), NOW)!;
    expect(s.ongoing).toBe(true);
    expect(s.unblockedAt).toBe("");
    expect(formatBlockedDwell(s)).toBe("6d 4h (still blocked)");
  });

  test("the LAST episode wins — an old block is not the one ops is working", () => {
    const s = blockedStay([
      ...roundTrip,
      chg("Shipped", "Blocked on Merchant", "2026-09-15T11:00:00Z"),
    ], NOW)!;
    expect(s.enteredAt).toBe(at("2026-09-15T11:00:00Z"));
    expect(s.ongoing).toBe(true);
  });

  test("a sync bounce never opens an episode", () => {
    expect(blockedStay([
      chg("Shipped", "Blocked on Merchant", "2026-09-10T08:00:00Z", "flighting_sync"),
    ], NOW)).toBeNull();
  });

  test("Blocked on Merchant to Blocked on Safety does not end the episode", () => {
    const s = blockedStay([
      chg("Shipped",             "Blocked on Merchant", "2026-09-10T08:00:00Z"),
      chg("Blocked on Merchant", "Blocked on Safety",   "2026-09-11T08:00:00Z"),
      chg("Blocked on Safety",   "Shipped",             "2026-09-13T08:00:00Z"),
    ], NOW)!;
    expect(s.enteredAt).toBe(at("2026-09-10T08:00:00Z"));   // the episode started here
    expect(s.blockState).toBe("Blocked on Safety");          // …and this is where it sat
    expect(s.unblockedAt).toBe(at("2026-09-13T08:00:00Z"));
  });

  test("never blocked is null — not a zero-length block", () => {
    expect(blockedStay(roundTrip.slice(0, 2), NOW)).toBeNull();
    expect(blockedStay([], NOW)).toBeNull();
  });

  test("an unreadable timestamp is UNKNOWN, never 0m", () => {
    const bad: StateChange = { from: "Shipped", to: "Blocked on Merchant", via: "manual", reason: "", user: "ops", ts: "not-a-date" };
    const s = blockedStay([bad], NOW)!;
    expect(Number.isNaN(s.durationMs)).toBe(true);
    expect(formatBlockedDwell(s)).toBe("unknown — timestamp unreadable");
  });
});

// ── The reversions ────────────────────────────────────────────────────────────

test.describe("reversions", () => {
  test("a progressed merchant falling back into a block is a reversion", () => {
    const r = reversions(roundTrip);
    expect(r).toHaveLength(1);
    expect(r[0].from).toBe("Shipped");
    expect(r[0].to).toBe("Blocked on Merchant");
    expect(r[0].at).toBe(at("2026-09-10T08:00:00Z"));
  });

  test("Merchant Testing counts — it is a progressed state (P2)", () => {
    const r = reversions([chg("Merchant Testing", "Blocked on Merchant", "2026-09-10T08:00:00Z")]);
    expect(r).toHaveLength(1);
    expect(r[0].kind).toBe("regression");
  });

  // Measured against 80 live blocked merchants: only 1 came straight from P1/P2, so a
  // regression-only list reads "nothing happened" while thousands sit blocked. Every
  // event is kept and NAMED instead.
  test("a block from Processing is kept and named a demotion, not dropped", () => {
    const r = reversions([chg("Processing", "Blocked on Merchant", "2026-09-10T08:00:00Z")]);
    expect(r).toHaveLength(1);
    expect(r[0].kind).toBe("demotion");
    expect(regressions(r)).toHaveLength(0);
  });

  test("a block from Waitlisted / Pending Analysis is kept as pre-onboarding", () => {
    for (const from of ["Waitlisted", "Pending Analysis", "Bug Fixing"]) {
      const r = reversions([chg(from, "Blocked on Merchant", "2026-09-10T08:00:00Z")]);
      expect(r).toHaveLength(1);
      expect(r[0].kind).toBe("pre-onboarding");
    }
  });

  test("Blocked on Safety to Blocked on Merchant is not a new fall — it was already blocked", () => {
    expect(reversions([chg("Blocked on Safety", "Blocked on Merchant", "2026-09-10T08:00:00Z", "js_disabled_check")]))
      .toHaveLength(0);
  });

  test("the two counts answer different questions", () => {
    const revs = reversions([
      chg("Waitlisted", "Blocked on Merchant", "2026-09-05T08:00:00Z"),
      chg("Blocked on Merchant", "Shipped",    "2026-09-06T08:00:00Z"),
      chg("Shipped", "Blocked on Merchant",    "2026-09-14T08:00:00Z"),
    ]);
    const cells = reversionCells(revs);
    expect(cells.revertCount).toBe(2);       // every fall into a block
    expect(cells.regressionCount).toBe(1);   // …of which had reached P1/P2 first
  });
});

// ── The parser: the portal writes one event four ways ─────────────────────────

test.describe("parseStatusChanges", () => {
  const item = (text: string, ts = "2026-09-10T08:00:00Z") =>
    ({ id: 1, user: "brand_data_sql_sync", timestamp: ts, type: "status_change" as const, text });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const parse = (...texts: string[]) => parseStatusChanges(texts.map(t => item(t)) as any);

  // The bug this whole sheet was empty because of: an em-dash reason made the
  // destination state fail an end-of-string anchor, and the event was dropped
  // silently. Every real block carries one.
  test("an em-dash reason no longer swallows the event", () => {
    const [c] = parse('Status changed from "Merchant Testing" to "Blocked on Merchant" — No JS');
    expect(c.from).toBe("Merchant Testing");
    expect(c.to).toBe("Blocked on Merchant");
    expect(c.reason).toBe("No JS");
    expect(c.via).toBe("");
  });

  test("a reason that ENDS in a paren is a reason, not a trigger", () => {
    const [c] = parse('Status changed from "Shipped" to "Blocked on Merchant" — ProductIngestion (WooCommerce credentials not found for advertiser)');
    expect(c.to).toBe("Blocked on Merchant");
    expect(c.via).toBe("");
    expect(c.reason).toMatch(/^ProductIngestion \(WooCommerce credentials not found/);
  });

  test("a reason containing a plain hyphen survives", () => {
    const [c] = parse('Status changed from "Processing" to "Ready for Merchant" — Enrichment Stage 2: Completed - Sanity Passed');
    expect(c.to).toBe("Ready for Merchant");
    expect(c.reason).toBe("Enrichment Stage 2: Completed - Sanity Passed");
  });

  test("the trigger forms still parse, with and without the via prefix", () => {
    expect(parse('Status changed from "Processing" to "Merchant Testing" (via rai_callback)')[0].via).toBe("rai_callback");
    expect(parse('Status changed from "Processing" to "Merchant Testing" (rai_callback_received)')[0].via).toBe("rai_callback_received");
  });

  test("the unquoted CamelCase form parses", () => {
    const [c] = parse("Status changed from ReadyForMerchant to MerchantTesting");
    expect(c.from).toBe("ReadyForMerchant");
    expect(c.to).toBe("MerchantTesting");
  });

  test("a multi-line reason is kept whole", () => {
    const [c] = parse('Status changed from "Waitlisted" to "Blocked on Merchant" — ClosedPassword\nClosedPassword or ClosedUnavailable');
    expect(c.to).toBe("Blocked on Merchant");
    expect(c.reason).toContain("ClosedUnavailable");
  });

  test("an entry that carries a reason reaches blockedStay and the cells", () => {
    const changes = parse('Status changed from "Shipped" to "Blocked on Merchant" — ProductIngestion (credentials not found)');
    const stay = blockedStay(changes, NOW)!;
    expect(stay.reason).toMatch(/^ProductIngestion/);
    expect(blockedCells(stay).blockedReason).toMatch(/^ProductIngestion/);
  });

  test("a sync bounce is not a reversion", () => {
    expect(reversions([
      chg("Shipped", "Blocked on Merchant", "2026-09-10T08:00:00Z", "brand_data_sql_sync"),
    ])).toHaveLength(0);
  });

  test("every reversion is kept, oldest-first, and the newest is the reported one", () => {
    const r = reversions([
      chg("Shipped",             "Blocked on Merchant", "2026-09-05T08:00:00Z"),
      chg("Blocked on Merchant", "Shipped",             "2026-09-06T08:00:00Z"),
      chg("Shipped",             "Blocked on Merchant", "2026-09-14T08:00:00Z"),
    ]);
    expect(r.map(x => x.at)).toEqual([at("2026-09-05T08:00:00Z"), at("2026-09-14T08:00:00Z")]);
    expect(reversionCells(r).lastRevertAt).toContain("9/14/2026");
  });
});

// ── The cells: no blank ever, and UNKNOWN is never a verdict ──────────────────

test.describe("cells", () => {
  test("never blocked and not-read are different answers, both in words", () => {
    const never  = blockedCells(null);
    const unread = blockedCells(null, false);
    expect(never.blockState).toBe("never blocked");
    expect(unread.blockState).toMatch(/^unknown/);
    for (const v of [...Object.values(never), ...Object.values(unread)]) expect(v).not.toBe("");
  });

  test("an unread Discussion is never a reversion count of 0", () => {
    expect(reversionCells([], false).revertCount).toBe("unknown");
    expect(reversionCells([]).revertCount).toBe(0);
    expect(reversionCells([]).lastRevertAt).toMatch(/never blocked/);
  });

  test("the Blocked-to-Shipped timestamp is the cell, and an open block says so", () => {
    expect(blockedCells(blockedStay(roundTrip, NOW)).unblockedAt).toContain("9/12/2026");
    expect(blockedCells(blockedStay(roundTrip.slice(0, 3), NOW)).unblockedAt).toBe("still blocked");
  });
});

// ── End to end from the Discussion payload ────────────────────────────────────

test("parses a real Discussion payload (newest-first) end to end", () => {
  const items = [
    { id: 4, user: "ops", timestamp: "2026-09-12T14:30:00Z", type: "status_change" as const,
      text: 'Status changed from "Blocked on Merchant" to "Shipped" (manual)' },
    { id: 3, user: "ops", timestamp: "2026-09-10T08:00:00Z", type: "status_change" as const,
      text: 'Status changed from "Shipped" to "Blocked on Merchant" (manual)' },
    { id: 2, user: "x", timestamp: "2026-09-03T10:00:00Z", type: "status_change" as const,
      text: 'Status changed from "Merchant Testing" to "Shipped" (via tests_finished_pass)' },
    { id: 1, user: "x", timestamp: "2026-09-01T09:00:00Z", type: "comment" as const, text: "hello" },
  ];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const changes = parseStatusChanges(items as any);
  expect(changes.map(c => c.to)).toEqual(["Shipped", "Blocked on Merchant", "Shipped"]);

  const cells = { ...blockedCells(blockedStay(changes, NOW)), ...reversionCells(reversions(changes)) };
  expect(cells.blockState).toBe("Blocked on Merchant");
  expect(cells.blockedAt).toContain("9/10/2026");
  expect(cells.unblockedAt).toContain("9/12/2026");
  expect(cells.blockedDwell).toBe("2d 6h → Shipped");
  expect(cells.revertCount).toBe(1);
  expect(cells.lastRevert).toBe("Shipped→Blocked on Merchant [regression] (via manual)");
});

// ── The workbook ──────────────────────────────────────────────────────────────

const dsRow = (over: Partial<DsRow> = {}): DsRow => ({
  brand: "x.myshopify.com", mcp: "Yes", category: "OK", goLive: "", agentReady: "", baReady: "",
  processors: "none", reason: "", context: "", stateTimeline: "none", mtEnteredAt: "", mtDwell: "",
  ...blockedCells(null), ...reversionCells([]), reversionList: [], ...over,
});

const sheets = (rows: DsRow[]) => {
  const wb = XLSX.read(buildDsExcel(rows), { type: "buffer" });
  return { wb, aoa: (n: string) => XLSX.utils.sheet_to_json<string[]>(wb.Sheets[n], { header: 1 }) };
};

test("State Reversions is written even when EMPTY — no rows must read as nothing regressed", () => {
  const { wb, aoa } = sheets([dsRow()]);
  expect(wb.SheetNames).toContain("State Reversions");
  const rows = aoa("State Reversions");
  expect(rows[0]).toContain("Blocked From");
  expect(rows.flat().join(" ")).toMatch(/0 block event\(s\) across 0 brand\(s\)/);
});

test("a reversion lands on its own sheet with both timestamps and the block it is in", () => {
  const changes = parseStatusChanges([
    { id: 2, user: "ops", timestamp: "2026-09-12T14:30:00Z", type: "status_change",
      text: 'Status changed from "Blocked on Merchant" to "Shipped" (manual)' },
    { id: 1, user: "ops", timestamp: "2026-09-10T08:00:00Z", type: "status_change",
      text: 'Status changed from "Shipped" to "Blocked on Merchant" (manual)' },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ] as any);
  const revs = reversions(changes);
  const row  = dsRow({ ...blockedCells(blockedStay(changes, NOW)), ...reversionCells(revs), reversionList: revs });

  const { aoa } = sheets([row]);
  const line = aoa("State Reversions")[1].join(" | ");
  expect(line).toContain("Shipped");
  expect(line).toContain("Blocked on Merchant");
  expect(line).toContain("9/10/2026");   // reverted at, and blocked since
  expect(line).toContain("9/12/2026");   // came back out

  // …and the same answers are on All Results, from the same cell builders (one rule, two surfaces).
  const all = aoa("All Results");
  const i   = all[0].indexOf("Unblocked At");
  expect(i).toBeGreaterThan(-1);
  expect(all[1][i]).toContain("9/12/2026");
});

test("the sheet never claims a not-read Discussion had zero reversions", () => {
  const unread = dsRow({ mcp: "Error", ...blockedCells(null, false), ...reversionCells([], false) });
  const { aoa } = sheets([unread]);
  expect(aoa("State Reversions").flat().join(" ")).toMatch(/1 brand\(s\) had an unreadable Discussion/);
  const all = aoa("All Results");
  expect(all[1][all[0].indexOf("Blocks (all)")]).toBe("unknown");
});
