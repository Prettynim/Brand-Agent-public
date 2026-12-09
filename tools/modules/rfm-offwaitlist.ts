/**
 * tools/modules/rfm-offwaitlist.ts — MODULE rfm
 *
 * Ready for Merchant → the Clarity "off the waitlist" email, ONE MERCHANT AT A TIME.
 *
 *   clarity.microsoft.com/admin/ba/offwaitlist  ("Email by Id")
 *     ID Type = Advertiser ID · ID Value = <adID> · Preview
 *     → "Processed 1 request · 1 succeeded" / "Advertiser ID: <adID>" / Success
 *     → Send Email
 *     → "Processed 1 request · 1 succeeded" / Success /
 *       "Emails sent successfully to project admins of project <pid>, with shopify partner
 *        name <name> and advertiserId: <adID>"
 *
 * Rules:
 *  - The page takes one id per submit (ops: "cannot be bulk") — the run is strictly serial.
 *  - Send is clicked ONLY when the Preview is exactly 1 request · 1 succeeded for THIS adID.
 *    Anything else is filed with Clarity's verbatim text and never sent.
 *  - A send counts as SENT only when Clarity's own sentence names this adID. A send whose
 *    result could not be read is UNKNOWN — it may have gone out — so it is NEVER re-sent
 *    automatically; it stays in the ledger until a human clears it.
 *  - Every outcome other than SENT lands on the export with the message verbatim.
 *
 * Why raw CDP and not Playwright's connectOverCDP: the shared debug Chrome carries Gemini
 * (`chrome://glic`) targets, and connectOverCDP hangs in target discovery against them
 * (measured 2026-11-18: 90 s timeout after "ws connected"). Opening our own target via
 * /json/new and talking to ITS websocket never touches the other targets.
 */

import * as fs   from "fs";
import * as path from "path";
import * as http from "http";
import * as XLSX from "xlsx";
import { readBody, jsonRes, writeXlsx } from "./shared";
import type { BroadcastFn } from "./shared";
import { cdpUrl } from "./portal";
import { CdpTab } from "./cdp-raw";

export const OFFWAITLIST_URL = "https://clarity.microsoft.com/admin/ba/offwaitlist";
const LEDGER_FILE = path.join(__dirname, "..", "data", "rfm-offwaitlist-ledger.json");

const LOAD_MS    = 40_000;
const PREVIEW_MS = 40_000;
const SEND_MS    = 60_000;
const POLL_MS    = 500;
const GAP_MS     = 1_000;   // between merchants — one at a time, never a burst

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
export const canonId = (s: string) => String(s ?? "").replace(/[​-‍⁠﻿]/g, "").trim().toLowerCase();

// ── Pure: read Clarity's result panel ──────────────────────────────────────────

export interface ResultItem { title: string; status: string; body: string }
export interface ResultPanel { summary: string; items: ResultItem[]; text: string }

export const SUMMARY_OK_RE = /^Processed\s+1\s+request\s*[·•.-]\s*1\s+succeeded$/i;
export const SENT_RE = /Emails sent successfully to project admins of project\s+(\S+?),\s*with shopify partner name\s+(.+?)\s+and advertiserId:\s*(\S+?)\.?\s*$/im;

export type Outcome =
  | "SENT"             // send verified by Clarity's own sentence for this adID
  | "PREVIEW OK"       // dry run: preview passed, nothing sent
  | "PREVIEW FAILED"   // preview not 1/1 success for this adID — NOT sent
  | "SEND FAILED"      // send clicked, Clarity answered with something else
  | "UNKNOWN"          // send clicked, result unreadable — may have gone out; never auto re-sent
  | "SKIPPED"          // already in the ledger (sent or unknown)
  | "ERROR";           // the page could not be driven (load / form / input)

export interface Verdict { ok: boolean; reason: string; project?: string; partner?: string; recipients?: string }

const norm = (s: string) => s.replace(/\s+/g, " ").trim();

/** Is this panel exactly ONE request, succeeded, about THIS adID? Shared by both phases. */
function oneSuccessFor(panel: ResultPanel, adId: string): Verdict {
  const summary = norm(panel.summary);
  if (!summary) return { ok: false, reason: "no result summary on the page" };
  if (!SUMMARY_OK_RE.test(summary)) return { ok: false, reason: `summary: ${summary}` };
  if (panel.items.length !== 1) return { ok: false, reason: `${panel.items.length} result items, expected 1` };
  const it = panel.items[0];
  const titleId = canonId(norm(it.title).replace(/^Advertiser ID:\s*/i, ""));
  if (titleId !== canonId(adId)) return { ok: false, reason: `result is for "${norm(it.title)}", not ${adId}` };
  if (!/^success$/i.test(norm(it.status))) return { ok: false, reason: `status: ${norm(it.status) || "(blank)"}` };
  return { ok: true, reason: "" };
}

export function judgePreview(panel: ResultPanel, adId: string): Verdict {
  const v = oneSuccessFor(panel, adId);
  if (!v.ok) return v;
  const m = /Emails:\s*([\s\S]*?)(?:\n\s*Subject:|$)/i.exec(panel.items[0].body);
  return { ...v, recipients: m ? norm(m[1].replace(/\n/g, ", ")) : undefined };
}

export function judgeSend(panel: ResultPanel, adId: string): Verdict {
  const v = oneSuccessFor(panel, adId);
  if (!v.ok) return v;
  const m = SENT_RE.exec(panel.items[0].body) ?? SENT_RE.exec(panel.text);
  if (!m) return { ok: false, reason: "Success shown, but no \"Emails sent successfully …\" sentence" };
  if (canonId(m[3]) !== canonId(adId)) return { ok: false, reason: `sent sentence names advertiserId ${m[3]}, not ${adId}` };
  return { ok: true, reason: "", project: m[1], partner: m[2].trim() };
}

// ── Ledger — who has been mailed (or MAY have been) ─────────────────────────────

export interface LedgerEntry { outcome: "SENT" | "UNKNOWN"; at: string; project?: string; partner?: string; message: string }
export type Ledger = Record<string, LedgerEntry>;

export function loadLedger(file = LEDGER_FILE): Ledger {
  if (!fs.existsSync(file)) return {};
  return JSON.parse(fs.readFileSync(file, "utf8")) as Ledger;   // a corrupt file THROWS — never read as empty
}
function saveLedger(l: Ledger, file = LEDGER_FILE) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(l, null, 1));
  fs.renameSync(tmp, file);
}

const LOGIN_RE = /login\.microsoftonline\.com|sign in to your account|please sign (back )?in|sign in to continue/i;

const READ_PANEL = `(() => {
  const r = document.getElementById("result");
  if (!r) return { summary: "", items: [], text: "" };
  const q = (el, s) => (el.querySelector(s)?.innerText ?? "").trim();
  return {
    summary: q(r, ".email-by-id__result-summary"),
    items: [...r.querySelectorAll(".email-by-id__batch-item")].map(it => ({
      title: q(it, ".email-by-id__batch-item-title"),
      status: q(it, ".email-by-id__batch-status"),
      body: q(it, ".email-by-id__batch-item-content"),
    })),
    text: (r.innerText ?? "").trim(),
  };
})()`;

async function waitUntil<T>(fn: () => Promise<T | undefined>, ms: number): Promise<T | undefined> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn().catch(() => undefined);
    if (v !== undefined) return v;
    await sleep(POLL_MS);
  }
  return undefined;
}

/** Poll the panel until it differs from `before` and has held still for 3 reads. */
async function settledPanel(tab: CdpTab, before: string, ms: number): Promise<ResultPanel | undefined> {
  let last = "", stable = 0;
  return waitUntil(async () => {
    const p = await tab.eval<ResultPanel>(READ_PANEL);
    if (!p.text || p.text === before) { stable = 0; last = ""; return undefined; }
    stable = p.text === last ? stable + 1 : 0;
    last = p.text;
    return stable >= 2 ? p : undefined;
  }, ms);
}

// ── One merchant ────────────────────────────────────────────────────────────

export interface RfmRow {
  index: number; adId: string; outcome: Outcome; detail: string;
  previewSummary: string; previewStatus: string; recipients: string;
  sendSummary: string; sendStatus: string; project: string; partner: string;
  message: string; at: string;
}

class FatalStop extends Error {}

async function processOne(tab: CdpTab, adId: string, dryRun: boolean): Promise<Omit<RfmRow, "index" | "at">> {
  const row: Omit<RfmRow, "index" | "at"> = {
    adId, outcome: "ERROR", detail: "", previewSummary: "", previewStatus: "", recipients: "",
    sendSummary: "", sendStatus: "", project: "", partner: "", message: "",
  };

  // 1. Fresh page — an old #result must never be read as this merchant's.
  tab.acceptDialogs = false; tab.lastDialog = "";
  await tab.navigate(OFFWAITLIST_URL);
  const ready = await waitUntil(async () => {
    const s = await tab.eval<{ url: string; text: string; form: boolean }>(
      `({ url: location.href, text: (document.body?.innerText ?? "").slice(0, 2000),
          form: !!document.getElementById("idValue") && !!document.getElementById("previewBtn") && !!document.getElementById("sendEmail") })`);
    if (LOGIN_RE.test(s.url + " " + s.text)) throw new FatalStop("Clarity is not signed in — sign into clarity.microsoft.com in the debug Chrome, then run again.");
    return s.form ? true : undefined;
  }, LOAD_MS);
  if (!ready) { row.detail = "the offwaitlist form did not load"; return row; }

  // 2. Form: Advertiser ID, every template checkbox OFF (default off-waitlist email), the adID typed.
  const form = await tab.eval<{ type: string; checked: string[]; value: string }>(`(() => {
    const sel = document.getElementById("idType");
    if (sel.value !== "adId") {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(sel, "adId");
      sel.dispatchEvent(new Event("change", { bubbles: true }));
    }
    for (const id of ["isDevApp", "isReminderEmail", "isScriptEmail"]) {
      const c = document.getElementById(id); if (c && c.checked) c.click();
    }
    const v = document.getElementById("idValue"); v.focus(); v.select();
    return { type: sel.value, checked: ["isDevApp","isReminderEmail","isScriptEmail"].filter(id => document.getElementById(id)?.checked), value: v.value };
  })()`);
  if (form.type !== "adId") { row.detail = `ID Type could not be set to Advertiser ID (reads "${form.type}")`; return row; }
  if (form.checked.length) { row.detail = `template checkbox stuck on: ${form.checked.join(", ")}`; return row; }
  await tab.insertText(adId);
  const typed = await tab.eval<string>(`document.getElementById("idValue").value`);
  if (canonId(typed) !== canonId(adId)) { row.detail = `ID Value reads "${typed}" after typing ${adId}`; return row; }

  // 3. Preview — the gate.
  const before = (await tab.eval<ResultPanel>(READ_PANEL)).text;
  await tab.eval(`document.getElementById("previewBtn").click()`);
  const prev = await settledPanel(tab, before, PREVIEW_MS);
  if (!prev) {
    row.outcome = "PREVIEW FAILED";
    row.detail = "no Preview result within " + PREVIEW_MS / 1000 + "s" + (tab.lastDialog ? ` (dialog: ${tab.lastDialog})` : "");
    return row;
  }
  row.previewSummary = norm(prev.summary);
  row.previewStatus  = prev.items.map(i => norm(i.status)).join(" | ");
  row.message        = prev.text;
  const pv = judgePreview(prev, adId);
  row.recipients = pv.recipients ?? "";
  if (!pv.ok) { row.outcome = "PREVIEW FAILED"; row.detail = pv.reason; return row; }
  if (dryRun) { row.outcome = "PREVIEW OK"; row.detail = "dry run — Send Email not clicked"; return row; }

  // 4. Send — from here on, a missing answer is UNKNOWN, never a failure we may retry.
  tab.acceptDialogs = true; tab.lastDialog = "";
  await tab.eval(`document.getElementById("sendEmail").click()`);
  const sent = await settledPanel(tab, prev.text, SEND_MS);
  tab.acceptDialogs = false;
  if (!sent) {
    row.outcome = "UNKNOWN";
    row.detail = `Send Email clicked; no new result within ${SEND_MS / 1000}s — it MAY have gone out. Check Clarity before resending.`
      + (tab.lastDialog ? ` (dialog accepted: ${tab.lastDialog})` : "");
    return row;
  }
  row.sendSummary = norm(sent.summary);
  row.sendStatus  = sent.items.map(i => norm(i.status)).join(" | ");
  row.message     = sent.text;
  const sv = judgeSend(sent, adId);
  if (!sv.ok) { row.outcome = "SEND FAILED"; row.detail = sv.reason + (tab.lastDialog ? ` (dialog: ${tab.lastDialog})` : ""); return row; }
  row.outcome = "SENT"; row.project = sv.project ?? ""; row.partner = sv.partner ?? "";
  row.detail = "verified: Clarity's sent sentence names this adID";
  return row;
}

// ── Export ──────────────────────────────────────────────────────────────────

const HEADERS = ["#", "adID", "Outcome", "Detail", "Preview Summary", "Preview Status", "Recipients (Preview)",
  "Send Summary", "Send Status", "Clarity Project", "Partner Name", "Clarity Message (verbatim)", "Time"];
const toAoa = (rows: RfmRow[]) => [HEADERS, ...rows.map(r => [r.index, r.adId, r.outcome, r.detail, r.previewSummary,
  r.previewStatus, r.recipients, r.sendSummary, r.sendStatus, r.project, r.partner, r.message, r.at])];

export function buildRfmExcel(rows: RfmRow[], meta: { dryRun: boolean; startedAt: string; finishedAt?: string; stopped?: string }): Buffer {
  const wb = XLSX.utils.book_new();
  const count = (o: Outcome) => rows.filter(r => r.outcome === o).length;
  const outcomes: Outcome[] = ["SENT", "PREVIEW OK", "PREVIEW FAILED", "SEND FAILED", "UNKNOWN", "SKIPPED", "ERROR"];
  const summary: (string | number)[][] = [
    ["Ready for Merchant — Off-Waitlist Email"],
    ["Mode", meta.dryRun ? "DRY RUN — Preview only, nothing sent" : "SEND"],
    ["Started", meta.startedAt], ["Finished", meta.finishedAt ?? "NOT FINISHED — run still going or interrupted"],
    ...(meta.stopped ? [["Stopped", meta.stopped]] : []),
    [],
    ["Outcome", "Merchants", "Meaning"],
    ...outcomes.map(o => [o, count(o), ({
      "SENT": "Clarity confirmed: Emails sent successfully … advertiserId matches",
      "PREVIEW OK": "Dry run — preview was 1 request · 1 succeeded",
      "PREVIEW FAILED": "Preview was not 1/1 success for this adID — NOT sent",
      "SEND FAILED": "Send clicked; Clarity answered with something else",
      "UNKNOWN": "Send clicked, result not read — may have gone out; never auto re-sent",
      "SKIPPED": "Already in the ledger (sent, or an unresolved UNKNOWN)",
      "ERROR": "The page could not be driven — not sent",
    } as Record<Outcome, string>)[o]]),
    ["Total", rows.length],
  ];
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(summary), "Summary");
  const issues = rows.filter(r => r.outcome !== "SENT" && r.outcome !== "PREVIEW OK");
  const wsI = XLSX.utils.aoa_to_sheet(toAoa(issues));
  XLSX.utils.book_append_sheet(wb, wsI, "Not Sent - Review");     // written even when empty
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(toAoa(rows)), "All Results");
  for (const n of ["Not Sent - Review", "All Results"]) {
    wb.Sheets[n]["!cols"] = [6, 34, 16, 60, 32, 12, 34, 32, 12, 14, 28, 80, 22].map(wch => ({ wch }));
  }
  return writeXlsx(wb);
}

// ── Module ──────────────────────────────────────────────────────────────────

export function createRfmModule(broadcast: BroadcastFn) {
  let running = false, cancel = false;
  let rows: RfmRow[] = [];
  let meta: { dryRun: boolean; startedAt: string; finishedAt?: string; stopped?: string } = { dryRun: true, startedAt: "" };
  const log = (text: string, cls: "ok" | "err" | "info" | "warn" = "info") => broadcast("rfm", { type: "log", text, cls });

  async function run(ids: string[], dryRun: boolean) {
    rows = []; meta = { dryRun, startedAt: new Date().toISOString() };
    let tab: CdpTab | null = null;
    try {
      tab = await CdpTab.open("about:blank");
      log(`Attached to the debug Chrome — own tab, ${ids.length} merchant(s), ${dryRun ? "DRY RUN (Preview only)" : "SENDING"}, one at a time`, "ok");
      for (let i = 0; i < ids.length; i++) {
        if (cancel) { meta.stopped = `Stopped by user after ${i} of ${ids.length}`; log(meta.stopped, "warn"); break; }
        const adId = ids[i];
        let ledger: Ledger;
        try { ledger = loadLedger(); }
        catch (e) { meta.stopped = `ledger unreadable — refusing to send: ${(e as Error).message}`; log(meta.stopped, "err"); break; }

        let r: Omit<RfmRow, "index" | "at">;
        const prior = ledger[adId];
        if (prior) {
          r = { adId, outcome: "SKIPPED", detail: `ledger: ${prior.outcome} at ${prior.at}${prior.project ? ` (project ${prior.project})` : ""}`,
            previewSummary: "", previewStatus: "", recipients: "", sendSummary: "", sendStatus: "",
            project: prior.project ?? "", partner: prior.partner ?? "", message: prior.message };
        } else {
          try { r = await processOne(tab, adId, dryRun); }
          catch (e) {
            if (e instanceof FatalStop) { meta.stopped = e.message; log(e.message, "err"); break; }
            r = { adId, outcome: "ERROR", detail: String((e as Error).message ?? e).split("\n")[0].slice(0, 300),
              previewSummary: "", previewStatus: "", recipients: "", sendSummary: "", sendStatus: "", project: "", partner: "", message: "" };
          }
          if (r.outcome === "SENT" || r.outcome === "UNKNOWN") {
            ledger = loadLedger();
            ledger[adId] = { outcome: r.outcome, at: new Date().toISOString(), project: r.project || undefined, partner: r.partner || undefined, message: r.message.slice(0, 2000) };
            saveLedger(ledger);
          }
        }
        const row: RfmRow = { ...r, index: i + 1, at: new Date().toISOString() };
        rows.push(row);
        broadcast("rfm", { type: "row", row, total: ids.length });
        log(`${i + 1}/${ids.length} ${adId} — ${row.outcome}${row.detail ? ": " + row.detail : ""}`,
          row.outcome === "SENT" || row.outcome === "PREVIEW OK" ? "ok" : row.outcome === "SKIPPED" ? "info" : "err");
        if (row.outcome !== "SKIPPED") await sleep(GAP_MS);
      }
    } catch (e) {
      meta.stopped = `could not drive the debug Chrome on ${cdpUrl()}: ${String((e as Error).message ?? e).split("\n")[0]}`;
      log(meta.stopped, "err");
    } finally {
      if (tab) await tab.close();
      meta.finishedAt = new Date().toISOString();
      const by: Record<string, number> = {};
      for (const r of rows) by[r.outcome] = (by[r.outcome] ?? 0) + 1;
      broadcast("rfm", { type: "done", counts: by, total: ids.length, processed: rows.length, stopped: meta.stopped ?? "" });
    }
  }

  return {
    async handleRoute(method: string, pathname: string, req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> {
      // POST /rfm/run { adIds: string[], dryRun?: boolean (default TRUE), limit?: number }
      if (method === "POST" && pathname === "/rfm/run") {
        if (running) { jsonRes(res, 409, { error: "An off-waitlist run is already in progress" }); return true; }
        let body: Record<string, unknown> = {};
        try { body = (await readBody(req)) as Record<string, unknown>; } catch { /* empty */ }
        const raw = Array.isArray(body.adIds) ? body.adIds : [];
        const seen = new Set<string>();
        let ids = raw.map(x => canonId(String(x))).filter(id => id && !seen.has(id) && (seen.add(id), true));
        const limit = Number(body.limit);
        if (Number.isFinite(limit) && limit > 0) ids = ids.slice(0, Math.floor(limit));
        if (!ids.length) { jsonRes(res, 400, { error: "No adIDs — load Ready for Merchant or paste adIDs first" }); return true; }
        try { loadLedger(); } catch (e) { jsonRes(res, 500, { error: `ledger unreadable — refusing to run: ${(e as Error).message}` }); return true; }
        const dryRun = body.dryRun !== false;   // only an explicit false sends
        running = true; cancel = false;
        jsonRes(res, 200, { started: true, count: ids.length, dryRun });
        run(ids, dryRun).finally(() => { running = false; });
        return true;
      }
      if (method === "POST" && pathname === "/rfm/cancel") {
        cancel = true;
        jsonRes(res, 200, { cancelling: running, note: "stops before the next merchant — the current one finishes" });
        return true;
      }
      if (method === "GET" && pathname === "/rfm/status") {
        jsonRes(res, 200, { running, processed: rows.length, meta });
        return true;
      }
      if (method === "GET" && pathname === "/rfm/export") {
        if (!rows.length) { jsonRes(res, 404, { error: "No off-waitlist results to export" }); return true; }
        const d = new Date();
        const fn = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}_Ready-for-Merchant_OffWaitlist.xlsx`;
        const buf = buildRfmExcel(rows, meta);
        res.writeHead(200, {
          "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          "Content-Disposition": `attachment; filename="${fn}"`, "Content-Length": buf.length,
        });
        res.end(buf);
        return true;
      }
      // POST /rfm/ledger/clear { adIds } — a human resolved an UNKNOWN (or wants a re-send).
      if (method === "POST" && pathname === "/rfm/ledger/clear") {
        let body: Record<string, unknown> = {};
        try { body = (await readBody(req)) as Record<string, unknown>; } catch { /* empty */ }
        const ids = (Array.isArray(body.adIds) ? body.adIds : []).map(x => canonId(String(x))).filter(Boolean);
        let ledger: Ledger;
        try { ledger = loadLedger(); } catch (e) { jsonRes(res, 500, { error: (e as Error).message }); return true; }
        const cleared = ids.filter(id => id in ledger);
        for (const id of cleared) delete ledger[id];
        saveLedger(ledger);
        jsonRes(res, 200, { cleared });
        return true;
      }
      return false;
    },
  };
}
