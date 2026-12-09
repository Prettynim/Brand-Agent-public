#!/usr/bin/env ts-node
/**
 * tools/verify-access-fix.ts
 *
 * Regression harness for the 2026-08-12 accessibility false-positive fix.
 * Replays the exact adIDs that the Blocked-on-Safety scan reported as
 * inaccessible and prints the new verdict + the evidence behind it.
 *
 *   npx ts-node --project tools/tsconfig.json tools/verify-access-fix.ts
 *   npx ts-node --project tools/tsconfig.json tools/verify-access-fix.ts --ids=a,b,c
 */

import * as path from "path";
import { chromium } from "@playwright/test";
import {
  NAV_TIMEOUT_MS, NAV_RETRY_MS, CHALLENGE_WAIT_MS, BOT_CHALLENGE_RE,
  resolveHost, collectEvidence, classifyRendered,
  dismissInterstitials, waitForContent, waitOutChallenge, captureShot, readVisible, describePage,
} from "./modules/site-verdict";

/** Screenshots of anything this harness does not call ACCESSIBLE. */
const SHOT_DIR = path.join("reports", "access-shots", new Date().toISOString().slice(0, 10));

/** The 15 rows from the reported sheet, with the verdict each one was given. */
const SAMPLE: Array<[string, string]> = [
  ["shop-e5b80e.myshopify.com",       "HTTP 500 — Server error"],
  ["run2dz-03.myshopify.com",          "Password protected"],
  ["brand2949-com-co",                "DNS resolution failed"],
  ["bdbr98-68.myshopify.com",          "Coming soon"],
  ["brand2fec-com-mx",               "DNS resolution failed"],
  ["shop-a2b9ad.myshopify.com", "Coming soon"],
  ["handmadebysample-pl",           "DNS resolution failed"],
  ["shop-272697.myshopify.com",          "Coming soon"],
  ["shop-5f0b34.myshopify.com",             "Coming soon"],
  ["qui4zl-ns.myshopify.com",          "Coming soon"],
  ["9jds5k-l2.myshopify.com",          "Coming soon"],
  ["shop-1c1c31.myshopify.com",          "Coming soon"],
  ["46izad-hk.myshopify.com",          "Coming soon"],
  ["shop-030b14.myshopify.com",     "Coming soon"],
  ["rsv36g-v2.myshopify.com",          "Coming soon"],
];

const idsArg = process.argv.find(a => a.startsWith("--ids="));
const CASES: Array<[string, string]> = idsArg
  ? idsArg.slice(6).split(",").map(s => [s.trim(), "(n/a)"] as [string, string]).filter(c => c[0])
  : SAMPLE;

async function main() {
  const browser = await chromium.launch({ headless: true });
  const ctx = await browser.newContext({
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124 Safari/537.36",
    viewport: { width: 1280, height: 720 },
    ignoreHTTPSErrors: true,
  });

  let accessible = 0, inaccessible = 0, review = 0;
  console.log(`\n  Accessibility fix — replaying ${CASES.length} reported-inaccessible merchants\n`);

  for (const [adId, oldVerdict] of CASES) {
    const host = await resolveHost(adId);
    if (!host) {
      inaccessible++;
      console.log(`  ✖ ${adId.padEnd(36)} INACCESSIBLE  no candidate hostname resolves   (was: ${oldVerdict})`);
      continue;
    }
    const deslug = host !== adId.toLowerCase() ? `  [de-slugged → ${host}]` : "";

    const page = await ctx.newPage();
    try {
      const resp = await page.goto(`https://${host}`, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT_MS });
      let code = resp?.status() ?? 0;

      let wait = await waitForContent(page);
      const dismissed = await dismissInterstitials(page);
      if (dismissed.accepted.length && !wait.painted) wait = await waitForContent(page);

      let ev = await collectEvidence(page, code);

      // A bot/CDN interstitial clears itself once its JS check passes — wait it
      // out, and only then fall back to one reload. Mirrors the scanners exactly.
      if (BOT_CHALLENGE_RE.test(ev.bodyText) || BOT_CHALLENGE_RE.test(ev.title)) {
        const ch = await waitOutChallenge(page);
        if (!ch.cleared) {
          await page.waitForTimeout(CHALLENGE_WAIT_MS);
          const again = await page.reload({ waitUntil: "domcontentloaded", timeout: NAV_RETRY_MS }).catch(() => null);
          code = again?.status() ?? code;
          await waitOutChallenge(page);
        }
        wait = await waitForContent(page);
        await dismissInterstitials(page);
        ev   = await collectEvidence(page, code);
      }

      const cls = classifyRendered(ev);
      if (cls.verdict === "ACCESSIBLE") accessible++;
      else if (cls.verdict === "REVIEW") review++;
      else inaccessible++;

      const icon = cls.verdict === "ACCESSIBLE" ? "✔" : cls.verdict === "REVIEW" ? "?" : "✖";
      console.log(`  ${icon} ${adId.padEnd(36)} ${cls.verdict.padEnd(13)} ${cls.reason || "—"}${deslug}`);
      console.log(`      was: ${oldVerdict}`);
      if (dismissed.accepted.length) console.log(`      accepted: ${dismissed.accepted.join(", ")}`);
      if (!wait.painted) console.log(`      NOTHING PAINTED after ${Math.round(wait.waitedMs / 1000)}s`);
      console.log(`      evidence: ${cls.evidence}`);

      // Anything not ACCESSIBLE gets a receipt: what was on screen + a screenshot.
      if (cls.verdict !== "ACCESSIBLE") {
        const vis  = await readVisible(page);
        const shot = await captureShot(page, SHOT_DIR, host);
        console.log(`      seen: ${describePage(ev, vis, wait)}`);
        if (shot) console.log(`      shot: ${shot}`);
      }
    } catch (e) {
      review++;
      console.log(`  ? ${adId.padEnd(36)} ERROR  ${String((e as Error).message).split("\n")[0]}`);
    } finally {
      await page.close().catch(() => {});
    }
  }

  await ctx.close();
  await browser.close();

  console.log(`\n  ─────────────────────────────────────────────`);
  console.log(`  ACCESSIBLE ${accessible}   REVIEW ${review}   INACCESSIBLE ${inaccessible}   of ${CASES.length}`);
  console.log(`  ─────────────────────────────────────────────\n`);
}

main().catch(err => { console.error("Fatal:", err); process.exit(1); });
