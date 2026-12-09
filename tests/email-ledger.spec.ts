/**
 * tests/email-ledger.spec.ts
 *
 * The Email Tools batch is DERIVED: the first N pasted ids the ledger has no entry for.
 * What this pins:
 *   - sent / rejected / pending never fold into each other, per email type
 *   - a Clarity error can only exclude ids of the CURRENT batch — prose never becomes an id,
 *     and a short id is never matched inside a longer one
 *   - a `sent` is never downgraded to `rejected`; undo removes only what it was asked to
 *   - hub.html's inline copy of the error matcher agrees with idsNamedInError()
 *
 * Pure logic — no browser, no network. Run with: npm run test:unit
 */

import { test, expect } from "@playwright/test";
import fs from "fs";
import path from "path";
import { partitionQueue, idsNamedInError, markIds, unmarkIds, Ledger, clarityBanners, buildBatch, EMAIL_BASE,
  selectStream, EMAIL_STREAMS, CLARITY_MAX_URL, batchUrl } from "../tools/modules/email-ledger";

test.describe("live streams (2026-10-07, ops)", () => {
  const rows = [
    { AdID: "A.myshopify.com", Status: "Merchant Testing", IsJSEnabled: true,  Experience: "MCP" },
    { AdID: "b.myshopify.com", Status: "Merchant Testing", IsJSEnabled: null,  Experience: "BA" },
    { AdID: "a.myshopify.com", Status: "Merchant Testing" },                                 // duplicate
    { AdID: "c.myshopify.com", Status: "Blocked on Merchant", IsJSEnabled: false },
    { AdID: "d.myshopify.com", Status: "Blocked on Merchant", IsJSEnabled: "False" },
    { AdID: "e.myshopify.com", Status: "Blocked on Merchant", IsJSEnabled: "" },
    { AdID: "f.myshopify.com", Status: "Blocked on Merchant", IsJSEnabled: "Unknown" },
    { AdID: "g.myshopify.com", Status: "Blocked on Merchant", IsJSEnabled: true },
    { AdID: "",                Status: "Merchant Testing" },
    { AdID: "h.myshopify.com", Status: "Shipped", IsJSEnabled: false },                      // filter ignored
  ];

  test("Final = every Merchant Testing merchant, MCP and non-MCP, deduped", () => {
    const s = selectStream(rows, EMAIL_STREAMS.final);
    expect(s.ids).toEqual(["a.myshopify.com", "b.myshopify.com"]);
    expect(s.noId).toBe(1);
    expect(s.wrongStatus).toBe(6);
  });

  test("Script = Blocked on Merchant with JS EXPLICITLY false; blank/unknown is listed, never mailed", () => {
    const s = selectStream(rows, EMAIL_STREAMS.script);
    expect(s.ids).toEqual(["c.myshopify.com", "d.myshopify.com"]);
    expect(s.jsUnknown).toEqual(["e.myshopify.com", "f.myshopify.com"]);
    expect(s.jsTrue).toBe(1);
  });

  test("Script · MCP Shipped = MCP AND Shipped AND JS explicitly false; same Script email + ledger", () => {
    const shipped = [
      { AdID: "m1.myshopify.com", Status: "Shipped", Experience: "MCP", IsJSEnabled: false },
      { AdID: "m2.myshopify.com", Status: "Shipped", Experience: "MCP", IsJSEnabled: true },
      { AdID: "m3.myshopify.com", Status: "Shipped", Experience: "MCP", IsJSEnabled: null },
      { AdID: "b1.myshopify.com", Status: "Shipped", Experience: "BA",  IsJSEnabled: false },   // not MCP
      { AdID: "b2.myshopify.com", Status: "Shipped",                    IsJSEnabled: false },   // Experience unknown ≠ MCP
      { AdID: "m4.myshopify.com", Status: "Flighting", Experience: "MCP", IsJSEnabled: false },
    ];
    const s = selectStream(shipped, EMAIL_STREAMS.script_mcp_shipped);
    expect(s.ids).toEqual(["m1.myshopify.com"]);
    expect(s.jsTrue).toBe(1);
    expect(s.jsUnknown).toEqual(["m3.myshopify.com"]);
    expect(s.wrongExperience).toBe(2);
    expect(s.wrongStatus).toBe(1);
    expect(EMAIL_STREAMS.script_mcp_shipped.type).toBe(EMAIL_STREAMS.script.type);
  });

  test("Final Follow-up is coming soon — disabled, no population", () => {
    expect(EMAIL_STREAMS.followup.enabled).toBe(false);
    expect(EMAIL_STREAMS.followup.status).toBeUndefined();
  });
});

const AT = "2026-10-05T00:00:00.000Z";

test("pending = pasted minus ledger, in paste order, per type", () => {
  const l: Ledger = {};
  markIds(l, "final", ["b.myshopify.com"], "sent", undefined, AT);
  markIds(l, "final", ["c.myshopify.com"], "rejected", "already sent", AT);
  markIds(l, "script", ["a.myshopify.com"], "sent", undefined, AT);
  const q = ["a.myshopify.com", "B.myshopify.com", "c.myshopify.com", "d.myshopify.com", "a.myshopify.com"];
  expect(partitionQueue(q, l, "final")).toEqual({
    pending: ["a.myshopify.com", "d.myshopify.com"], sent: ["b.myshopify.com"], rejected: ["c.myshopify.com"],
  });
  expect(partitionQueue(q, l, "script").pending).toEqual(["b.myshopify.com", "c.myshopify.com", "d.myshopify.com"]);
});

test("error text matches only ids of the batch, whole-token", () => {
  const batch = ["a.myshopify.com", "aa.myshopify.com", "https-shop.com", "already"];
  const err = "Email already sent for: aa.myshopify.com, HTTPS-SHOP.COM. See https://clarity.microsoft.com/x";
  expect(idsNamedInError(err, batch)).toEqual(["aa.myshopify.com", "https-shop.com", "already"]);
  expect(idsNamedInError(err, ["a.myshopify.com"])).toEqual([]);
  expect(idsNamedInError("", batch)).toEqual([]);
});

test("sent is never downgraded; undo removes only the asked outcome", () => {
  const l: Ledger = {};
  expect(markIds(l, "final", ["a.myshopify.com", "b.myshopify.com"], "sent", undefined, AT)).toEqual({ added: 2, kept: 0 });
  expect(markIds(l, "final", ["a.myshopify.com", "c.myshopify.com"], "rejected", "x", AT)).toEqual({ added: 1, kept: 1 });
  expect(l["final|a.myshopify.com"].outcome).toBe("sent");
  expect(unmarkIds(l, "final", "all", "rejected")).toEqual({ removed: 1 });
  expect(Object.keys(l).sort()).toEqual(["final|a.myshopify.com", "final|b.myshopify.com"]);
  expect(unmarkIds(l, "final", ["a.myshopify.com"], "rejected")).toEqual({ removed: 0 });
  expect(unmarkIds(l, "final", ["a.myshopify.com"], "sent")).toEqual({ removed: 1 });
});

test("hub.html's error matcher agrees with idsNamedInError()", () => {
  const html = fs.readFileSync(path.join(process.cwd(), "tools/public/hub.html"), "utf8");
  const m = /const tokens = new Set\(text([\s\S]*?)\);\s*const named = batch\.filter\(d => tokens\.has\(d\)\);/.exec(html);
  expect(m, "emExcludeFromError matcher not found in hub.html").not.toBeNull();
  const hub = new Function("text", "batch", `const tokens = new Set(text${m![1]}); return batch.filter(d => tokens.has(d));`) as
    (t: string, b: string[]) => string[];
  const batch = ["a.myshopify.com", "aa.myshopify.com", "https-shop.com", "x-y.com"];
  for (const err of ["already sent: aa.myshopify.com;HTTPS-SHOP.COM.", "​a.myshopify.com", "(x-y.com) failed", "nothing"]) {
    expect(hub(err, batch)).toEqual(idsNamedInError(err, batch));
  }
});

test("hub.html batch is capped by URL LENGTH as well as count", () => {
  const html = fs.readFileSync(path.join(process.cwd(), "tools/public/hub.html"), "utf8");
  const a = html.indexOf("function emCurrentBatch()"), b = html.indexOf("function emBuildUrl()");
  expect(a).toBeGreaterThan(-1);
  const base = { final: "https://clarity.microsoft.com/admin/ba/baEmailFinal" };
  const batchOf = (ids: string[], size: number, max: number) =>
    new Function("EM_BASE", "emPending", "emLedgerOk", "emBatchSize", "emMaxUrl", "emActiveType",
      html.slice(a, b) + "; return emCurrentBatch();")(base, () => ids, true, size, max, "final") as string[];
  const long  = Array.from({ length: 600 }, (_, i) => `store-with-a-fairly-long-name-${i}.myshopify.com`);
  const short = Array.from({ length: 600 }, (_, i) => `s${i}.myshopify.com`);
  const cut = batchOf(long, 250, 8000);
  expect(cut.length).toBeLessThan(250);
  expect((base.final + "?adIds=" + cut.join(",")).length).toBeLessThanOrEqual(8000);
  expect(batchOf(short, 250, 8000)).toHaveLength(250);
  expect(batchOf(long, 250, 8000, )).toEqual(long.slice(0, cut.length));   // paste order kept
});

// The 2026-10-05 Final batch: Clarity's red banner named 42 of the 250 ids.
const BANNER_IDS = ["z9btpy-mt.myshopify.com", "8z2gl4-tp.myshopify.com", "shop-daaafe.myshopify.com", "brandcc55-it",
  "brand1300-com", "branda121-com", "jcks35-r7.myshopify.com"];
const BATCH = [...BANNER_IDS, "shop-372d50.myshopify.com", "novesample-sk", "brande666-com", "8lrd8o-73.myshopify.com"];

test("clarityBanners reads ONLY each banner's line, and files each by its own wording", () => {
  const batch = [...BATCH, "shop-2a0316.myshopify.com"];
  const page = "Final Email\nFinal email already sent for: " + BANNER_IDS.join(", ")
    + "\nNo project found for: shop-2a0316.myshopify.com"
    + "\nRecipients\n" + batch.join("\n") + "\nSend";
  const hits = clarityBanners(page, batch)!;
  expect(hits.map(h => [h.outcome, h.ids])).toEqual([
    ["sent", BANNER_IDS],
    ["rejected", ["shop-2a0316.myshopify.com"]],
  ]);
  expect(clarityBanners("Final Email\nRecipients\n" + batch.join("\n"), batch)).toBeUndefined();
  expect(clarityBanners("No project found for: zzz.myshopify.com", batch)![0].ids).toEqual([]);
});

test("buildBatch (server) and emCurrentBatch (hub.html) cut the same batch", () => {
  const html = fs.readFileSync(path.join(process.cwd(), "tools/public/hub.html"), "utf8");
  const a = html.indexOf("function emCurrentBatch()"), b = html.indexOf("function emBuildUrl()");
  const hub = (ids: string[], size: number, max: number) =>
    new Function("EM_BASE", "emPending", "emLedgerOk", "emBatchSize", "emMaxUrl", "emActiveType",
      html.slice(a, b) + "; return emCurrentBatch();")(EMAIL_BASE, () => ids, true, size, max, "final") as string[];
  const ids = Array.from({ length: 700 }, (_, i) => (i % 3 ? `s${i}.myshopify.com` : `store-with-a-long-name-${i}.myshopify.com`));
  for (const [size, max] of [[250, 8000], [250, 4000], [100, 100000], [1, 500]] as const) {
    expect(hub(ids, size, max)).toEqual(buildBatch(ids, EMAIL_BASE.final, size, max));
  }
});

test("URL cap: Clarity 431s past ~8 KB of headers — server and hub.html share one cap (2026-11-09)", () => {
  const html = fs.readFileSync(path.join(process.cwd(), "tools/public/hub.html"), "utf8");
  expect(CLARITY_MAX_URL).toBeLessThan(6278);   // measured: 6,278 chars refused, 6,252 loaded
  expect(html).toContain(`const EM_MAX_URL_CAP = ${CLARITY_MAX_URL};`);
  expect(html).toMatch(new RegExp(`id="em-max-url"[^>]*max="${CLARITY_MAX_URL}"[^>]*value="${CLARITY_MAX_URL}"`));
  const long = Array.from({ length: 300 }, (_, i) => `store-${String(i).padStart(4, "0")}-abcdef.myshopify.com`);
  expect(batchUrl("script", buildBatch(long, EMAIL_BASE.script, 250, CLARITY_MAX_URL)).length).toBeLessThanOrEqual(CLARITY_MAX_URL);
});
