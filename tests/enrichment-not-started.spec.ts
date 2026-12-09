/**
 * Enrichment Not Started (2026-11-10, ops): "Not Started / Missing AdvertiserEnrichmentConfig —
 * index or enrichment? They blame each other; they may show Skipped / already in summary but
 * readiness is not green." `enrichmentStallOf()` names the side from both sides' evidence.
 */
import { test, expect } from "@playwright/test";
import * as XLSX from "xlsx";
import { enrichmentStallOf, type PiRow } from "../tools/modules/product-index";
import { categorize, buildOutputExcel, partSheet } from "../tools/modules/mcp-validation";

const pi = (o: Partial<PiRow> = {}): PiRow => ({
  adID: "a.myshopify.com", verdict: "pass", statusLabel: "", errorDetails: "",
  missingRequired: [], enrichSkips: [], discussionRead: true, readinessEnrichmentStatus: "NotStarted",
  rollout: [], ...o,
});
const skip = (reason: string) => ({ reason, ts: "2026-11-09T10:00:00Z", text: `Enrichment was skipped (reason: ${reason})` });

test("membership: green readiness is never listed; Not Started / AEC / already-in-summary are", () => {
  expect(enrichmentStallOf(pi({ missingRequired: ["AdvertiserEnrichmentConfig"] }), "Completed", "Shipped")).toBeNull();
  expect(enrichmentStallOf(pi(), "InProgress", "Shipped")).toBeNull();
  expect(enrichmentStallOf(pi({ missingRequired: ["AdvertiserEnrichmentConfig"] }), "InProgress", "Shipped")?.side).toBe("ENRICHMENT");
  expect(enrichmentStallOf(pi({ enrichSkips: [skip("enrichment_already_in_summary")] }), "Failed", "Shipped")?.side).toBe("ENRICHMENT");
  expect(enrichmentStallOf(pi(), "Missing", "Shipped")).not.toBeNull();
});

test("INDEX side: index not built or index step missing outranks a missing AEC", () => {
  const f = enrichmentStallOf(pi({ verdict: "failed", errorDetails: "Milvus capacity", missingRequired: ["AdvertiserEnrichmentConfig"] }), "Missing", "Shipped")!;
  expect(f.side).toBe("INDEX");
  expect(f.aec).toBe("MISSING");
  expect(f.evidence).toBe("Milvus capacity");
  expect(enrichmentStallOf(pi({ missingRequired: ["ProductIndexCreation"] }), "Missing", "Shipped")!.side).toBe("INDEX");
});

test("ENRICHMENT side: index built + AEC missing / already in summary / never started", () => {
  const a = enrichmentStallOf(pi({ missingRequired: ["AdvertiserEnrichmentConfig (detail)".split("(")[0].trim()] }), "Missing", "Merchant Testing")!;
  expect(a.side).toBe("ENRICHMENT");
  expect(a.why).toMatch(/AdvertiserEnrichmentConfig/);
  const s = enrichmentStallOf(pi({ enrichSkips: [skip("enrichment_already_in_summary")] }), "Missing", "Shipped")!;
  expect(s.why).toMatch(/already_in_summary.*disagree/);
  expect(s.inSummarySkips).toBe(1);
  expect(enrichmentStallOf(pi(), "Missing", "Shipped")!.why).toMatch(/never started/);
});

test("EXPECTED before live; UNKNOWN is never given a side", () => {
  expect(enrichmentStallOf(pi(), "Missing", "Processing")!.side).toBe("EXPECTED");
  // rollout applied > 0 ⇒ live, whatever the state reads
  expect(enrichmentStallOf(pi({ rollout: [{ kind: "applied", percent: 100, at: "", text: "" } as never] }), "Missing", "Merchant Testing")!.side).toBe("ENRICHMENT");
  expect(enrichmentStallOf(undefined, "Missing", "Shipped")!.side).toBe("UNKNOWN");
  expect(enrichmentStallOf(pi({ verdict: "fetch_error" }), "Missing", "Shipped")!.side).toBe("UNKNOWN");
  expect(enrichmentStallOf(pi({ discussionRead: false }), "Missing", "Shipped")!.side).toBe("UNKNOWN");
  expect(enrichmentStallOf(pi({ missingRequired: undefined }), "Missing", "Shipped")!.aec).toMatch(/UNKNOWN/);
});

// 2026-12-02: the sheet was folded into "Enrichment Issues" (EnrichmentStage2 Issues part).
// Nothing may vanish: every not-started merchant carries its side on that part, and the
// Summary would name any that did not land there.
test("folded into Enrichment Issues: the side rides on every not-started row, none left off", async () => {
  const exportRow = (AdID: string) => ({
    AdID, Status: "Shipped", Experience: "MCP", CosmosMetadata: '{"isEligible":"Eligible"}', SafetyCheckStatus: "Safe",
    EnrichmentStage2Status: "NotStarted", IsBrandVoiceEnabled: "True", IsClientConfigEnabled: "True",
  });
  const ads = ["enr.myshopify.com", "idx.myshopify.com"];
  const result = categorize(ads.map(exportRow), { sheetName: "Index", sheetNames: ["Index"], reupload: false });
  const wb = XLSX.read(await buildOutputExcel(result, [
    pi({ adID: ads[0], missingRequired: ["AdvertiserEnrichmentConfig"] }),
    pi({ adID: ads[1], verdict: "failed", errorDetails: "Milvus capacity", missingRequired: ["AdvertiserEnrichmentConfig"] }),
  ], null), { type: "buffer" });
  expect(wb.SheetNames).not.toContain("Enrichment Not Started");
  const rows = XLSX.utils.sheet_to_json<Record<string, string>>(partSheet(wb, "EnrichmentStage2 Issues"));
  const side = (ad: string) => rows.find(r => Object.values(r).includes(ad))?.["Not Started — Whose Side?"];
  expect(side(ads[0])).toBe("ENRICHMENT");
  expect(side(ads[1])).toBe("INDEX");
  const summary = XLSX.utils.sheet_to_json<unknown[]>(partSheet(wb, "Summary"), { header: 1, blankrows: false }).map(r => String(r[0] ?? ""));
  expect(summary.some(t => /NOT on 'Enrichment Issues'/.test(t))).toBe(false);
});
