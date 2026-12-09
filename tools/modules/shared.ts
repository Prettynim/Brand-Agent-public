/**
 * tools/modules/shared.ts
 *
 * Shared utilities for hub-server modules:
 *   - BroadcastFn type (SSE broadcaster)
 *   - stripAnsi()  — remove ANSI escape codes from Playwright/Logger output
 *   - readBody()   — parse JSON POST body
 *   - serveFile()  — serve a static file with Content-Type
 *   - jsonRes()    — send a JSON response with status code
 *   - writeXlsx()  — the ONE workbook writer for hub exports (clamps Excel's cell limit)
 */

import * as http from "http";
import * as fs   from "fs";
import * as XLSX from "xlsx";

/** Function signature for broadcasting namespaced SSE events to all connected clients. */
export type BroadcastFn = (ns: string, payload: object) => void;

/**
 * Strip ANSI escape codes from a string.
 * Covers colour codes (\x1B[…m), cursor movement, and other CSI sequences
 * emitted by Playwright reporters and the Logger helper.
 */
export function stripAnsi(s: string): string {
  return s
    .replace(/\x1B\[[0-9;]*[A-Za-z]/g, "")
    .replace(/\x1B[[\]()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><~]/g, "");
}

/** Parse the JSON body of an incoming HTTP request. */
export function readBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data",  c  => chunks.push(c as Buffer));
    req.on("end",   () => {
      try   { resolve(JSON.parse(Buffer.concat(chunks).toString())); }
      catch (e) { reject(e); }
    });
    req.on("error", reject);
  });
}

/** Serve a file from disk, returning 404 if it does not exist. */
export function serveFile(fp: string, ct: string, res: http.ServerResponse): void {
  try {
    // no-store: this is a localhost dev tool — always serve fresh HTML/JS so UI
    // edits show up on reload instead of the browser caching a stale page.
    res.writeHead(200, { "Content-Type": ct, "Cache-Control": "no-store, must-revalidate" });
    res.end(fs.readFileSync(fp));
  } catch {
    res.writeHead(404);
    res.end("Not found");
  }
}

/** Send a JSON response with the given HTTP status. */
export function jsonRes(res: http.ServerResponse, status: number, body: object): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

/**
 * Excel's hard per-cell text limit. SheetJS does not clip past it — it THROWS
 * ("Text length must not exceed 32767 characters"), and an unguarded export route took the
 * whole hub down with it (2026-09-11, MCP export over Processing · BA + MCP). The carrier is a
 * VERBATIM portal error — a storefront answering with an HTML page — which the workbook copies
 * uncut into ~20 columns on 13 sheets. Clipping here covers every one of them at once.
 */
export const EXCEL_CELL_MAX = 32767;

/**
 * Clip every over-limit string cell, in place. A clipped cell says so in its own text and
 * is logged with its sheet + address — shortened, never silently. Returns how many.
 */
export function clampWorkbookCells(wb: XLSX.WorkBook): number {
  let clipped = 0;
  for (const name of wb.SheetNames) {
    const ws = wb.Sheets[name];
    if (!ws) continue;
    for (const addr of Object.keys(ws)) {
      if (addr[0] === "!") continue;
      const cell = ws[addr] as XLSX.CellObject;
      if (typeof cell.v !== "string" || cell.v.length <= EXCEL_CELL_MAX) continue;
      const total = cell.v.length;
      const note  = ` …[TRUNCATED — ${total.toLocaleString("en-US")} chars; Excel caps a cell at 32,767]`;
      let keep = EXCEL_CELL_MAX - note.length;
      const last = cell.v.charCodeAt(keep - 1);
      if (last >= 0xd800 && last <= 0xdbff) keep--;   // never split a surrogate pair
      cell.v = cell.v.slice(0, keep) + note;
      delete cell.w;
      clipped++;
      console.warn(`  [xlsx] ${name}!${addr} truncated — ${total} chars exceeds Excel's cell limit`);
    }
  }
  return clipped;
}

/**
 * Write a workbook to an xlsx Buffer. Every hub export goes through here — never XLSX.write directly.
 *
 * `compression: true` is NOT SheetJS's default: without it every sheet is STORED, not deflated.
 * The 2026-09-11 Processing · BA + MCP export was 50 MB with zipped size == XML size on every
 * entry; the same Step Gaps sheet deflates 4.4× (its per-merchant onboarding block repeats on
 * each step row, which is exactly what DEFLATE removes).
 */
export function writeXlsx(wb: XLSX.WorkBook): Buffer {
  clampWorkbookCells(wb);
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx", compression: true }) as Buffer;
}
