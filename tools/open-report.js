#!/usr/bin/env node
/**
 * tools/open-report.js
 * Starts `playwright show-report` on an available port and opens the browser.
 */

const cp   = require("child_process");
const path = require("path");

const REPORT_DIR = path.join(__dirname, "..", "reports", "html");

function openUrl(url) {
  if (process.platform === "win32") {
    cp.spawn("cmd", ["/c", "start", "", url], { windowsHide: true });
  } else if (process.platform === "darwin") {
    cp.exec(`open "${url}"`);
  } else {
    cp.exec(`xdg-open "${url}"`);
  }
}

const proc = cp.spawn(
  `npx playwright show-report "${REPORT_DIR}"`,
  [],
  { shell: true, stdio: ["ignore", "pipe", "pipe"], windowsHide: true }
);

let opened = false;
function scanForUrl(chunk, out) {
  const line = chunk.toString();
  try { out.write(line); } catch {}
  if (!opened) {
    const m = line.match(/https?:\/\/[^\s]+/);
    if (m) {
      opened = true;
      // Strip trailing punctuation that sentence context can append (e.g. "...9400. Press")
      openUrl(m[0].replace(/[.,;:!]+$/, ""));
    }
  }
}

proc.stdout.on("data", (chunk) => scanForUrl(chunk, process.stdout));
proc.stderr.on("data", (chunk) => {
  const text = chunk.toString();
  // Port already in use — a prior show-report server is still running.
  // Extract the port and open the browser against the existing server.
  if (!opened) {
    const m = text.match(/EADDRINUSE.*:(\d+)/);
    if (m) {
      opened = true;
      openUrl(`http://localhost:${m[1]}`);
      return;
    }
  }
  scanForUrl(chunk, process.stderr);
});
proc.on("error", (e) => { console.error("Failed to start report server:", e.message); process.exit(1); });
proc.on("close",  (code) => process.exit(code ?? 0));
