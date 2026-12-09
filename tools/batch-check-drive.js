/**
 * Drive the portal's own "Onboarding Summary Batch Check" tool.
 *
 *   node tools/batch-check-drive.js --file=<ids.txt> --out=<xlsx> [--chunk=200] [--limit=0]
 *
 * Why this and not the raw API: the SPA's own fetches carry whatever auth the app holds,
 * and the tool answers for a whole batch at once instead of one merchant per call.
 *
 * Results are scraped from the rendered cards (not the CSV download) so nothing depends on
 * where the browser puts a file. Every merchant is checkpointed to JSONL as its chunk lands,
 * so a kill costs one chunk, never the run.
 */
const XLSX = require("xlsx");
const fs = require("fs");
const path = require("path");

const arg = (n, d) => {
  const hit = process.argv.find(a => a.startsWith("--" + n + "="));
  return hit ? hit.slice(n.length + 3) : d;
};
const CDP = process.env.PORTAL_CDP_URL || "http://localhost:9222";
const BASE = (process.env.SEMANTIQ_BASE_URL || "https://semantiq.example.invalid");
const TOOL = BASE + "/app/tools/onboarding-summary-batch-check";
const IN = arg("file", "tools/data/processing-all-ids.txt");
const pad = n => String(n).padStart(2, "0");
const dt = new Date();
const stamp = dt.getFullYear() + "-" + pad(dt.getMonth() + 1) + "-" + pad(dt.getDate());
const OUT = arg("out", stamp + "_Batch-Check.xlsx");
const CHUNK = Number(arg("chunk", "200")) || 200;
const LIMIT = Number(arg("limit", "0")) || 0;
const CKPT = arg("ckpt", OUT.replace(/\.xlsx$/i, "") + ".jsonl");

const ids = fs.readFileSync(IN, "utf8").split(/[\s,;]+/).map(s => s.trim()).filter(Boolean);

const done = new Map();
if (fs.existsSync(CKPT)) {
  fs.readFileSync(CKPT, "utf8").split(/\r?\n/).filter(Boolean).forEach(l => {
    try { const o = JSON.parse(l); if (o && o["Advertiser ID"]) done.set(o["Advertiser ID"], o); } catch (e) { /* torn line */ }
  });
  console.log("checkpoint: " + done.size + " already read");
}
let pending = ids.filter(i => !done.has(i));
if (LIMIT) pending = pending.slice(0, LIMIT);

const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  let pw; try { pw = require("playwright-core"); } catch (e) { pw = require("@playwright/test"); }
  const browser = await pw.chromium.connectOverCDP(CDP, { timeout: 20000 });
  const ctx = browser.contexts()[0] || await browser.newContext();

  // Our own tab, so the user's existing batch-check results are left alone.
  const page = await ctx.newPage();
  await page.goto(TOOL, { timeout: 45000, waitUntil: "domcontentloaded" });
  await page.waitForLoadState("networkidle", { timeout: 20000 }).catch(() => {});

  const ta = page.locator("textarea").first();
  await ta.waitFor({ state: "visible", timeout: 30000 });

  const fetchBtn = page.getByRole("button", { name: /fetch onboarding summaries/i });
  const resetBtn = page.getByRole("button", { name: /^reset$/i });

  console.log("driving tool: " + pending.length + " pending, chunk=" + CHUNK + "\n");

  for (let off = 0; off < pending.length; off += CHUNK) {
    const batch = pending.slice(off, off + CHUNK);

    await resetBtn.click({ timeout: 15000 }).catch(() => {});
    await ta.fill(batch.join("\n"), { timeout: 30000 });
    await fetchBtn.click({ timeout: 15000 });

    // Wait for the result count to reach the batch size (the tool renders one card each).
    const deadline = Date.now() + 300000;
    let seen = 0;
    while (Date.now() < deadline) {
      await sleep(1500);
      seen = await page.evaluate(() => {
        const m = document.body.innerText.match(/Total Checked:\s*(\d+)/i);
        return m ? Number(m[1]) : 0;
      }).catch(() => 0);
      if (seen >= batch.length) break;
    }

    const cards = await page.evaluate(() => {
      // Each result card starts with the advertiser id then "Completed Successfully" etc.
      const txt = document.body.innerText;
      const out = [];
      const re = /^(\S+)\n\nCompleted Successfully:\s*(\w+)\nFailed Steps:\s*(\d+)/gm;
      let m;
      while ((m = re.exec(txt)) !== null) out.push({ id: m[1], completed: m[2], failed: Number(m[3]) });
      return out;
    }).catch(() => []);

    const byId = new Map(cards.map(c => [c.id, c]));
    batch.forEach(id => {
      const c = byId.get(id);
      const row = c
        ? { "Advertiser ID": id, "Read?": "ok", "Completed Successfully": c.completed, "Failed step count": c.failed }
        : { "Advertiser ID": id, "Read?": "UNKNOWN", "Completed Successfully": "UNKNOWN - no card rendered for this adID", "Failed step count": "" };
      done.set(id, row);
      fs.appendFileSync(CKPT, JSON.stringify(row) + "\n");
    });

    console.log("  " + Math.min(off + batch.length, pending.length) + "/" + pending.length
              + "  (cards rendered: " + cards.length + ", Total Checked: " + seen + ")");
  }

  const merged = ids.map(i => done.get(i)).filter(Boolean);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(merged), "Batch Check");
  XLSX.writeFile(wb, OUT);
  await page.close().catch(() => {});

  const unk = merged.filter(r => r["Read?"] !== "ok").length;
  console.log("\nwrote " + path.resolve(OUT));
  console.log("  merchants . " + merged.length + " of " + ids.length);
  console.log("  read ok ... " + (merged.length - unk));
  console.log("  UNKNOWN ... " + unk);
  process.exit(0);
})().catch(e => { console.error("FATAL " + String(e).slice(0, 300)); process.exit(1); });
