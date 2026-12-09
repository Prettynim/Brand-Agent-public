/**
 * tools/watchdog.js
 *
 * Monitors the Brand Agent Tool Hub (tools/hub-server.ts).
 * - Auto-restarts on crash (up to MAX_RESTARTS within WINDOW_MS)
 * - Emits structured WATCHDOG:{json} lines for monitoring
 * - Backs off exponentially after repeated crashes
 */

const cp   = require("child_process");
const path = require("path");

const ROOT          = path.join(__dirname, "..");
const MAX_RESTARTS  = 5;
const WINDOW_MS     = 60_000;   // 1 minute
const BASE_DELAY_MS = 2_000;

let proc         = null;
let restarts     = 0;
let windowStart  = Date.now();
let stopped      = false;

function emit(event) {
  process.stdout.write("WATCHDOG:" + JSON.stringify(event) + "\n");
}

function log(msg) {
  const ts = new Date().toISOString().slice(11, 19);
  process.stdout.write(`[${ts}] ${msg}\n`);
}

function start(attempt = 0) {
  if (stopped) return;

  const delay = attempt === 0 ? 0 : Math.min(BASE_DELAY_MS * Math.pow(2, attempt - 1), 30_000);
  if (delay > 0) {
    log(`Waiting ${delay}ms before restart #${restarts}…`);
    setTimeout(() => launch(), delay);
  } else {
    launch();
  }
}

function launch() {
  if (stopped) return;

  emit({ event: "start", restarts, ts: Date.now() });
  log(`Starting hub (restart #${restarts})`);

  proc = cp.spawn("npm", ["run", "hub"], {
    cwd:         ROOT,
    shell:       true,
    windowsHide: true,
    env:         { ...process.env, FORCE_COLOR: "0" },
    stdio:       ["ignore", "pipe", "pipe"],
  });

  proc.stdout.on("data", (buf) => {
    const lines = buf.toString().split(/\r?\n/).filter(Boolean);
    for (const line of lines) {
      log(`[hub] ${line}`);
      // Surface errors to monitor
      if (/error|exception|failed|crash/i.test(line)) {
        emit({ event: "hub_error", line, ts: Date.now() });
      }
    }
  });

  proc.stderr.on("data", (buf) => {
    const lines = buf.toString().split(/\r?\n/).filter(Boolean);
    for (const line of lines) {
      log(`[hub:err] ${line}`);
      emit({ event: "hub_stderr", line, ts: Date.now() });
    }
  });

  proc.on("close", (code) => {
    if (stopped) { emit({ event: "stopped", ts: Date.now() }); return; }

    emit({ event: "crash", code, restarts, ts: Date.now() });
    log(`Hub exited (code ${code})`);

    // Reset window counter if outside the window
    if (Date.now() - windowStart > WINDOW_MS) {
      restarts   = 0;
      windowStart = Date.now();
    }

    restarts++;
    if (restarts > MAX_RESTARTS) {
      emit({ event: "give_up", restarts, ts: Date.now() });
      log(`ERROR: Hub crashed ${restarts} times in ${WINDOW_MS / 1000}s — giving up. Fix the error and restart watchdog.`);
      process.exit(1);
    }

    start(restarts);
  });

  proc.on("error", (err) => {
    emit({ event: "spawn_error", message: err.message, ts: Date.now() });
    log(`Spawn error: ${err.message}`);
  });
}

// Graceful shutdown
process.on("SIGINT",  () => { stopped = true; proc?.kill("SIGTERM"); process.exit(0); });
process.on("SIGTERM", () => { stopped = true; proc?.kill("SIGTERM"); process.exit(0); });

// Health check ping every 30s
setInterval(() => {
  emit({ event: "heartbeat", uptime: process.uptime(), restarts, ts: Date.now() });
}, 30_000);

log("Watchdog started");
emit({ event: "watchdog_start", ts: Date.now() });
start(0);
