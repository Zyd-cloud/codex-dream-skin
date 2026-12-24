// Codex Dream Skin — the long-lived worker.
//
// Windows can end the entire job when Magpie retires its plugin host. Normal
// page actions use the local page service to avoid restarting that job. A
// replacement worker recovers completed receipts from the state directory.
//
// Jobs:
//   1. bootstrap  — deploy the engine, seed a theme, create the shortcuts
//   2. supervise  — keep the injector alive and pointed at Codex's browser id
//   3. serve      — poll the selected request, run it, publish page/state.js
//
// The page service reads the JSON inside state.js. Magpie's original frame
// can also load it as a sibling script when the service is unavailable.

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { download, fetchJson, LIMIT } from "./netguard.mjs";
import { installation, missingTracker, registrationFile, currentRequest, replaceFile } from "./installation.mjs";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { applyDesktopModulePath } from "./psenv.mjs";
import { readLock, resolveLockState, touchLockFile } from "./proclive.mjs";

// Every PowerShell this worker starts inherits the module path of whatever
// started it. Left alone, that can put the PowerShell 7 module folders in
// front of a Windows PowerShell 5.1 child, and the engine then runs modules
// that need .NET Core. Fixing it once, here, covers the worker and every
// script it spawns.
applyDesktopModulePath();
// Pass the exact runtime of this worker to every child, including the guard.
// Magpie ships Bun even when the user has never installed Node.js.
process.env.CODEX_DREAM_SKIN_RUNTIME = process.execPath;

const ROOT = path.dirname(fileURLToPath(import.meta.url));
// Derive the state root from LOCALAPPDATA when it is there: a preview host runs
// with a redirected environment, and homedir() then points somewhere the engine
// is not, which surfaced as "missing helper: control-dream-skin.ps1".
const STATE_ROOT =
  (process.argv[2] === "--state-root" && process.argv[3])
  || process.env.CODEX_DREAM_SKIN_ROOT
  || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "CodexDreamSkin");
const ENGINE = path.join(STATE_ROOT, "engine");
const PAGE_DIR = path.join(ROOT, "page");
const PREVIEW_DIR = path.join(PAGE_DIR, "previews");
const PLUGINS_JSON = registrationFile(ROOT);
const REMOVED = path.join(STATE_ROOT, "uninstalled.json");
const LOG_FILE = path.join(STATE_ROOT, "plugin-autostart.log");
const PID_FILE = path.join(STATE_ROOT, "worker.pid");
const BOOTSTRAP_MARKER = path.join(STATE_ROOT, "bootstrap.json");
const CLAIM_DIR = path.join(STATE_ROOT, "claims");
const WORKER_DIR = path.join(STATE_ROOT, "workers");
const MARKET_FILE = path.join(STATE_ROOT, "market.json");

const SUPERVISE_MS = 15_000;
const SUPERVISE_WATCHDOG_MS = 150_000;
const HEARTBEAT_MS = 10_000;
const COMMAND_POLL_MS = 1_500;
const STATE_REFRESH_MS = 30_000;
const MARKET_AUTO_REFRESH_MS = 6 * 60 * 60 * 1000;
const BOOTSTRAP_MAX_AGE_MS = 6 * 60 * 60 * 1000;
// A Magpie plugin update can briefly remove the entry while it swaps files.
// Only treat the plugin as uninstalled after it stays absent for two minutes.
const PLUGIN_MISSING_GRACE_MS = 120_000;
const HEALTH_INTERVAL_MS =
  Number(process.env.CODEX_DREAM_SKIN_HEALTH_MS) || 10 * 60 * 1000;
const HEALTH_DAILY_MS = 24 * 60 * 60 * 1000;
const WORKER_FRESH_MS = 60_000;

const missingTooLong = missingTracker(PLUGIN_MISSING_GRACE_MS);
let addedAt;
let deactivating = false;
const stopped = () => deactivating || fs.existsSync(REMOVED);
// The one place the CDP port is decided. Everything that opens or probes it —
// the launch flags, the injector watcher, the supervisor and the status probe —
// is handed this value, so changing the port means changing one line (or setting
// CODEX_DREAM_SKIN_PORT in the environment).
const PORT = Number(process.env.CODEX_DREAM_SKIN_PORT) || 9335;

let lastRequestId = "";
let lastPublishAt = 0;
let busy = false;
let publishRev = Date.now();   // monotonic per publish; survives no restart

// --- small helpers ----------------------------------------------------------

const LOG_MAX_BYTES = 512 * 1024;
const LOG_KEEP_LINES = 300;
const INJECTOR_ARCHIVES_TO_KEEP = 20;

let logBytes = -1;

/** Trim a log to its tail, so a plugin left running for months stays bounded. */
function rotateLog() {
  try {
    const tail = fs.readFileSync(LOG_FILE, "utf8")
      .split("\n")
      .filter((line) => line.length > 0)
      .slice(-LOG_KEEP_LINES)
      .join("\n");
    fs.writeFileSync(LOG_FILE, `${tail}\n`, "utf8");
    logBytes = Buffer.byteLength(tail);
  } catch {
    logBytes = 0;
  }
}

function log(message) {
  try {
    fs.mkdirSync(STATE_ROOT, { recursive: true });
    if (logBytes < 0) {
      try { logBytes = fs.statSync(LOG_FILE).size; } catch { logBytes = 0; }
    }
    const line = `${new Date().toISOString()} ${message}\n`;
    fs.appendFileSync(LOG_FILE, line);
    logBytes += Buffer.byteLength(line);
    if (logBytes > LOG_MAX_BYTES) rotateLog();
  } catch {}
}

/**
 * The injector supervisor archives its output on every restart, and nothing ever
 * removed the old ones — 30 files had piled up in three days.
 */
function pruneInjectorArchives() {
  try {
    const archives = fs.readdirSync(STATE_ROOT)
      .filter((name) => /^injector-runtime\.log(\.err)?\.\d{8}-\d{6}-\d+$/.test(name))
      .map((name) => ({
        name,
        at: fs.statSync(path.join(STATE_ROOT, name)).mtimeMs,
      }))
      .sort((a, b) => b.at - a.at);
    for (const old of archives.slice(INJECTOR_ARCHIVES_TO_KEEP)) {
      try { fs.rmSync(path.join(STATE_ROOT, old.name), { force: true }); } catch {}
    }
  } catch {}
}

/**
 * Theme previews outlive the theme when it is deleted, and nothing removed them.
 * Only ever run this with a non-empty theme list: an empty one would be a failed
 * status read, and would wipe every preview.
 */
function pruneOrphanPreviews(themes) {
  if (!Array.isArray(themes) || themes.length === 0) return;
  try {
    const ids = new Set(themes.map((t) => String(t.id)));
    let removed = 0;
    for (const name of fs.readdirSync(PREVIEW_DIR)) {
      if (!name.endsWith(".jpg") || name.startsWith("market-")) continue;
      const id = name.slice(0, -4);
      if (ids.has(id)) continue;
      try { fs.rmSync(path.join(PREVIEW_DIR, name), { force: true }); removed += 1; } catch {}
    }
    if (removed > 0) log(`pruned ${removed} orphaned theme preview(s)`);
  } catch {}
}

// --- background self-check ---------------------------------------------------
//
// Everything here has bitten this plugin at least once: 27 stray workers, 189 MB
// of archived backgrounds, a 50-file archive pile, corrupt previews that never
// retried, a supervisor that silently stopped. None of them raised anything — the
// only symptom was "the page looks wrong", days later. This pass watches the same
// numbers and writes to the log when one crosses a line.
//
// It stays in the background on purpose: no UI badge, no toast. And it only
// writes on a *change* (plus one summary a day) so a healthy install stays quiet.

const HEALTH_MIN_BYTES = 1024 * 1024;
const HEALTH_LIMITS = {
  imageBytes: 300 * HEALTH_MIN_BYTES,
  imageFiles: 200,
  marketPreviews: 800,
  claims: 60,
  pluginLogBytes: 2 * LOG_MAX_BYTES,
  watchLogBytes: 8 * HEALTH_MIN_BYTES,
  stateBytes: 400 * 1024,
};

let lastHealthIssues = null;      // array of strings, or null before the first pass
let lastHealthSummaryAt = 0;
let lastStateSnapshot = null;     // the freshest status the worker has seen

function directoryStats(dir) {
  let files = 0;
  let bytes = 0;
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        const sub = directoryStats(full);
        files += sub.files;
        bytes += sub.bytes;
      } else {
        files += 1;
        try { bytes += fs.statSync(full).size; } catch {}
      }
    }
  } catch {}
  return { files, bytes };
}

function fileSize(file) {
  try { return fs.statSync(file).size; } catch { return 0; }
}

/**
 * Gather the numbers and decide what is wrong. Returns the issue list plus a
 * one-line metric summary, so the log entry can be read without digging.
 */
function collectHealth() {
  const issues = [];
  const metrics = [];

  const workers = pruneWorkerMarkers();
  metrics.push(`workers=${workers}`);
  if (workers > 1) {
    issues.push(`${workers} worker processes sharing the lock (expected 1)`);
  }

  const images = directoryStats(path.join(STATE_ROOT, "images"));
  const imageMB = Math.round(images.bytes / HEALTH_MIN_BYTES);
  metrics.push(`images=${images.files}/${imageMB}MB`);
  if (images.bytes > HEALTH_LIMITS.imageBytes || images.files > HEALTH_LIMITS.imageFiles) {
    issues.push(`images/ holds ${images.files} files (${imageMB} MB)`);
  }

  let localPreviews = 0;
  let marketPreviews = 0;
  try {
    for (const name of fs.readdirSync(PREVIEW_DIR)) {
      if (!name.endsWith(".jpg")) continue;
      if (name.startsWith("market-")) marketPreviews += 1;
      else localPreviews += 1;
    }
  } catch {}
  metrics.push(`previews=${localPreviews}+${marketPreviews}`);
  if (marketPreviews > HEALTH_LIMITS.marketPreviews) {
    issues.push(`${marketPreviews} market thumbnails cached`);
  }
  const knownThemes = Array.isArray(lastStateSnapshot?.themes) ? lastStateSnapshot.themes.length : 0;
  if (knownThemes > 0 && localPreviews > knownThemes) {
    issues.push(`${localPreviews - knownThemes} theme preview(s) no longer match a theme`);
  }

  let claims = 0;
  try { claims = fs.readdirSync(CLAIM_DIR).length; } catch {}
  metrics.push(`claims=${claims}`);
  if (claims > HEALTH_LIMITS.claims) {
    issues.push(`${claims} request claims retained`);
  }

  const pluginLog = fileSize(LOG_FILE);
  metrics.push(`log=${Math.round(pluginLog / 1024)}KB`);
  if (pluginLog > HEALTH_LIMITS.pluginLogBytes) {
    issues.push(`plugin-autostart.log is ${Math.round(pluginLog / 1024)} KB (rotation is not keeping up)`);
  }

  const watchLog = fileSize(path.join(STATE_ROOT, "codex-watch.log"));
  metrics.push(`watch=${Math.round(watchLog / 1024)}KB`);
  if (watchLog > HEALTH_LIMITS.watchLogBytes) {
    issues.push(`codex-watch.log is ${Math.round(watchLog / 1024)} KB (its rotation is not running)`);
  }

  const stateBytes = fileSize(path.join(PAGE_DIR, "state.js"));
  metrics.push(`state=${Math.round(stateBytes / 1024)}KB`);
  if (stateBytes > HEALTH_LIMITS.stateBytes) {
    issues.push(`state.js is ${Math.round(stateBytes / 1024)} KB`);
  }

  // The injector is only expected to be fresh while Codex is running with CDP
  // open. Its absence otherwise is normal, not a fault.
  if (lastStateSnapshot?.cdpUp) {
    const fresh = Boolean(lastStateSnapshot.injector?.fresh);
    metrics.push(`injector=${fresh ? "fresh" : "stale"}`);
    if (!fresh) {
      issues.push("Codex exposes CDP but the injector is not attached");
    }
  } else {
    metrics.push("injector=n/a");
  }

  return { issues, summary: metrics.join(" ") };
}

function healthTick() {
  const { issues, summary } = collectHealth();
  const previous = lastHealthIssues;
  const changed = previous === null
    || previous.length !== issues.length
    || previous.some((item, index) => item !== issues[index]);

  if (issues.length > 0) {
    if (changed) {
      log(`health: ${issues.length} issue(s) — ${issues.join("; ")} | ${summary}`);
    }
    lastHealthIssues = issues;
    return;
  }

  if (previous && previous.length > 0) {
    log(`health: back to normal (was ${previous.length} issue(s)) | ${summary}`);
    lastHealthIssues = [];
    lastHealthSummaryAt = Date.now();
    return;
  }

  // Nothing wrong: say so once a day, so a silent log is not ambiguous.
  if (Date.now() - lastHealthSummaryAt > HEALTH_DAILY_MS) {
    lastHealthSummaryAt = Date.now();
    log(`health: ok | ${summary}`);
  }
  lastHealthIssues = [];
}

/** Generate the missing theme previews — a fresh install has none. */
function ensurePreviews(themes) {
  if (!Array.isArray(themes) || themes.length === 0) return;
  if (!themes.some((t) => !t.preview)) return;
  const result = control("refresh-previews", [], 120000);
  if (result?.generated > 0) log(`generated ${result.generated} theme preview(s)`);
  return result?.generated > 0;
}

function readOptions() {
  if (stopped()) { stopTasks(); return null; }
  const registration = installation(PLUGINS_JSON, ROOT);
  if (registration.state === "replaced" || registration.state === "disabled") {
    log("registration " + registration.state + "; releasing the worker");
    stopTasks();
    return null;
  }
  if (missingTooLong(registration.state)) { deactivateAfterUninstall(); return null; }
  if (registration.state !== "active") return null;
  addedAt = registration.entry.addedAt;
  return { request: currentRequest(ROOT, STATE_ROOT, registration.entry) };
}

const shutdown = new AbortController();
const networkSignal = (timeout = 20000) => AbortSignal.any([shutdown.signal, AbortSignal.timeout(timeout)]);
const timers = new Set();
function schedule(fn, ms, repeat = false) {
  const timer = (repeat ? setInterval : setTimeout)(() => {
    if (!repeat) timers.delete(timer);
    if (!deactivating) fn();
  }, ms);
  timers.add(timer);
  return timer;
}

function runPs(script, args, timeoutMs = 120000) {
  const bin = path.join(ENGINE, "scripts", script);
  if (!fs.existsSync(bin)) return { ok: false, error: `missing helper: ${script}` };
  // A spawnSync blocks the event loop, so the heartbeat cannot beat while it
  // runs. Beat once up front: the lock file then goes quiet from the start
  // of the call, not from whatever the last heartbeat happened to be.
  touchLockFile(PID_FILE);
  try {
    const out = spawnSync("powershell.exe",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", bin, ...args],
      { encoding: "utf8", timeout: timeoutMs, windowsHide: true });
    const line = (out.stdout || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop();
    if (!line) {
      // Say what actually went wrong: the engine prints its own error as JSON,
      // so an empty stdout means the script died before that -- and the
      // reason is in stderr.
      const detail = `${out.stderr || ""} ${out.error?.message || ""}`.trim().replace(/\s+/g, " ");
      return { ok: false, error: detail.slice(0, 300) || "no output" };
    }
    try { return JSON.parse(line); } catch { return { ok: false, error: line.slice(0, 300) }; }
  } catch (error) {
    return { ok: false, error: `${error?.message ?? error}` };
  }
}

function control(action, extra = [], timeoutMs = 120000, withStatus = false) {
  const args = ["-Action", action, "-StateRoot", STATE_ROOT, "-PreviewDir", PREVIEW_DIR, "-Port", String(PORT), ...extra];
  // -WithStatus folds the status read into this call. Asking separately costs a
  // second PowerShell startup (~1.6 s) for data this action already touched.
  if (withStatus) args.push("-WithStatus");
  return runPs("control-dream-skin.ps1", args, timeoutMs);
}

// --- 1. bootstrap -----------------------------------------------------------

function fileDigest(file) {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

/** Copy files that differ, writing beside the target and renaming into place. */
function syncTree(source, target) {
  let copied = 0;
  const walk = (src, dest) => {
    try { fs.mkdirSync(dest, { recursive: true }); } catch { return; }
    let entries;
    try { entries = fs.readdirSync(src, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const from = path.join(src, entry.name);
      const to = path.join(dest, entry.name);
      if (entry.isDirectory()) { walk(from, to); continue; }
      try {
        const sourceSize = fs.statSync(from).size;
        let same = false;
        try { same = fs.statSync(to).size === sourceSize && fileDigest(from) === fileDigest(to); } catch {}
        if (same) continue;
        // Atomic replace: the injector supervisor may be starting a process
        // that reads this file, and it must never see a half-written one.
        const staging = `${to}.incoming`;
        fs.copyFileSync(from, staging);
        fs.renameSync(staging, to);
        copied += 1;
      } catch {}
    }
  };
  walk(source, target);
  return copied;
}

/**
 * Bring the deployed engine to the version this plugin ships.
 *
 * bootstrap only copied the engine when nothing was deployed yet, so anyone who
 * updated the plugin kept running the engine from their first install — a newer
 * worker would then call a helper that did not understand its arguments. That is
 * exactly how a `-Port` parameter reached a bootstrap that had never heard of it.
 */
function syncEngine() {
  const source = path.join(ROOT, "engine");
  if (!fs.existsSync(path.join(source, "scripts", "injector.mjs"))) return;
  try {
    const copied = syncTree(source, ENGINE);
    // A cached bootstrap can be hours old on update. Refresh the launcher
    // without recreating shortcuts or changing settings.
    for (const name of ["launch-codex.ps1", "launch-codex-hidden.vbs"]) {
      const from = path.join(ROOT, "launcher", name);
      const to = path.join(STATE_ROOT, name);
      if (!fs.existsSync(from) || (fs.existsSync(to) && fileDigest(from) === fileDigest(to))) continue;
      fs.copyFileSync(from, to + ".incoming");
      fs.renameSync(to + ".incoming", to);
    }
    if (copied > 0) log(`engine synced from the plugin (${copied} file(s) updated)`);
  } catch (error) {
    log(`engine sync failed: ${error?.message ?? error}`);
  }
}

function bootstrapNeeded() {
  if (!fs.existsSync(path.join(ENGINE, "scripts", "injector.mjs"))) return true;
  try {
    const marker = JSON.parse(fs.readFileSync(BOOTSTRAP_MARKER, "utf8"));
    if (typeof marker.at === "number" && Date.now() - marker.at < BOOTSTRAP_MAX_AGE_MS &&
        fs.existsSync(path.join(STATE_ROOT, "active-theme", "theme.json"))) return false;
  } catch {}
  return true;
}

function bootstrap() {
  if (stopped()) return;
  if (!bootstrapNeeded()) return { ok: true, cached: true };
  const result = runPs("bootstrap-dream-skin.ps1", [
    "-EngineRoot", ENGINE,
    "-StateRoot", STATE_ROOT,
    "-PreviewDir", PREVIEW_DIR,
    "-ThemeLibrary", path.join(ROOT, "themes"),
    "-DefaultThemeId", "z-hou-qingmei",
    "-LauncherDir", path.join(ROOT, "launcher"),
    "-Port", String(PORT),
    // Opting out has to be sticky: bootstrap re-runs every few hours, so a
    // shortcut the user deleted would otherwise reappear. The marker file is
    // created by the user, never by the plugin.
    ...(fs.existsSync(path.join(STATE_ROOT, "no-shortcuts.flag")) ? ["-SkipShortcuts"] : []),
  ], 180000);
  log(`bootstrap: ${result?.ok ? "ok" : "failed"} ${result?.error || JSON.stringify(result?.steps || {})}`);
  if (result?.ok) {
    try { fs.writeFileSync(BOOTSTRAP_MARKER, JSON.stringify({ at: Date.now() }), "utf8"); } catch {}
  }
  return result;
}

// A failed first run must not launch Codex or look like an empty, working
// library. Keep polling the registration so refresh and uninstall still work.
let setupError = "";
let nextSetupCheck = 0;
function setup() {
  const result = bootstrap();
  if (stopped()) return;
  setupError = result?.ok ? "" : result?.error || "首次配置失败";
  nextSetupCheck = Date.now() + (setupError ? 60_000 : BOOTSTRAP_MAX_AGE_MS);
  if (setupError) {
    publish({ id: "", ok: false, error: setupError, state: buildState() });
    return;
  }
  pruneIfDue();
  supervise();
  startHelper("watch-codex", ["-Port", String(PORT)]);
  const snapshot = buildState();
  // Magpie may have restarted the entire process tree since the last click.
  // Retain only the reply. Theme and injector state must come from this run.
  if (!latestReply && snapshot.ok !== false) latestReply = recoverLastReply();
  publish({ id: "", ok: snapshot.ok !== false, error: snapshot.error, state: snapshot });
  pruneOrphanPreviews(snapshot.themes);
  if (ensurePreviews(snapshot.themes)) publish({ id: "", ok: true, state: buildState() });
  lastPublishAt = Date.now();
}

// --- 2. supervision ---------------------------------------------------------

const PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000;
let lastPruneAt = 0;

/**
 * Reclaim the archived background copies. Each theme switch writes a new one,
 * so without this the folder reached 189 MB with a single file still in use.
 * Six-hourly is plenty; it is also the only place that touches images/, so it
 * cannot race a switch that just wrote one.
 */
function pruneIfDue() {
  if (setupError) return;
  if (Date.now() - lastPruneAt < PRUNE_INTERVAL_MS) return;
  lastPruneAt = Date.now();
  const result = control("prune", [], 120000);
  if (result?.removed > 0) {
    const mb = Math.round((result.freedBytes || 0) / (1024 * 1024));
    log(`pruned ${result.removed} archived image(s), freed ${mb} MB`);
  }
}

let superviseInFlight = false;
let supervisor = null;

/**
 * Keep the injector alive, without blocking the command loop.
 *
 * `runPs` is a spawnSync, and ensure-injector takes ~2 s. Run on a 15 s timer it
 * held the single thread for 14 % of the time, so a click in the page could sit
 * behind supervision for seconds. Nothing here needs the result, so it goes to a
 * child process instead.
 *
 * ensure-injector guards its own body with a named mutex, so an overlapping run
 * just exits — but the in-flight flag keeps us from piling up processes anyway.
 */
function supervise() {
  if (setupError || superviseInFlight || stopped()) return;
  const script = path.join(ENGINE, "scripts", "ensure-injector.ps1");
  if (!fs.existsSync(script)) return;
  superviseInFlight = true;
  try {
    const child = spawn("powershell.exe", [
      "-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden",
      "-File", script, "-StateRoot", STATE_ROOT, "-Port", String(PORT),
    ], { stdio: "ignore", windowsHide: true });
    // Without a watchdog a single hung PowerShell would leave the flag set for
    // the life of the worker, and supervision would stop silently.
    supervisor = child;
    const watchdog = schedule(() => {
      try { child.kill(); } catch {}
      superviseInFlight = false;
      log("supervise watchdog: a run did not return, cleared it");
    }, SUPERVISE_WATCHDOG_MS);
    watchdog.unref?.();
    const clear = () => {
      clearTimeout(watchdog);
      timers.delete(watchdog);
      if (supervisor !== child) return;
      supervisor = null;
      superviseInFlight = false;
    };
    child.on("exit", (code) => {
      if (supervisor === child && code === 0 && !stopped() && !lastStateSnapshot?.paused &&
          lastStateSnapshot?.cdpUp && !lastStateSnapshot.injector?.fresh) {
        // A successful supervisor can attach after setup took its snapshot.
        // Recheck on the next command poll instead of waiting half a minute.
        lastPublishAt = 0;
      }
      clear();
    });
    child.on("error", (error) => {
      clear();
      log(`supervise failed: ${error?.message ?? error}`);
    });
  } catch (error) {
    superviseInFlight = false;
    log(`supervise failed: ${error?.message ?? error}`);
  }
}

// The worker is already independent of Magpie. On Windows, starting another
// detached console for powershell.exe can exit before it reads -File. Use a
// normal hidden child and unref it so it does not delay worker shutdown.
function startHelper(name, args) {
  if (stopped()) return;
  const script = path.join(ENGINE, "scripts", name + ".ps1");
  if (!fs.existsSync(script)) return;
  try {
    const child = spawn("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden",
      "-File", script, "-StateRoot", STATE_ROOT, ...args,
    ], { stdio: "ignore", windowsHide: true });
    child.on("error", error => log(name + " failed: " + error.message));
    child.on("exit", code => { if (code && !stopped()) log(name + " exited with code " + code); });
    child.unref();
  } catch (error) { log(name + " failed: " + error.message); }
}

// --- 3. the page ------------------------------------------------------------

/**
 * The market catalog, held once in memory.
 *
 * It used to be a read-modify-write on market.json from several places: the
 * background thumbnail fetch after a load, and the on-demand fetch the page
 * triggers when it reveals more cards. Each held its own snapshot, so whichever
 * wrote last erased the other's progress and previews silently went missing
 * again. One array that every path mutates removes the race by construction.
 */
let marketCache = null;

function loadMarketCache() {
  if (marketCache) return marketCache;
  try {
    const parsed = JSON.parse(fs.readFileSync(MARKET_FILE, "utf8"));
    marketCache = Array.isArray(parsed) ? parsed : [];
  } catch {
    marketCache = [];
  }
  return marketCache;
}

function saveMarketCache() {
  if (stopped() || !marketCache) return;
  try {
    fs.mkdirSync(STATE_ROOT, { recursive: true });
    const target = MARKET_FILE;
    const temp = `${target}.tmp`;
    // Atomic: a reader never sees a half-written catalog.
    fs.writeFileSync(temp, JSON.stringify(marketCache), "utf8");
    fs.renameSync(temp, target);
  } catch (error) {
    log(`market save failed: ${error?.message ?? error}`);
  }
}

function buildState(statusOverride) {
  if (setupError) return { ok: false, error: setupError, themes: [], market: [] };
  const status = statusOverride || control("status", [], 60000);
  if (!status || status.ok === false) {
    return { ok: false, error: status?.error || "status unavailable", themes: [] };
  }
  // `status` already counted the injectors; asking again with a second CIM
  // query cost another ~700 ms on every state build for nothing.
  const injectorCount = Number(status.injectorCount) || 0;
  const themes = Array.isArray(status.themes) ? status.themes : [];

  // `installed` is derived from the theme library on every read. The cached
  // catalog only says what was installed when the market was last loaded, so
  // trusting it left a just-installed theme still offering 「安装」.
  const installedIds = new Set(themes.map((t) => t.id));
  // One directory listing instead of 500 stats, and it keeps the catalog honest:
  // a preview recorded in market.json can still be gone (folder moved, previews
  // cleared). Handing the page a name for a missing file broke the grid and,
  // because the entry claimed a preview, stopped it from being re-requested.
  let previewFiles = new Set();
  try { previewFiles = new Set(fs.readdirSync(PREVIEW_DIR)); } catch {}
  const market = loadMarketCache().map((entry) => {
    // Repair missing cache fields and invalidate deleted files in the shared
    // entry as well. Otherwise a later thumbnail request incorrectly skips it.
    const cachedName = thumbnailName(String(entry.themeId || entry.id));
    entry.preview = previewFiles.has(cachedName) ? cachedName : "";
    const preview = entry.preview || "";
    return {
      ...entry,
      preview,
      installed: installedIds.has(entry.themeId),
    };
  });

  const snapshot = {
    paused: Boolean(status.paused),
    active: status.active || "",
    themes,
    codexRunning: Boolean(status.codexRunning),
    cdpUp: Boolean(status.cdpUp),
    codexCdp: Boolean(status.codexCdp),
    injector: injectorCount > 0
      ? { count: injectorCount, fresh: Boolean(status.injectorFresh) }
      : null,
    market,
    at: Date.now(),
  };
  // The health pass reads this instead of querying again.
  lastStateSnapshot = snapshot;
  return snapshot;
}

// A background refresh can win the race with the next page poll. Carry the
// latest interactive reply into those snapshots until another command lands.
let latestReply = null;
function publish(payload) {
  if (stopped()) return false;
  try {
    fs.mkdirSync(PAGE_DIR, { recursive: true });
    const target = path.join(PAGE_DIR, "state.js");
    const temp = `${target}.tmp`;
    // `rev` lets the page tell "this is a new snapshot" from "the same one,
    // read again". Without it the page rebuilt every card every poll, which
    // threw away and re-created every <img> twice a second.
    if (payload.id) {
      const { id, ok, message, error } = payload;
      latestReply = { id, ok, message, error };
    }
    const body = { ...payload, ...latestReply, rev: ++publishRev };
    fs.writeFileSync(temp, `globalThis.__DREAM_SKIN_STATE__ = ${JSON.stringify(body)};\n`, "utf8");
    replaceFile(temp, target);
    return true;
  } catch (error) {
    log(`publish failed: ${error?.message ?? error}`);
    return false;
  }
}

// Keep the small receipt separate from the potentially large, stale snapshot.
// Older claims only stored success/failure, which is enough to avoid replay.
function receipt(id, result) {
  return {
    id, ok: result?.ok === true,
    error: typeof result?.error === "string" ? result.error : "",
    message: typeof result?.message === "string" ? result.message : "",
  };
}

function claimFiles() {
  return fs.readdirSync(CLAIM_DIR)
    .filter(name => /^[a-z0-9_-]{1,128}\.json$/i.test(name))
    .map(name => ({ name, at: fs.statSync(path.join(CLAIM_DIR, name)).mtimeMs }))
    .sort((a, b) => b.at - a.at);
}

function recoverLastReply() {
  try {
    for (const { name } of claimFiles()) {
      try {
        const record = JSON.parse(fs.readFileSync(path.join(CLAIM_DIR, name), "utf8"));
        if (record?.done === true && name === record.id + ".json" && record.action !== "market-thumbs") {
          return receipt(record.id, record);
        }
      } catch {}
    }
  } catch {}
  return null;
}

// Only this worker owns the slot. A previous worker cannot finish a pending
// claim, but a thumbnail request queued by this worker can still be in flight.
const pendingClaims = new Set();
const retryableActions = new Set(["sync", "refresh", "market-load", "market-thumbs"]);
function claimRequest(id, action) {
  if (pendingClaims.has(id)) return null;
  const claimPath = path.join(CLAIM_DIR, id + ".json");
  try {
    fs.mkdirSync(CLAIM_DIR, { recursive: true });
    try {
      fs.writeFileSync(claimPath, JSON.stringify({ id, action, at: Date.now() }),
        { encoding: "utf8", flag: "wx" });
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      let record;
      try { record = JSON.parse(fs.readFileSync(claimPath, "utf8")); }
      catch (readError) { if (!(readError instanceof SyntaxError)) throw readError; }
      if (!record || record.id !== id || record.action !== action) {
        const reply = { ok: false, error: "操作记录损坏或不匹配，未重复执行。请刷新并核对当前状态。" };
        // Close a broken claim too, so it cannot block every later command.
        finishClaim(id, action, reply);
        return { reply };
      }
      if (record.done === true) return { reply: receipt(id, record) };
      // A mutation may have committed just before the host was killed. Retrying
      // a delete or an install automatically could undo a later user change.
      if (!retryableActions.has(action)) {
        const reply = { ok: false, error: "后台重启，无法确认上次操作结果。请刷新核对，未生效时再重试。" };
        finishClaim(id, action, reply);
        return { reply };
      }
    }
  } catch (error) {
    // Never start a mutation without a durable claim.
    log("claim failed: " + error.message);
    return { reply: { ok: false, error: "无法保存或读取操作记录，本次操作未执行。" } };
  }
  pendingClaims.add(id);
  try {
    for (const { name } of claimFiles().slice(30)) {
      const key = name.slice(0, -5);
      if (key !== latestReply?.id && !pendingClaims.has(key)) fs.rmSync(path.join(CLAIM_DIR, name), { force: true });
    }
  } catch {}
  return { execute: true };
}

// Commit the reply before publishing. A crash during the write leaves the
// original pending marker intact. The single worker writes synchronously.
function finishClaim(id, action, outcome) {
  if (!id) return;
  try {
    const temp = path.join(CLAIM_DIR, ".finish.tmp");
    fs.writeFileSync(temp, JSON.stringify({ ...receipt(id, outcome), action, at: Date.now(), done: true }), "utf8");
    replaceFile(temp, path.join(CLAIM_DIR, id + ".json"));
  } catch (error) { log("saving reply failed: " + error.message); }
  finally { pendingClaims.delete(id); }
}

// The community market Codex++ itself uses. 863 themes at the time of writing;
// it is paginated and capped the way Codex++ caps it.
const COMMUNITY_API = "https://api.dreamskin.cc";

function isSafeVersionId(value) {
  return typeof value === "string" && /^[0-9A-Za-z][0-9A-Za-z._-]{0,127}$/.test(value);
}

function isSafeThemeId(value) {
  if (typeof value !== "string" || !value || value.length > 100) return false;
  if (value === "." || value === ".." || value.endsWith(".") || value.endsWith(" ")) return false;
  return !/[\\/:*?"<>|\x00-\x1f\x7f]/.test(value);
}
const MARKET_PAGE = 48;
const MARKET_LIMIT = 500;
const THUMBNAIL_BUDGET = 72;      // how many previews to fetch after a load
const THUMBNAIL_CONCURRENCY = 6;

async function fetchCatalog() {
  const items = [];
  let offset = 0;
  let total = Infinity;
  while (items.length < MARKET_LIMIT && offset < Math.min(total, MARKET_LIMIT)) {
    const page = await fetchJson(
      `${COMMUNITY_API}/v1/themes?limit=${MARKET_PAGE}&offset=${offset}&sort=recent`,
      LIMIT.catalog, networkSignal(),
    );
    total = Number(page.total) || 0;
    const batch = Array.isArray(page.items) ? page.items : [];
    if (!batch.length) break;
    for (const item of batch.slice(0, MARKET_PAGE)) {
      if (isSafeVersionId(item?.id) && (!item.themeId || isSafeThemeId(item.themeId))) items.push(item);
    }
    offset += batch.length;
  }
  return { total, items: items.slice(0, MARKET_LIMIT) };
}

function thumbnailName(themeId) {
  return `market-${themeId.replace(/[^a-z0-9_-]/gi, "_")}.jpg`;
}

/** Turn a catalog record into what the page needs, including a local preview. */
function toMarketEntry(item, localIds) {
  const thumb = thumbnailName(item.themeId || item.id);
  const hasThumb = fs.existsSync(path.join(PREVIEW_DIR, thumb));
  return {
    id: item.id,                     // version id — what /download wants
    themeId: item.themeId || "",
    name: item.name || item.themeId || item.id,
    version: item.version || "",
    author: item.authorDisplayName || "",
    downloads: Number(item.downloadCount) || 0,
    preview: hasThumb ? thumb : "",
    installed: localIds.has(item.themeId),
    appearance: "",
    taskMode: "",
  };
}

/**
 * Pull thumbnails for the themes the page will show first. The page cannot
 * fetch (connect-src 'none'), so the images have to be sitting in its folder
 * before it renders. Done in the background: state is republished as they
 * arrive so the grid fills in instead of waiting for the whole batch.
 */
/**
 * Download thumbnails for a list of market entries, filling `entry.preview` in
 * place. The page cannot fetch (connect-src 'none'), so every image it shows has
 * to be sitting in its own folder first.
 */
async function downloadThumbnails(queue) {
  log(`thumbnail diagnostics: start queue=${queue.length}`);
  let index = 0;
  let added = 0;
  let failed = 0;
  const runner = async () => {
    while (!deactivating && index < queue.length) {
      const entry = queue[index++];
      try {
        if (!isSafeVersionId(entry.id)) continue;
        const name = thumbnailName(entry.themeId || entry.id);
        fs.mkdirSync(PREVIEW_DIR, { recursive: true });
        await download(COMMUNITY_API + "/v1/themes/" + entry.id + "/preview/thumbnail",
          path.join(PREVIEW_DIR, name), { kind: "thumbnail", signal: networkSignal() });
        entry.preview = name;
        added += 1;
      } catch {
        failed += 1;
        // a missing thumbnail is not worth failing anything over
      }
    }
  };
  await Promise.all(Array.from({ length: THUMBNAIL_CONCURRENCY }, runner));
  if (queue.length > 0 && added === 0) {
    log(`thumbnail diagnostics: failed=${failed}`);
  }
  return stopped() ? 0 : added;
}

async function loadMarket() {
  try {
    const { total, items } = await fetchCatalog();
    if (!items.length) throw new Error("未获取到有效主题");
    const local = control("list", [], 60000);
    const localIds = new Set((local?.themes || []).map((t) => t.id));
    const entries = items.map((item) => toMarketEntry(item, localIds));

    // Serve the catalog immediately, previews still missing. Keep previously
    // downloaded thumbnails: a reload should not throw away what is on disk.
    const previous = new Map(loadMarketCache().map((e) => [String(e.id), e]));
    for (const entry of entries) {
      const before = previous.get(String(entry.id));
      if (before?.preview && fs.existsSync(path.join(PREVIEW_DIR, before.preview))) {
        entry.preview = before.preview;
      }
    }
    marketCache = entries;
    saveMarketCache();

    schedule(() => {
      downloadThumbnails(entries.filter((e) => !e.preview).slice(0, THUMBNAIL_BUDGET))
        .then((added) => {
          if (added > 0) {
            saveMarketCache();
            publish({ id: "", ok: true, message: "", state: buildState() });
            log(`market: ${added} thumbnails fetched`);
          }
        })
        .catch((error) => log(`thumbnails failed: ${error?.message ?? error}`));
    }, 0);

    return { ok: true, message: `市场共 ${total} 个主题，已载入 ${entries.length} 个` };
  } catch (error) {
    return { ok: false, error: `市场加载失败：${error?.message ?? error}` };
  }
}

/**
 * Refresh the market catalog in the background on a timer. The page can only
 * read what is on disk, so without this the catalog was whatever it was the
 * last time the user clicked 「加载市场」 -- new and updated themes were
 * invisible until that manual click. This fetches metadata only and reuses the
 * thumbnails already cached; new thumbnails are left for the page to request
 * as cards come into view. Failures are silent (logged) so an offline moment
 * never disturbs the user.
 */
async function autoRefreshMarket() {
  if (setupError) return;
  try {
    const { items } = await fetchCatalog();
    if (stopped() || !items.length) return;
    const previous = new Map(loadMarketCache().map((e) => [String(e.id), e]));
    let changed = 0;
    const entries = items.map((item) => {
      const before = previous.get(String(item.id));
      if (!before || String(before.version || "") !== String(item.version || "")) changed += 1;
      return toMarketEntry(item, new Set());
    });
    // Carry previews forward and mark installs from the live local library, so
    // a reload never drops cached thumbnails or forgets an installed theme.
    const local = control("list", [], 60000);
    const localIds = new Set((local?.themes || []).map((t) => t.id));
    for (const entry of entries) {
      const before = previous.get(String(entry.id));
      if (before?.preview && fs.existsSync(path.join(PREVIEW_DIR, before.preview))) {
        entry.preview = before.preview;
      }
      entry.installed = localIds.has(entry.themeId);
    }

    marketCache = entries;
    saveMarketCache();
    publish({ id: "", ok: true, message: "", state: buildState() });
    if (changed > 0) log(`market auto-refresh: ${changed} entry/entries changed`);
  } catch (error) {
    log(`market auto-refresh failed: ${error?.message ?? error}`);
  }
}

/**
 * Fetch thumbnails for specific market entries — what the page asks for when
 * 「显示更多」 or a search reveals themes that were never on screen before.
 */
let thumbnailJob = Promise.resolve();
function queueThumbnailRequest(request) {
  // Serialize viewport batches, but don't let a slow image server hold the
  // interactive command lock or overwrite the last switch acknowledgement.
  thumbnailJob = thumbnailJob.then(async () => {
    if (stopped()) return;
    const outcome = await fetchThumbnailsFor(request.ids);
    if (!stopped()) finishClaim(request.id, request.action, outcome);
  }).catch(error => log("thumbnail request failed: " + error.message));
}

async function fetchThumbnailsFor(ids) {
  const wanted = new Set(Array.isArray(ids) ? ids.map(String) : []);
  if (!wanted.size) return { ok: false, error: "没有指定条目" };

  // Mutate the shared catalog, never a private copy: a snapshot would erase
  // whatever the background fetch had recorded in the meantime.
  const entries = loadMarketCache();
  if (!entries.length) return { ok: false, error: "市场目录尚未载入" };

  const queue = entries.filter((e) => wanted.has(String(e.id)) && !e.preview);
  if (!queue.length) {
    const ready = entries.filter((e) => wanted.has(String(e.id)) && e.preview).length;
    return { ok: ready > 0, message: ready > 0 ? "预览已就绪" : "预览图下载失败" };
  }

  const added = await downloadThumbnails(queue);
  if (stopped()) return { ok: false, error: "操作已取消" };
  saveMarketCache();
  const ready = entries.filter((e) => wanted.has(String(e.id)) && e.preview).length;
  log(`market: ${added}/${queue.length} requested thumbnails fetched (ready=${ready})`);
  if (added > 0) {
    publish({ id: "", ok: true, message: "", state: buildState() });
  }
  return added > 0
    ? { ok: true, message: `已加载 ${added} 张预览` }
    : { ok: false, error: "预览图下载失败" };
}

async function installMarket(versionId) {
  if (!isSafeVersionId(versionId)) return { ok: false, error: "主题版本 id 无效" };
  const ticket = fs.mkdtempSync(path.join(os.tmpdir(), "dreamskin-"));
  try {
    // 1. Metadata, so the package can be verified against what was reviewed.
    const url = COMMUNITY_API + "/v1/themes/" + versionId;
    const meta = await fetchJson(url, LIMIT.metadata, networkSignal());
    if (meta.applyCompatible === false) {
      return { ok: false, error: "该主题是旧格式，只能在线预览" };
    }

    // 2. Package.
    const zipPath = path.join(ticket, "theme.zip");
    await download(url + "/download", zipPath, {
      kind: "zip", signal: networkSignal(120000),
      expectedSize: meta.packageBytes, sha256: meta.packageSha256,
    });

    // 4. Install and apply.
    const themeId = meta.themeId || versionId;
    if (!isSafeThemeId(themeId)) return { ok: false, error: "主题 id 无效" };
    const existing = control("list", [], 60000);
    if ((existing?.themes || []).some((t) => t.id === themeId)) {
      return { ok: false, error: `主题已存在：${themeId}（如需更新请先删除）` };
    }
    const installed = control("install", ["-ThemeId", themeId, "-SourceZip", zipPath], 180000);
    if (installed.ok === false) return { ok: false, error: installed.error || "安装失败" };

    const applied = control("switch", ["-ThemeId", themeId], 120000, true);
    control("refresh-previews", [], 120000);
    return applied.ok === false
      ? { ok: false, error: applied.error }
      : { ok: true, message: `已安装并应用 ${meta.name || themeId}`, status: applied.status };
  } catch (error) {
    return { ok: false, error: `${error?.message ?? error}` };
  } finally {
    try { fs.rmSync(ticket, { recursive: true, force: true }); } catch {}
  }
}

async function handle(request) {
  const action = request.action;
  const themeId = request.themeId;
  if (["switch", "update", "delete"].includes(action) && !isSafeThemeId(themeId)) {
    return { ok: false, error: "主题 id 无效" };
  }
  switch (action) {
    case "sync":
      return { ok: true, message: "" };
    case "switch": {
      if (!themeId) return { ok: false, error: "themeId is required" };
      const r = control("switch", ["-ThemeId", themeId], 120000, true);
      return r.ok === false ? { ok: false, error: r.error || "switch failed" }
        : { ok: true, message: `已切换到 ${themeId}`, status: r.status };
    }
    case "delete": {
      if (!themeId) return { ok: false, error: "themeId is required" };
      const r = control("delete", ["-ThemeId", themeId], 60000, true);
      return r.ok === false
        ? { ok: false, error: r.error || "delete failed" }
        : { ok: true, message: `已删除 ${themeId}`, status: r.status };
    }
    case "update": {
      if (!themeId) return { ok: false, error: "themeId is required" };
      const patch = request.patch && typeof request.patch === "object" ? request.patch : {};
      const args = ["-ThemeId", themeId];
      // Only the fields the user actually touched are forwarded, so an edit of
      // the name cannot quietly reset the art settings.
      if (typeof patch.name === "string" && patch.name.trim()) args.push("-Name", patch.name.trim());
      if (typeof patch.appearance === "string") args.push("-Appearance", patch.appearance);
      if (typeof patch.taskMode === "string") args.push("-TaskMode", patch.taskMode);
      if (typeof patch.safeArea === "string") args.push("-SafeArea", patch.safeArea);
      if (patch.focusX !== undefined && patch.focusX !== null) args.push("-FocusX", String(patch.focusX));
      if (patch.focusY !== undefined && patch.focusY !== null) args.push("-FocusY", String(patch.focusY));
      if (args.length <= 2) return { ok: false, error: "没有要修改的内容" };

      const r = control("update", args, 60000, true);
      return r.ok === false
        ? { ok: false, error: r.error || "update failed" }
        : { ok: true, message: `已更新 ${r.theme?.name || themeId}`, status: r.status };
    }
    case "pause": {
      const r = control("pause", [], 120000, true);
      return r.ok === false ? { ok: false, error: r.error }
        : { ok: true, message: "已恢复 Codex 官方外观", status: r.status };
    }
    case "resume": {
      // Resume either re-attaches the injector on an existing CDP Codex
      // (seconds) or relaunches Codex with CDP first (up to ~2 minutes).
      const r = control("resume", [], 300000, true);
      return r.ok === false ? { ok: false, error: r.error }
        : { ok: true, message: r.message || "皮肤已重新应用", status: r.status };
    }
    case "refresh": {
      const r = control("refresh-previews", [], 120000);
      return r.ok === false ? { ok: false, error: r.error }
        : { ok: true, message: `已刷新 ${r.generated ?? 0} 张预览` };
    }
    case "market-load":
      return await loadMarket();
    case "market-install":
      return await installMarket(themeId);   // themeId here is the version id
    default:
      return { ok: false, error: `unknown action: ${action}` };
  }
}

async function commandLoop() {
  // Lifecycle polling must continue even while a market request awaits I/O.
  const options = readOptions();
  if (!options || busy) return;
  busy = true;
  try {
    const request = options.request;
    const id = request && typeof request === "object" ? String(request.id || "") : "";
    if (Date.now() >= nextSetupCheck) setup();

    // Refresh on a timer even while a request is parked in the options file.
    // magpie never clears that last request, so gating this on `!id` froze the
    // page at the previous command's snapshot: supervise starts the injector
    // a second later, but the page went on showing "injector not running"
    // forever, and a theme installed from the market never showed up as
    // installed until the user clicked something else.
    if (!setupError && Date.now() - lastPublishAt >= STATE_REFRESH_MS) {
      lastPublishAt = Date.now();
      publish({ id: "", ok: true, message: "", state: buildState() });
    }

    if (!/^[a-z0-9_-]{1,128}$/i.test(id)) return;
    if (id === lastRequestId) return;
    const claim = claimRequest(id, request.action);
    if (!claim) return;
    lastRequestId = id;
    if (claim.reply) {
      // The current setup or an earlier poll may already have supplied it.
      if (request.action === "market-thumbs" || latestReply?.id === id) return;
      publish({ ...receipt(id, claim.reply), state: buildState() });
      lastPublishAt = Date.now();
      return;
    }

    log(`request ${id}: ${request.action || "(none)"} ${request.themeId || ""}`);
    let outcome;
    try {
      if (setupError && request.action === "refresh") setup();
      if (!setupError && request.action === "market-thumbs") {
        queueThumbnailRequest(request);
        return;
      }
      outcome = setupError ? { ok: false, error: setupError } : await handle(request);
    } catch (error) {
      outcome = { ok: false, error: String(error?.message || error) };
    }
    if (stopped()) return;
    finishClaim(id, request.action, outcome);
    lastPublishAt = Date.now();
    publish({ ...receipt(id, outcome), state: buildState(outcome.status) });
  } catch (error) {
    log(`command loop error: ${error?.message ?? error}`);
  } finally {
    busy = false;
  }
}

// --- single instance --------------------------------------------------------

/**
 * Take the worker slot with an atomic exclusive create.
 *
 * The earlier version read the pid file and then wrote it, which is a race:
 * when several hosts start at the same instant they all read "nobody home"
 * before any of them writes the pid, and each starts its own worker. That is
 * how 27 stray workers piled up. `wx` makes the claim atomic, so exactly one
 * process wins and the rest exit.
 */
function claimWorkerSlot() {
  if (stopped()) return false;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      fs.mkdirSync(STATE_ROOT, { recursive: true });
      const fd = fs.openSync(PID_FILE, "wx");
      try {
        // The root goes in the lock so a worker from a previous install can be
        // recognised: it would keep publishing state.js into the folder it was
        // started from, and the page in the new folder would stay empty forever.
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now(), root: ROOT, pageService: 1 }));
      } finally {
        fs.closeSync(fd);
      }
      return true;
    } catch (error) {
      if (error?.code !== "EEXIST") return false;

      // Serialize stale-owner cleanup. A losing host must never remove a
      // lock another worker just claimed or terminate a process by PID.
      const gate = PID_FILE + ".reap";
      try { fs.mkdirSync(gate); } catch {
        try { if (Date.now() - fs.statSync(gate).mtimeMs > 60000) fs.rmdirSync(gate); } catch {}
        return false;
      }
      try {
        const holder = resolveLockState({ lockFile: PID_FILE, expectedRoot: ROOT });
        if (holder.state === "none") continue;
        if (holder.state !== "dead" || readLock(PID_FILE)?.pid !== holder.pid) return false;
        fs.rmSync(PID_FILE, { force: true });
        if (holder.pid) fs.rmSync(path.join(WORKER_DIR, holder.pid + ".json"), { force: true });
      } finally { fs.rmdirSync(gate); }
    }
  }
  return false;
}

function releaseWorkerSlot() {
  try {
    const info = JSON.parse(fs.readFileSync(PID_FILE, "utf8"));
    if (info?.pid !== process.pid) return;
    fs.rmSync(PID_FILE, { force: true });
  } catch {}
  // Drop the liveness marker too, so a clean exit does not read as "two workers
  // are running" for the next minute while the file ages out.
  try { fs.rmSync(path.join(WORKER_DIR, `${process.pid}.json`), { force: true }); } catch {}
}

/**
 * The plugin disappeared from Magpie for longer than a normal update. Restore
 * the stock appearance, stop the helpers, and release the lock so Magpie can
 * uninstall without leaving a detached worker and guardian running forever.
 */
function stopTasks() {
  if (deactivating) return;
  deactivating = true;
  shutdown.abort();
  for (const timer of timers) { clearTimeout(timer); clearInterval(timer); }
  timers.clear();
  try { supervisor?.kill(); } catch {}
  // Let in-flight promises unwind their temporary files before natural exit.
}

function deactivateAfterUninstall() {
  if (deactivating) return;
  stopTasks();
  log("registration absent for two minutes; restoring the stock appearance");
  const result = control("deactivate", addedAt ? ["-AddedAt", addedAt] : [], 60000);
  if (!result?.ok) {
    log("cleanup failed: " + result?.error);
    process.exitCode = 1;
  } else log("plugin cleanup confirmed");
}

/**
 * Keep the lock file's mtime fresh. index.mjs reads that as proof of life and
 * skips its PowerShell lookup — which otherwise ran on every plugin-host reload,
 * i.e. on every click in the page, for one to two seconds.
 *
 * The same heartbeat drops a marker per worker process, so the health check can
 * count live workers by listing a directory instead of running a CIM query.
 */
function touchWorkerSlot() {
  let raw = null;
  try {
    raw = fs.readFileSync(PID_FILE, "utf8");
  } catch {
    raw = null;
  }

  if (raw === null) {
    // The lock file is gone. Take it back, unless somebody else was faster.
    if (!claimWorkerSlot()) stopForLostSlot("the lock file disappeared");
    return;
  }

  let info = null;
  try { info = JSON.parse(raw); } catch { info = null; }
  if (!info || !Number.isInteger(info.pid)) {
    // The owner may still be writing it. Never unlink an unverified lock.
    return;
  }
  if (info.pid !== process.pid) {
    // Another worker owns the plugin now. Two workers publishing the same
    // state.js and racing for the same command is what made a switch look
    // like it did nothing, so the loser steps down.
    stopForLostSlot(`pid ${info.pid} owns the lock`);
    return;
  }

  try {
    const now = new Date();
    fs.utimesSync(PID_FILE, now, now);
  } catch {}

  try {
    fs.mkdirSync(WORKER_DIR, { recursive: true });
    const marker = path.join(WORKER_DIR, `${process.pid}.json`);
    if (!fs.existsSync(marker)) {
      fs.writeFileSync(marker, JSON.stringify({ pid: process.pid, root: ROOT }), "utf8");
    }
    const now = new Date();
    fs.utimesSync(marker, now, now);
  } catch {}
}

/** Give up the worker slot: another worker owns the plugin. */
function stopForLostSlot(reason) {
  log(`lost the worker lock (${reason}); stopping pid ${process.pid}`);
  try { fs.rmSync(path.join(WORKER_DIR, `${process.pid}.json`), { force: true }); } catch {}
  process.exit(0);
}

/** Remove markers of workers that stopped beating; return how many are left. */
function pruneWorkerMarkers() {
  let live = 0;
  try {
    for (const name of fs.readdirSync(WORKER_DIR)) {
      if (!name.endsWith(".json")) continue;
      // Never prune our own marker. A long PowerShell call blocks the event
      // loop, so the heartbeat cannot beat while it runs, and the next sweep
      // would otherwise find this marker quiet and report no worker at all.
      if (name === `${process.pid}.json`) {
        live += 1;
        continue;
      }
      const file = path.join(WORKER_DIR, name);
      let age = Infinity;
      try { age = Date.now() - fs.statSync(file).mtimeMs; } catch {}
      if (age > WORKER_FRESH_MS) {
        try { fs.rmSync(file, { force: true }); } catch {}
      } else {
        live += 1;
      }
    }
  } catch {}
  return live;
}

// --- main -------------------------------------------------------------------

const initialInstall = installation(PLUGINS_JSON, ROOT);
if (stopped() || initialInstall.state !== "active" || !claimWorkerSlot()) {
  // The worker only serves the registered installation and a single state root.
  process.exit(0);
}
addedAt = initialInstall.entry.addedAt;
process.on("exit", releaseWorkerSlot);

log(`worker started (pid ${process.pid})`);

pruneInjectorArchives();
syncEngine();   // deploys guard-worker.ps1 into ENGINE before we launch it
startHelper("guard-worker", ["-WorkerRoot", ROOT]);
setup();

// These timers are the worker's reason to exist, so they are deliberately NOT
// unref'd: an unref'd timer would let the process exit right after startup.
schedule(supervise, SUPERVISE_MS, true);
schedule(commandLoop, COMMAND_POLL_MS, true);
schedule(pruneIfDue, 30 * 60 * 1000, true);
schedule(touchWorkerSlot, HEARTBEAT_MS, true);
schedule(healthTick, HEALTH_INTERVAL_MS, true);
schedule(autoRefreshMarket, 60_000);
schedule(autoRefreshMarket, MARKET_AUTO_REFRESH_MS, true);

// Say hello with a baseline, so the first real problem has something to differ
// against — and so the log shows the check is actually running.
touchWorkerSlot();
healthTick();

log(setupError ? "waiting for setup retry" : "worker ready");
