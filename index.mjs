// Codex Dream Skin — magpie plugin entry.
//
// Serve the management page through Magpie's loopback service and supervise
// one worker. On Windows an old host's entire job can be closed after this
// host has already started, even for a detached child.

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { desktopModulePath } from "./psenv.mjs";
import { installation, prepareInstall, registrationFile } from "./installation.mjs";
import { resolveLockState } from "./proclive.mjs";
import { startPageService, DEFAULT_PORT } from "./page-service.mjs";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const WORKER = path.join(ROOT, "worker.mjs");
// LOCALAPPDATA first, to agree with worker.mjs: deriving this from homedir()
// disagreed under a redirected environment, and the two then looked at
// different lock files.
const STATE_ROOT =
  process.env.CODEX_DREAM_SKIN_ROOT
  || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "CodexDreamSkin");
const PID_FILE = path.join(STATE_ROOT, "worker.pid");
const LOG_FILE = path.join(STATE_ROOT, "plugin-autostart.log");
// How long the lock file may go without a beat before it is worth asking the
// process whether it is really gone.
const LOCK_STALE_MS = 60_000;
// Remember the last holder we complained about, so the log gets one line
// instead of one per click.
let lastForeignWorker = 0;
const PLUGINS_JSON = registrationFile(ROOT);
let monitor, service;
let lastStart = 0;

function log(message) {
  try {
    fs.mkdirSync(STATE_ROOT, { recursive: true });
    fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} ${message}\n`);
  } catch {}
}

/** True when a live worker already owns the plugin. */
function workerIsRunning() {
  const status = resolveLockState({
    lockFile: PID_FILE,
    expectedRoot: ROOT,
    staleAfterMs: LOCK_STALE_MS,
  });
  switch (status.state) {
    case "unknown":
    case "alive":
      return true;
    case "foreign":
      // A worker from another copy of the plugin -- an older install, or a
      // checkout the user ran by hand -- publishes its state into its own
      // folder, so the page in this folder would never see an answer.
      // Log it once per holder, not once per click.
      if (lastForeignWorker !== status.pid) {
        lastForeignWorker = status.pid;
        log(`worker ${status.pid} serves ${status.root}, not this copy`);
      }
      return false;
    default:
      return false;
  }
}

function startWorker() {
  if (Date.now() - lastStart < 4000) return;
  lastStart = Date.now();
  if (!fs.existsSync(WORKER)) {
    log("worker.mjs is missing; nothing to start");
    return;
  }
  try {
    const child = spawn(process.execPath, [WORKER, "--state-root", STATE_ROOT], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      // The worker starts Windows PowerShell. Hand it a Windows PowerShell
      // module path, so a PowerShell 7 module folder that this host happened
      // to inherit cannot break the engine. The change is scoped to the
      // child: the host process keeps the environment it came with.
      env: {
        ...process.env,
        PSModulePath: desktopModulePath(process.env),
        CODEX_DREAM_SKIN_WORKER: "1",
      },
    });
    child.once("error", error => log("worker launch failed: " + error.message));
    child.unref();
    log(`spawned worker (${process.execPath})`);
  } catch (error) {
    log(`failed to spawn worker: ${error?.message ?? error}`);
  }
}

/**
 * magpie spins up a throwaway host under %TEMP%\magpie-preview-* to look at a
 * plugin before loading it for real. Those run with a redirected environment, so
 * anything they derive from the user profile is wrong — `worker.mjs` decided its
 * state root that way and reported "missing helper" while the file was right
 * there. A preview is also not a place to start a long-lived worker: 27 of them
 * once left 27 stray workers behind. The real host starts the worker.
 */
function isPreviewHost() {
  return /magpie-preview-/i.test(process.execPath || "")
    || /magpie-preview-/i.test(process.env.MAGPIE_PLUGIN_HOST || "")
    || /magpie-preview-/i.test(process.cwd() || "");
}

function checkWorker() {
  // A fresh lock can belong to the previous host while it drains an active
  // request. Periodic checks also cover a crash during bootstrap, before the
  // worker could start its own guardian. Never resuscitate an uninstalled copy.
  const registration = installation(PLUGINS_JSON, ROOT);
  if (registration.state === "disabled" || registration.state === "replaced" || registration.state === "missing") {
    clearInterval(monitor);
    monitor = undefined;
    service?.close();
    service = undefined;
    return;
  }
  if (registration.state !== "active" || fs.existsSync(path.join(STATE_ROOT, "uninstalled.json"))) return;
  if (!workerIsRunning()) startWorker();
}

export default async function CodexDreamSkinPlugin(_input, options = {}) {
  if (isPreviewHost()) {
    log("preview host: not starting a worker");
    return {};
  }
  if (!prepareInstall(installation(PLUGINS_JSON, ROOT), STATE_ROOT)) {
    log(`no confirmed active registration at ${ROOT}; startup deferred`);
    return {};
  }
  if (!monitor) {
    checkWorker();
    monitor = setInterval(checkWorker, 4000);
    monitor.unref();
  }
  if (!service) {
    try {
      service = startPageService({ root: ROOT, stateRoot: STATE_ROOT, registration: PLUGINS_JSON,
        port: Number(options?.port ?? DEFAULT_PORT), log });
    } catch (error) { log("page service start failed: " + error.message); }
  }
  return {};
}
