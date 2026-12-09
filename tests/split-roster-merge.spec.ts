/**
 * tests/split-roster-merge.spec.ts
 *
 * "I am trying to less loading on MCP … 1. MCP Merchant Testing/Shipped(+Flighting)
 * 2. MCP/Non-MCP Processing 3. Non-MCP Merchant testing … I want [it] reflect on our GUI
 * Report and Daily change as well." (2026-10-14, ops.)
 *
 * A split run reads SOME states. Written as-is into the daily roster, every MCP merchant in
 * another state would read as "Upgraded to BA". So a split run MERGES: its states are
 * refreshed, every other MCP merchant is CARRIED, membership comes from a complete list-only
 * MCP pull, and a carried row is never a reading (it does not extend a blocker's age).
 *
 * Pure logic — no browser, no network. Run with: npm run test:unit
 */

import { test, expect } from "@playwright/test";
import { mergeRoster, stateCompareOf, type RosterSnap } from "../tools/modules/index-snapshot";
import { dailyTriage } from "../tools/modules/daily-triage";
import { triageScope } from "../tools/modules/mcp-validation";

const base: RosterSnap = {
  ts: "2026-10-13T18:00:00",
  rows:   { ship: "Completed", proc: "NotStarted", bug: "Failed", gone: "Completed" },
  states: { ship: "Shipped", proc: "Processing", bug: "Bug Fixing", gone: "Shipped" },
  issues: { proc: "missing:Collection Ingestion", ship: "enrichment:Failed" },
};
const LIVE = ["Merchant Testing", "Shipped", "Flighting"];

test.describe("mergeRoster", () => {
  const run = {
    rows: { ship: "Failed", fl: "Completed" },
    issues: { ship: "enrichment:Failed" },
    coverage: LIVE,
    // `gone` is absent from the COMPLETE MCP list ⇒ it left MCP. `bug` is still on MCP.
    mcpList: { ship: "Shipped", fl: "Flighting", proc: "Processing", bug: "Bug Fixing" },
  };

  test("covered states take the run's row; other MCP states are CARRIED, not dropped", () => {
    const m = mergeRoster(base, false, run);
    expect(m.rows.ship).toBe("Failed");          // read now
    expect(m.rows.fl).toBe("Completed");         // new, read now
    expect(m.rows.proc).toBe("NotStarted");      // carried
    expect(m.rows.bug).toBe("Failed");           // carried — NOT an "Upgraded to BA"
    expect(m.carried).toBe(2);
    expect(m.issues.proc).toBe("missing:Collection Ingestion");   // carried signature
  });

  test("only absence from the MCP list removes a merchant — that is the BA upgrade", () => {
    const m = mergeRoster(base, false, run);
    expect("gone" in m.rows).toBe(false);
    // …and the Shipped panel counts it as the one upgrade, `bug` as nothing at all.
    const sc = stateCompareOf(base, { ts: "x", rows: m.rows, states: m.states });
    expect(sc.baUpgrade).toBe(1);
    expect(sc.leftShipped).toBe(0);
  });

  test("readStates: a prior-day base starts fresh; same-day runs accumulate; a same-day full pull read all", () => {
    expect(mergeRoster(base, false, run).readStates).toEqual(LIVE);
    const morning: RosterSnap = { ...base, readStates: ["Processing"] };
    expect(mergeRoster(morning, true, run).readStates).toEqual(["Processing", ...LIVE]);
    // `base` has no readStates ⇒ today's full MCP pull wrote it ⇒ everything was read today.
    expect(mergeRoster(base, true, run).readStates).toBeUndefined();
  });
});

test.describe("TODAY scoped to the split run's population", () => {
  const deps = (snap: Record<string, string>) => ({
    readIssueSnapshot: () => snap, issueHistoryDays: () => ({ days: 1, capped: false }),
  });

  test("a non-MCP merchant is carried with UNKNOWN age, never NEW; another run's baseline entry is never RESOLVED here", () => {
    const scope = triageScope({
      states: ["Processing"],
      mcpList: { mp: "Processing", ship: "Shipped" },
      yesterdayStates: { mp: "Processing", ship: "Shipped", moved: "Processing" },
    });
    const t = dailyTriage({
      merchants: [
        { adID: "mp",  state: "Processing", platform: "Shopify", agentKind: "" },
        { adID: "non", state: "Processing", platform: "Shopify", agentKind: "" },   // non-MCP
      ],
      // No PiRow ⇒ "not indexed" — a blocker row for both, which is all this test needs.
      piByAd: new Map(),
      fleetWide: new Set(), msRows: [], today: "2026-10-14",
      ...scope,
    }, deps({ ship: "enrichment:Failed", moved: "missing:X" }));
    expect(t.baselineKnown).toBe(true);
    expect(t.newToday.map(r => r.adID)).not.toContain("non");
    expect(t.carried.find(r => r.adID === "non")?.since).toBe("UNKNOWN");
    expect(t.baselineNote).toMatch(/outside the MCP baseline/);
    // `ship` is the Shipped run's; `moved` was Processing yesterday and left MCP ⇒ ours.
    expect(t.resolved.map(r => r.adID)).toEqual(["moved"]);
  });
});
