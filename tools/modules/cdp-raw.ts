/**
 * tools/modules/cdp-raw.ts — talk to ONE tab of the shared debug Chrome over its own websocket.
 *
 * Why not Playwright's connectOverCDP: the debug Chrome carries Gemini (`chrome://glic`)
 * targets, and connectOverCDP hangs in target discovery against them (measured 2026-11-18:
 * 30 s and 90 s timeouts after "ws connected" — Load Live on the Ready for Merchant tab
 * loaded nothing). A single page target's websocket never touches the other targets.
 * Needs Node 22+ (global WebSocket).
 */

import { cdpUrl } from "./portal";

/* eslint-disable @typescript-eslint/no-explicit-any */
export class CdpTab {
  private ws: any; private seq = 0;
  private pending = new Map<number, (d: any) => void>();
  acceptDialogs = false;
  lastDialog = "";
  private constructor(private base: string, private targetId: string, readonly owned: boolean) {}

  private static async connect(base: string, t: { id: string; webSocketDebuggerUrl: string }, owned: boolean): Promise<CdpTab> {
    const WS = (globalThis as any).WebSocket;
    if (!WS) throw new Error(`this Node (${process.version}) has no global WebSocket — Node 22+ is required`);
    const tab = new CdpTab(base, t.id, owned);
    tab.ws = new WS(t.webSocketDebuggerUrl);
    await new Promise<void>((res, rej) => {
      const to = setTimeout(() => rej(new Error("tab websocket did not open in 15s")), 15_000);
      tab.ws.onopen = () => { clearTimeout(to); res(); };
      tab.ws.onerror = (e: any) => { clearTimeout(to); rej(new Error("tab websocket error: " + (e?.message ?? e))); };
    });
    tab.ws.onmessage = (m: any) => {
      const d = JSON.parse(String(m.data));
      if (d.id && tab.pending.has(d.id)) { tab.pending.get(d.id)!(d); tab.pending.delete(d.id); return; }
      if (d.method === "Page.javascriptDialogOpening") {
        tab.lastDialog = String(d.params?.message ?? "");
        tab.send("Page.handleJavaScriptDialog", { accept: tab.acceptDialogs }).catch(() => {});
      }
    };
    await tab.send("Page.enable");
    return tab;
  }

  /** Open a NEW tab of our own on `url`. close() removes it. */
  static async open(url: string): Promise<CdpTab> {
    const base = cdpUrl().replace(/\/$/, "");
    const r = await fetch(`${base}/json/new?${encodeURI(url)}`, { method: "PUT" });
    if (!r.ok) throw new Error(`debug Chrome refused a new tab: HTTP ${r.status}`);
    return CdpTab.connect(base, await r.json() as any, true);
  }

  /** Attach to an existing page whose URL contains `urlPart`, else open one on `fallbackUrl`.
   *  An attached (not owned) tab is never navigated away or closed by close(). */
  static async attachOrOpen(urlPart: string, fallbackUrl: string): Promise<CdpTab> {
    const base = cdpUrl().replace(/\/$/, "");
    const list = await (await fetch(`${base}/json/list`)).json() as any[];
    const t = list.find(x => x.type === "page" && String(x.url).includes(urlPart) && x.webSocketDebuggerUrl);
    return t ? CdpTab.connect(base, t, false) : CdpTab.open(fallbackUrl);
  }

  send(method: string, params: object = {}, ms = 30_000): Promise<any> {
    return new Promise((res, rej) => {
      const id = ++this.seq;
      const to = setTimeout(() => { this.pending.delete(id); rej(new Error(`${method} timed out`)); }, ms);
      this.pending.set(id, d => { clearTimeout(to); d.error ? rej(new Error(d.error.message)) : res(d.result); });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval<T>(expr: string, ms = 30_000): Promise<T> {
    const r = await this.send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true }, ms);
    if (r?.exceptionDetails) throw new Error("page script failed: " + (r.exceptionDetails.exception?.description ?? r.exceptionDetails.text));
    return r?.result?.value as T;
  }

  /** GET a same-origin JSON URL from INSIDE the page (the portal authorises through the SPA).
   *  `null` = not 200 JSON. */
  async fetchJson(url: string, ms = 30_000): Promise<any | null> {
    return this.eval(`(async () => {
      try { const r = await fetch(${JSON.stringify(url)}, { credentials: "include" });
        if (r.status !== 200) return null; return await r.json(); } catch { return null; }
    })()`, ms).catch(() => null);
  }

  navigate(url: string) { return this.send("Page.navigate", { url }); }
  insertText(text: string) { return this.send("Input.insertText", { text }); }

  async close() {
    try { this.ws.close(); } catch { /* gone */ }
    if (this.owned) await fetch(`${this.base}/json/close/${this.targetId}`).catch(() => {});
  }
}
