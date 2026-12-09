/**
 * Run-over-run issues (2026-11-11, ops): "after I retrigger, I want to see it gone on the next
 * run — missing/failed steps, Product Index / ingestion blocks, webhooks. A merchant no longer
 * in the export means I retriggered it or it resolved." LEFT / UNKNOWN are never resolved (§0).
 */
import { test, expect } from "@playwright/test";
import fs from "fs";
import os from "os";
import path from "path";
import {
  issueKeysOf, buildIssueSnap, diffIssueSnaps, judgeByRuns, writeIssueSnap, previousIssueSnap, type IssueSnap,
} from "../tools/modules/issue-tracker";
import { retriggerOutcomes } from "../tools/modules/retrigger-outcomes";
import type { PiRow } from "../tools/modules/product-index";
import type { LedgerEntry } from "../tools/modules/retrigger-guard";

const pi = (adID: string, o: Partial<PiRow> = {}): PiRow =>
  ({ adID, verdict: "pass", statusLabel: "", errorDetails: "", missingRequired: [], ...o });
const led = (adID: string, action: string, ts: string): LedgerEntry => ({ adID, action, ts, runId: "r", tool: "t", guarded: false });

test("issueKeysOf: index, webhook, missing, enrichment Failed; Fully Onboarded silences step errors", () => {
  const k = issueKeysOf(pi("a", { verdict: "not_reached", webhookVerdict: "missing", missingRequired: ["WebhookRegistration", "EnrichmentCompletion"],
    readinessEnrichmentStatus: "Failed" }), new Set());
  expect(k).toEqual(["Enrichment|Failed", "Missing Step|WebhookRegistration", "Product Index|not reached — ingestion blocked", "Webhook|missing"]);
  expect(issueKeysOf(pi("b", { onboardingFully: true, missingRequired: ["EntryPoint"] }), new Set())).toEqual([]);
  expect(issueKeysOf(pi("c", { missingRequired: ["MetadataUpdate"] }), new Set(["MetadataUpdate"]))).toEqual([]);
});

test("diff: resolved · still there · left the pull · UNKNOWN · new — and who was retriggered", () => {
  const prev = buildIssueSnap("ds", "", { a: "Processing", b: "Processing", c: "Processing", d: "Processing", e: "Processing" },
    ["a", "b", "c", "d", "e"], [
      pi("a", { webhookVerdict: "missing" }), pi("b", { missingRequired: ["ProductIngestion"] }),
      pi("c", { verdict: "failed" }), pi("d", { verdict: "failed" }), pi("e", { webhookVerdict: "registered" }),
    ], "2026-11-10T10:00:00.000Z");
  const cur = buildIssueSnap("ds", "", { a: "Processing", b: "Processing", d: "Processing", e: "Merchant Testing" },
    ["a", "b", "d", "e"], [
      pi("a", { webhookVerdict: "registered" }), pi("b", { missingRequired: ["ProductIngestion"] }), pi("d", { verdict: "fetch_error" }), pi("e", { webhookVerdict: "missing" }),
    ], "2026-11-11T10:00:00.000Z");
  const d = diffIssueSnaps(prev, cur, [led("a", "webhooks", "2026-11-10T12:00:00.000Z"), led("b", "onboarding:ProductIngestion", "2026-11-10T13:00:00.000Z")]);
  const o = Object.fromEntries(d.rows.map(r => [r.adID, r]));
  expect(o.a).toMatchObject({ outcome: "RESOLVED", cat: "Webhook", retriggered: "YES — this step" });
  expect(o.b).toMatchObject({ outcome: "STILL THERE", retriggered: "YES — this step" });
  expect(o.c).toMatchObject({ outcome: "LEFT THE PULL", stateNow: "(not in pull)" });
  expect(o.d).toMatchObject({ outcome: "UNKNOWN" });
  expect(o.e).toMatchObject({ outcome: "NEW", cat: "Webhook" });
  expect(d.resolvedAfterRetrigger).toBe(1);
  expect(d.stillAfterRetrigger).toBe(1);
});

test("store: the previous run is the newest one of the SAME dataset before now", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "iss-"));
  const s = (ds: string, ts: string): IssueSnap => ({ ts, dataset: ds, population: "", pulled: {}, read: [], unread: [], issues: {} });
  writeIssueSnap(s("All Processing", "2026-11-09T10:00:00.000Z"), root);
  writeIssueSnap(s("All Processing", "2026-11-10T10:00:00.000Z"), root);
  writeIssueSnap(s("MCP Only", "2026-11-10T11:00:00.000Z"), root);
  expect(previousIssueSnap("All Processing", "2026-11-11T00:00:00.000Z", root)?.ts).toBe("2026-11-10T10:00:00.000Z");
  expect(previousIssueSnap("Nope", "2026-11-11T00:00:00.000Z", root)).toBeUndefined();
});

test("Report: a retrigger is judged by the first run that READ the merchant after it", () => {
  const snap = (ts: string, issues: Record<string, string[]>, pulled = { "a.myshopify.com": "Shipped" }): IssueSnap =>
    ({ ts, dataset: "ds", population: "", pulled, read: Object.keys(pulled), unread: [], issues });
  const before = snap("2026-11-09T00:00:00.000Z", { "a.myshopify.com": ["Missing Step|ProductIngestion"] });
  const fixed  = snap("2026-11-10T00:00:00.000Z", {});
  const t = "2026-11-09T12:00:00.000Z";
  expect(judgeByRuns("a.myshopify.com", "onboarding:ProductIngestion", t, [before, fixed]).verdict).toBe("resolved");
  const still = snap("2026-11-10T00:00:00.000Z", { "a.myshopify.com": ["Missing Step|ProductIngestion"] });
  expect(judgeByRuns("a.myshopify.com", "onboarding:ProductIngestion", t, [before, still]).verdict).toBe("still_there");
  const gone = snap("2026-11-10T00:00:00.000Z", {}, {} as Record<string, string>);
  expect(judgeByRuns("a.myshopify.com", "onboarding:ProductIngestion", t, [before, gone]).verdict).toBe("left");
  expect(judgeByRuns("a.myshopify.com", "onboarding:ProductIngestion", t, [before]).verdict).toBe("no_run_since");

  const r = retriggerOutcomes([led("a.myshopify.com", "onboarding:ProductIngestion", t)], {}, 14, "2026-11-11", [before, still]);
  expect(r.total).toMatchObject({ merchants: 1, stillMissing: 1, resolved: 0 });
  const r2 = retriggerOutcomes([led("a.myshopify.com", "onboarding:ProductIngestion", t)], {}, 14, "2026-11-11", [before, gone]);
  expect(r2.total).toMatchObject({ left: 1, resolved: 0 });
});
