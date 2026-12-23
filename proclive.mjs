// Liveness probes for the worker lock.
//
// The lock file holds the pid of the worker that owns the plugin. Deciding
// whether that worker is still alive needs care:
//
//   - The pid alone is not enough. Windows recycles process ids, so a live
//     pid can belong to an unrelated program by the time the lock is read.
//   - The file's timestamp alone is not enough either. The heartbeat is a
//     timer, and a long PowerShell call blocks the event loop for as long as
//     it runs -- a market install can hold the loop for three minutes -- so a
//     busy worker cannot beat while it works. A quiet lock file is a hint,
//     not a verdict.
//
// So: the process decides, and the timestamp only decides when the cheap
// check is worth doing at all.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/** Read the lock file. Returns null when it is missing or unreadable. */
export function readLock(file) {
  try {
    const info = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!info || !Number.isInteger(info.pid) || info.pid <= 0) return null;
    return info;
  } catch {
    return null;
  }
}

/**
 * True when a process with this id exists.
 *
 * A signal-0 probe answers in microseconds. EPERM means the process is there
 * but we are not allowed to signal it, which still counts as alive.
 */
export function processExists(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM" || error?.code === "EACCES";
  }
}

// Match the actual entry script, not another program mentioning worker.mjs
// somewhere in its arguments. Never use probe errors as evidence of death.
export function workerIdentity(pid, root, stateRoot) {
  if (!Number.isInteger(pid) || pid <= 0 || !root) return "unknown";
  try {
    const out = spawnSync("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command",
      '[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)\n' +
      'Get-CimInstance Win32_Process -Filter "ProcessId=' + pid + '" -ErrorAction Stop | Select-Object Name,CommandLine | ConvertTo-Json -Compress',
    ], { encoding: "utf8", timeout: 6000, windowsHide: true });
    if (out.error || out.status !== 0) return "unknown";
    const p = JSON.parse(out.stdout);
    if (!p?.CommandLine) return "unknown";
    if (!/^(?:node|bun|magpie-bun)\.exe$/i.test(p.Name)) return "mismatch";
    const tokens = Array.from(p.CommandLine.matchAll(/"([^"]*)"|(\S+)/g), m => m[1] ?? m[2]);
    const eq = (a, b) => a && path.isAbsolute(a) && path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
    if (!eq(tokens[1], path.join(root, 'worker.mjs'))) return "mismatch";
    if (tokens.length === 2) return "match"; // legacy worker, no root parameter
    return tokens.length === 4 && tokens[2] === '--state-root' && eq(tokens[3], stateRoot) ? "match" : "mismatch";
  } catch { return "unknown"; }
}

/** How long ago the lock file was last written, in ms. */
export function lockAgeMs(file, now = Date.now()) {
  try {
    return now - fs.statSync(file).mtimeMs;
  } catch {
    return Infinity;
  }
}

/** Refresh the lock file's timestamp so the next liveness check stays cheap. */
export function touchLockFile(file) {
  try {
    const now = new Date();
    fs.utimesSync(file, now, now);
    return true;
  } catch {
    return false;
  }
}

// A new lock may still be in the middle of its exclusive create. Only the
// claimant reaps a dead lock, after checking the same owner is still there.
export function resolveLockState({ lockFile, expectedRoot, staleAfterMs = 60_000,
  now = Date.now(), verify = workerIdentity }) {
  const lock = readLock(lockFile);
  const age = lockAgeMs(lockFile, now);
  if (!lock) return { state: !fs.existsSync(lockFile) ? "none" : age > staleAfterMs ? "dead" : "unknown" };
  const { pid, root } = lock;
  if (!processExists(pid)) return { state: "dead", pid };
  if (typeof root !== "string" || !path.isAbsolute(root)) return { state: "unknown", pid };
  const foreign = expectedRoot && path.resolve(expectedRoot).toLowerCase() !== path.resolve(root).toLowerCase();
  // Checking an unrelated PID on every host reload costs a PowerShell startup
  // on every click. A recent lock is protected, never used to signal a PID.
  if (!foreign && age <= staleAfterMs) return { state: "alive", pid, age };
  const identity = verify(pid, root, path.dirname(lockFile));
  if (identity !== "match") {
    return { state: identity === "mismatch" && age > staleAfterMs ? "dead" : "unknown", pid };
  }
  if (foreign) return { state: "foreign", pid, root };
  const refreshed = readLock(lockFile)?.pid === pid && touchLockFile(lockFile);
  return { state: "alive", pid, age, refreshed };
}
