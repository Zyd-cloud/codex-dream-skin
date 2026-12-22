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

/**
 * True when the process is one of our workers.
 *
 * A probe that fails answers "alive": the caller is about to decide whether
 * to take the lock away from somebody, and a failed probe is no reason to
 * take it.
 */
export function isWorkerProcess(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    const out = spawnSync("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command",
      `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue; if ($p -and $p.CommandLine -like '*worker.mjs*') { 'yes' } else { 'no' }`,
    ], { encoding: "utf8", timeout: 15000, windowsHide: true });
    if (out.error) return true;   // timed out or could not start
    return (out.stdout || "").trim() === "yes";
  } catch {
    return true;
  }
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

/** Remove the lock file. */
export function clearLockFile(file) {
  try {
    fs.rmSync(file, { force: true });
  } catch {}
}

/**
 * Work out who owns the lock.
 *
 * Returns one of:
 *   none    -- no lock file
 *   foreign -- the lock belongs to another copy of the plugin
 *   dead    -- the holder is gone
 *   alive   -- the holder is running
 */
export function resolveLockState({
  lockFile,
  expectedRoot = null,
  staleAfterMs = 60_000,
  now = Date.now(),
  verify = isWorkerProcess,
}) {
  const lock = readLock(lockFile);
  if (!lock) return { state: "none" };

  if (expectedRoot && lock.root) {
    const mine = path.resolve(expectedRoot).toLowerCase();
    const theirs = path.resolve(lock.root).toLowerCase();
    if (mine !== theirs) {
      return { state: "foreign", pid: lock.pid, root: lock.root };
    }
  }

  if (!processExists(lock.pid)) return { state: "dead", pid: lock.pid };

  const age = lockAgeMs(lockFile, now);
  if (age <= staleAfterMs) return { state: "alive", pid: lock.pid, age };

  // The lock file went quiet. Ask the process itself before believing that.
  if (verify(lock.pid)) {
    touchLockFile(lockFile);
    return { state: "alive", pid: lock.pid, age, refreshed: true };
  }
  return { state: "dead", pid: lock.pid, age };
}

