import * as fs   from "fs";
import * as path from "path";
import { Page, TestInfo } from "@playwright/test";
import { Logger } from "../src/helpers/Logger";
import {
  diagnoseFailure, diagnosisLine, jsDisabledDiagnosis, TrDiagnosis,
  AGENT_URL_RE, AgentNetSummary, ClassifyInput,
} from "../tools/modules/tr-diagnose";

const log = new Logger("TestHelper");

// ── Site list ─────────────────────────────────────────────────────────────────

export interface TestSite {
  name: string;
  url:  string;
  /** Carried by the hub's Test Runner when the list came from pasted adIDs. */
  adID?:       string;
  status?:     string;   // portal lifecycle Status — "Shipped", "Flighting", …
  jsEnabled?:  string;   // portal IsJSEnabled — "false" means the widget can never render
}

/**
 * Portal `IsJSEnabled = false` ⇒ the merchant is NOT TESTABLE: the gate's diagnosis, which
 * every TC is skipped with. Only an explicit "false" — blank is UNKNOWN and runs.
 */
export function jsDisabledGate(site: TestSite): TrDiagnosis | null {
  return /^false$/i.test(site.jsEnabled ?? "") ? jsDisabledDiagnosis(site.name, site.adID ?? site.name) : null;
}

/**
 * Watches the page's agent-origin traffic (`AGENT_URL_RE`) for the whole session — the
 * network half of the diagnosis. Status codes are structural evidence: an agent 5xx names
 * the failing service where a DOM timeout only names the symptom.
 */
export class AgentNet {
  private requests = 0;
  private slowestMs = 0;
  private readonly errors: string[] = [];
  private readonly failed: string[] = [];

  watch(page: Page): this {
    page.on("response", (r) => {
      const url = r.url();
      if (!AGENT_URL_RE.test(url)) return;
      this.requests++;
      const t = r.request().timing();
      const ms = t && t.responseEnd > 0 ? Math.round(t.responseEnd) : 0;
      if (ms > this.slowestMs) this.slowestMs = ms;
      if (r.status() >= 400 && this.errors.length < 20) this.errors.push(`${r.status()} ${url.slice(0, 140)}`);
    });
    page.on("requestfailed", (req) => {
      const url = req.url();
      if (!AGENT_URL_RE.test(url) || this.failed.length >= 20) return;
      const why = req.failure()?.errorText ?? "failed";
      // A navigation away aborts in-flight requests — that is the test moving on, not a failure.
      if (/ERR_ABORTED|NS_BINDING_ABORTED/i.test(why)) return;
      this.failed.push(`${why} ${url.slice(0, 140)}`);
    });
    return this;
  }

  summary(): AgentNetSummary {
    return { requests: this.requests, errors: [...this.errors], failed: [...this.failed], slowestMs: this.slowestMs };
  }
}

/**
 * Record a timing/measurement on the test (`metric` annotation). gui-reporter forwards it to
 * the hub, which exports it — e.g. `chatOpenMs`, `responseMs`.
 */
export function metric(testInfo: TestInfo, name: string, value: number | string): void {
  testInfo.annotations.push({ type: "metric", description: `${name}=${value}` });
}

/**
 * The sites every spec iterates.
 *
 * `SITES_FILE` overrides the default so a run can be scoped to a subset WITHOUT rewriting
 * the saved list: the hub's Test Runner writes only the merchants you ticked to
 * `test-data/.run-sites.json` and points the run at it. Read at require-time (not
 * imported) so the override is honoured — a static `import sites from …json` is resolved
 * before any env var can matter, which is why site selection in the hub was silently
 * ignored and every run executed the whole list.
 */
export function loadSites(): TestSite[] {
  const file = process.env.SITES_FILE
    ? path.resolve(process.env.SITES_FILE)
    : path.join(__dirname, "..", "test-data", "sites.json");
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return Array.isArray(parsed) ? parsed as TestSite[] : [];
  } catch (e) {
    log.error(`Could not read the site list at ${file}: ${e instanceof Error ? e.message : String(e)}`);
    return [];
  }
}

const A = {
  reset: "\x1b[0m",
  gray:  "\x1b[90m",
  green: "\x1b[32m",
  red:   "\x1b[31m",
};

/** Log a check result before the assertion fires. */
export function check(label: string, found: unknown, pass: boolean) {
  const icon = pass ? `${A.green}✔${A.reset}` : `${A.red}✖${A.reset}`;
  const line = `${icon} ${label}: ${found}`;
  if (pass) log.info(line);
  else      log.error(line);
}

/** The step currently executing — reported as "where it broke" on a failure. */
let currentStep = "";
export const lastStep = (): string => currentStep;

/** Wraps test steps with ▶ / ✔ / ✖ progress logging and duration. */
export async function step<T>(label: string, fn: () => Promise<T>): Promise<T> {
  log.info(`  ▶ ${label}`);
  currentStep = label;
  const start = Date.now();
  try {
    const result = await fn();
    const dur = ((Date.now() - start) / 1000).toFixed(1);
    log.info(`  ${A.green}✔${A.reset} ${label}  ${A.gray}(${dur}s)${A.reset}`);
    return result;
  } catch (e: unknown) {
    const dur = ((Date.now() - start) / 1000).toFixed(1);
    const msg = e instanceof Error ? e.message.split("\n")[0] : String(e);
    log.error(`  ${A.red}✖${A.reset} ${label}  ${A.gray}(${dur}s)${A.reset}: ${msg}`);
    throw e;
  }
}

export async function attachScreenshot(page: Page, label: string, testInfo: TestInfo) {
  const buf = await page.screenshot({ fullPage: false });
  await testInfo.attach(label, { body: buf, contentType: "image/png" });
  log.info(`📸 Screenshot attached: ${label}`);
}

// ── Failure diagnosis ─────────────────────────────────────────────────────────

/**
 * Explain a failed TC and leave a receipt.
 *
 * Writes a screenshot, reads what was on screen, classifies WHY it failed
 * (`tools/modules/tr-diagnose.ts`), then attaches the whole verdict as
 * `tr-diagnosis` JSON. `gui-reporter.js` forwards that attachment to the hub, which
 * renders it in the Test Runner table and exports it — so "TC2 timed out" becomes
 * "Brand Agent not on the page · owner: injection · here is the screenshot".
 *
 * Never throws: a diagnosis that crashes would mask the failure it is describing.
 */
export async function reportFailure(
  page:     Page | null,
  site:     TestSite,
  tc:       string,
  testInfo: TestInfo,
  error:    unknown,
  extra:    { net?: AgentNetSummary | null; apiSecondOpinion?: ClassifyInput["apiSecondOpinion"] } = {},
): Promise<TrDiagnosis | null> {
  try {
    // `testInfo.error` is a plain { message, stack } (TestInfoError), not an Error — String()
    // of it read "[object Object]" and starved every error-text rung of the classifier.
    const message = error instanceof Error ? error.message
      : error && typeof error === "object" && typeof (error as { message?: unknown }).message === "string"
        ? (error as { message: string }).message
        : String(error);
    const usable  = page && !page.isClosed() ? page : null;

    const d = await diagnoseFailure(usable as never, {
      site: site.name, adID: site.adID ?? site.name, tc,
      step: lastStep(), error: message, jsEnabled: site.jsEnabled,
      net: extra.net, apiSecondOpinion: extra.apiSecondOpinion,
    });

    log.error(`\n${diagnosisLine(d)}`);
    await testInfo.attach("tr-diagnosis", {
      body: Buffer.from(JSON.stringify(d)), contentType: "application/json",
    });
    if (d.shot && fs.existsSync(d.shot)) {
      await testInfo.attach(`${tc} failure screenshot`, { path: d.shot, contentType: "image/png" });
    }
    return d;
  } catch (e) {
    log.error(`Diagnosis failed (the original failure stands): ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}
