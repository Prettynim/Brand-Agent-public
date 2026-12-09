/**
 * tests/echoed-response.spec.ts
 *
 * The portal appends the storefront's WHOLE reply to an ingestion error:
 *
 *   Content fetch failed for store https://brand379f.it (page 1). Status: Forbidden.
 *   Response: <!DOCTYPE html> … ~75,000 chars of a WordPress 403 page …
 *
 * On the 2026-09-11 Processing · BA + MCP run (3,677 merchants) that one shape:
 *   · crashed the hub's xlsx export (a cell > 32,767 chars, copied into ~20 columns);
 *   · gave each merchant its own Error Catalog row (the host and the page are per-merchant);
 *   · classified off the page's markup — full text → Merchant/forbidden, the 200-char
 *     errorDetails copy of the SAME error → REVIEW, listed side by side;
 *   · named no Storefront Host, although the URL is in the sentence.
 *
 * Heads below are verbatim from that run; the page body is synthetic but shaped like the real
 * one (title past the preview, a Cloudflare-hosted stylesheet and a "coming soon" line inside).
 *
 * Pure logic — no browser, no network. Run with: npm run test:unit
 */
import { test, expect } from "@playwright/test";
import * as XLSX from "xlsx";
import {
  analyzeSteps, classify, classifyIngestError, errorSignature, catalogErrors, merchantIngestBlocker,
  boundErrorText, splitEchoedResponse, ECHO_PREVIEW_CHARS, type PiRow,
} from "../tools/modules/product-index";
import { buildOutputExcel, categorize } from "../tools/modules/mcp-validation";
import { partSheet, mergedSheetOf } from "../tools/modules/mcp-validation";

const HEAD = (host: string, status = "Forbidden") => `Content fetch failed for store https://${host} (page 1). Status: ${status}.`;
const PAGE = (host: string, title = "403 - Forbidden", reps = 1100) =>
  `<!DOCTYPE html> <html lang="en"> <head> <meta charset="utf-8" /> ` +
  `<link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/normalize/8.0.1/normalize.min.css"> ` +
  `${"<style>.a{color:#fff}</style> ".repeat(40)}<title>${title}</title></head>` +
  `<body><p>Coming soon to ${host}</p>${'<svg><polygon points="125.268 6 72.95 75.064" fill="#fff"/></svg>'.repeat(reps)}</body></html>`;
const ERR = (host: string, status = "Forbidden", title = "403 - Forbidden", reps = 1100) =>
  `${HEAD(host, status)} Response: ${PAGE(host, title, reps)}`;

const payload = (err: string) => ({
  onboardingSummary: { steps: { productIngestion: { stepName: "Product Ingestion", success: false, errorMessage: err } } },
  onboardingOverallStatus: { failedSteps: [`ProductIngestion: ${err}`] },
});
const piRow = (adID: string, err: string): PiRow => {
  const p = payload(err);
  return { adID, ...classify(p), ...analyzeSteps(p), readinessEnrichmentStatus: "", discussionRead: true } as unknown as PiRow;
};
const verdict = (t: string) => { const c = classifyIngestError("productIngestion", t); return `${c.verdict}/${c.kind}`; };

// ── 1. Stored text is bounded where it enters ───────────────────────────────────

test.describe("boundErrorText — the one place an echoed reply is cut", () => {
  test("the portal's sentence is kept verbatim; the body is cut and the cut says so", () => {
    const full = ERR("brand379f.it");
    expect(full.length).toBeGreaterThan(70_000);
    const b = boundErrorText(full);
    expect(b.startsWith(HEAD("brand379f.it") + " Response: <!DOCTYPE html>")).toBe(true);
    expect(b.length).toBeLessThan(ECHO_PREVIEW_CHARS + 400);
    expect(b).toMatch(/…\[echoed response cut at source — [\d,]+ chars; page <title>: "403 - Forbidden"\]$/);
  });

  test("a short reply — the anchor 'Payload starts:' previews — is untouched", () => {
    const short = "Storefront for 'someshop.example' returned a non-JSON payload (HTTP 200, content-type: none). " +
                  "Payload starts: <!DOCTYPE html> <html> <head> <title>Welcome</title>";
    expect(boundErrorText(short)).toBe(short);
  });

  test("idempotent — bounding a bounded message changes nothing, and the title survives the cut", () => {
    const once = boundErrorText(ERR("brand379f.it"));
    expect(boundErrorText(once)).toBe(once);
    expect(splitEchoedResponse(once).title).toBe("403 - Forbidden");
  });

  test("analyzeSteps and classify store the bounded copy — step, rollup and errorDetails alike", () => {
    const r = piRow("brand379f-it", ERR("brand379f.it"));
    for (const s of r.failedSteps ?? []) expect(s.errorMessage.length).toBeLessThan(1_500);
    expect(r.errorDetails.length).toBeLessThan(1_500);
    // never cut mid-sentence: the whole head is in the errorDetails copy
    expect(r.errorDetails).toContain(HEAD("brand379f.it"));
  });
});

// ── 2. The verdict does not depend on how much page survived ────────────────────

test.describe("classification reads the portal's sentence and the page <title>, not the markup", () => {
  const full = ERR("brand379f.it");
  const forms: Array<[string, string]> = [
    ["the full 75k message", full],
    ["the bounded copy", boundErrorText(full)],
    ["the head alone", HEAD("brand379f.it")],
    ["the head + 300 chars of page", `${HEAD("brand379f.it")} Response: ${PAGE("brand379f.it").slice(0, 300)}`],
    ["the not_reached errorDetails copy", piRow("brand379f-it", full).errorDetails],
  ];
  for (const [name, text] of forms) {
    test(`Status: Forbidden → Merchant/forbidden from ${name}`, () => {
      expect(verdict(text)).toBe("Merchant/forbidden");
    });
  }

  test("a Cloudflare-hosted stylesheet or a 'coming soon' line INSIDE the page never files bot_protection / maintenance", () => {
    expect(verdict(ERR("x.example"))).not.toMatch(/bot_protection|maintenance/);
    expect(verdict(`${HEAD("x.example", "BadRequest")} Response: ${PAGE("x.example", "Oops")}`)).toBe("REVIEW/");
  });

  test("Status: NotFound → store_gone, whether or not the 404 is visible", () => {
    const nf = ERR("brand000f.com", "NotFound", "404 - Page not found - My Blog");
    expect(verdict(nf)).toBe("Merchant/store_gone");
    expect(verdict(HEAD("brand000f.com", "NotFound"))).toBe("Merchant/store_gone");
  });

  test("the WooCommerce client's 'status code NotFound' is still rest_route — the colon form did not swallow it", () => {
    expect(verdict("Failed to fetch products from WooCommerce API: Request failed with status code NotFound"))
      .toBe("Merchant/rest_route");
  });

  test("Status: Unauthorized with a JSON reply → auth; the JSON body is still read", () => {
    const t = `${HEAD("brand49c3.com", "Unauthorized")} Response: {"success":false,"data":{"message":"Invalid signature"}}`;
    expect(verdict(t)).toBe("Merchant/auth");
    expect(boundErrorText(t)).toBe(t);
  });

  test("the anchor Account Suspended title still decides — a title is structure", () => {
    const s = "Storefront for 'samplestorefa.ir' returned a non-JSON payload (HTTP 200, content-type: none). " +
              "The cause is undetermined: it may be a maintenance page, redirect, missing REST route or origin error. " +
              "Payload starts: <!DOCTYPE html> <html> <head> <title>Account Suspended</title> <link rel=\"stylesheet\">";
    expect(verdict(s)).toBe("Merchant/account_suspended");
  });
});

// ── 3. Grouping and host ────────────────────────────────────────────────────────

test.describe("one error, one catalog row", () => {
  test("two merchants, two hosts, two different pages → one signature", () => {
    const a = errorSignature(ERR("brand379f.it"), "brand379f-it");
    const b = errorSignature(ERR("brand5082.com", "Forbidden", "403 - Forbidden", 900), "brand5082-com");
    expect(a).toBe(b);
    expect(a).not.toContain("brand379f");
    expect(a).not.toContain("<!DOCTYPE");
    expect(errorSignature(boundErrorText(ERR("brand379f.it")), "brand379f-it")).toBe(a);
  });

  test("…but Forbidden and NotFound stay apart, and a JSON reply's message is kept", () => {
    expect(errorSignature(ERR("a.example"))).not.toBe(errorSignature(ERR("a.example", "NotFound", "404")));
    const j = errorSignature(`${HEAD("brand49c3.com", "Unauthorized")} Response: {"success":false,"data":{"message":"Invalid signature"}}`);
    expect(j).toContain("Invalid signature");
  });

  test("the not_reached copy is not catalogued beside the step it was derived from", () => {
    const cat = catalogErrors([piRow("brand379f-it", ERR("brand379f.it")), piRow("brand562f-ai", ERR("brand562f.ai"))]);
    expect(cat).toHaveLength(1);
    expect(cat[0].merchants).toBe(2);
    expect(cat[0].occurrences).toBe(2);
    expect(cat[0].cls.verdict).toBe("Merchant");
  });

  test("Storefront Host is named from 'for store https://…'", () => {
    expect(merchantIngestBlocker(piRow("brand379f-it", ERR("brand379f.it")))!.host).toBe("brand379f.it");
  });
});

// ── 4. The workbook ─────────────────────────────────────────────────────────────

test("the export: one Error Catalog row, a named host, and nothing left for the xlsx backstop to clip", async () => {
  const hosts = ["brand379f.it", "brand562f.ai", "brandb6a0.au"];
  const pis = hosts.map(h => piRow(h.replace(/\./g, "-"), ERR(h)));
  const rows = pis.map(p => ({
    AdID: p.adID, Status: "Processing", Experience: "BA", Platform: "WooCommerce", CosmosMetadata: '{"isEligible":"Eligible"}',
    SafetyCheckStatus: "Safe", EnrichmentStage2Status: "NotStarted", IsBrandVoiceEnabled: "True", IsClientConfigEnabled: "True",
  }));
  const clipped: string[] = [];
  const warn = console.warn;
  console.warn = (m: string) => { clipped.push(String(m)); };
  let wb: XLSX.WorkBook;
  try {
    wb = XLSX.read(await buildOutputExcel(categorize(rows, { sheetName: "Index", sheetNames: ["Index"], reupload: false }), pis, null), { type: "buffer" });
  } finally { console.warn = warn; }
  expect(clipped.filter(m => m.includes("[xlsx]"))).toEqual([]);
  const ec = XLSX.utils.sheet_to_json<Record<string, string | number>>(partSheet(wb, "Error Catalog"));
  expect(ec).toHaveLength(1);
  expect(ec[0]["Merchants"]).toBe(3);
  const mi = XLSX.utils.sheet_to_json<Record<string, string>>(partSheet(wb, "Merchant-Side Ingestion"));
  expect(mi.map(r => r["Storefront Host"]).sort()).toEqual([...hosts].sort());
  expect(mi.every(r => r["Blocker Kind"] === "forbidden")).toBe(true);
});
