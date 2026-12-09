/**
 * tools/case-report.ts
 *
 * MCP Hub Daily Operational Report — reads tools/data/case-log.csv and reports
 * merchant case resolution for a target operational day (default: today).
 *
 * Run:
 *   npm run case-report              # today
 *   npm run case-report -- --date=2026-07-08   # a specific day
 *
 * Metrics:
 *   Resolved today  — distinct merchants that reached "Resolved" on the target day.
 *   Current backlog — merchants whose LATEST status is Open or In Progress.
 *   Opened today    — distinct merchants whose case was first opened on the target day.
 */

import { buildDailyReport, isoNow } from "./modules/case-log";

function arg(name: string): string | undefined {
  const hit = process.argv.find(a => a.startsWith(`--${name}=`));
  return hit ? hit.split("=")[1] : undefined;
}

const day = arg("date") ?? isoNow().slice(0, 10);   // YYYY-MM-DD

console.log(buildDailyReport(day).markdown);
