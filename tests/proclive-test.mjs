// The lock file holds the pid of the worker that owns the plugin. Two things
// can make it look like the worker is gone when it is not:
//
//   1. The heartbeat is a timer, and a long PowerShell call blocks the event
//      loop, so the lock file goes quiet while the worker is busy installing
//      a theme.
//   2. Windows recycles process ids, so a live pid can belong to something
//      else entirely.
//
// The first must not cost us the worker; the second must not keep us from
// starting one.

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveLockState } from "../proclive.mjs";

const WORK = fs.mkdtempSync(path.join(os.tmpdir(), "dreamskin-lock-"));
const LOCK = path.join(WORK, "worker.pid");

let failures = 0;
function check(name, condition, detail = "") {
  if (condition) {
    console.log(`  ok   ${name}`);
  } else {
    failures += 1;
    console.log(`  FAIL ${name}${detail ? ` -- ${detail}` : ""}`);
  }
}

function writeLock(pid, root) {
  fs.writeFileSync(LOCK, JSON.stringify({ pid, at: Date.now(), root }), "utf8");
}

function ageLock(ms) {
  const when = new Date(Date.now() - ms);
  fs.utimesSync(LOCK, when, when);
}

console.log("worker lock test");

// A live process whose command line mentions worker.mjs, so the probe sees it
// as one of ours.
const fakeWorker = path.join(WORK, "worker.mjs");
fs.writeFileSync(fakeWorker, "setTimeout(() => {}, 600000);\n", "utf8");
const child = spawn(process.execPath, [fakeWorker], { stdio: "ignore", windowsHide: true });

// A live process that is not a worker at all.
const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 600000)", fakeWorker],
  { stdio: "ignore", windowsHide: true });

try {
  writeLock(child.pid, WORK);
  check("a fresh lock held by a live worker reads as alive",
    resolveLockState({ lockFile: LOCK, expectedRoot: WORK }).state === "alive");

  // The case that used to kill the worker: the lock file is quiet, but the
  // worker is busy and still there.
  ageLock(10 * 60_000);
  const busy = resolveLockState({ lockFile: LOCK, expectedRoot: WORK });
  check("a quiet lock held by a live worker still reads as alive",
    busy.state === "alive", `state=${busy.state}`);
  check("the lock file was refreshed so the next check is cheap",
    busy.refreshed === true);

  // A quiet lock whose pid belongs to something else: the id was recycled.
  writeLock(other.pid, WORK);
  ageLock(10 * 60_000);
  check("a quiet lock held by an unrelated process reads as dead",
    resolveLockState({ lockFile: LOCK, expectedRoot: WORK }).state === "dead");

  writeLock(child.pid, WORK);
  check("a verified worker in another install reads as foreign",
    resolveLockState({ lockFile: LOCK, expectedRoot: path.join(WORK, "elsewhere") }).state === "foreign");
  writeLock(child.pid, path.join(WORK, "elsewhere"));
  check("a fresh lock claiming the wrong root does not authorize a takeover",
    resolveLockState({ lockFile: LOCK, expectedRoot: WORK }).state === "unknown");
  ageLock(600_000);
  check("an identity probe failure cannot authorize a takeover",
    resolveLockState({ lockFile: LOCK, expectedRoot: WORK, verify: () => "unknown" }).state === "unknown");
  fs.writeFileSync(LOCK, "{");
  check("an incomplete fresh lock is protected", resolveLockState({ lockFile: LOCK }).state === "unknown");

  // A lock whose worker is gone.
  writeLock(999999, WORK);
  check("a lock whose worker is gone reads as dead",
    resolveLockState({ lockFile: LOCK, expectedRoot: WORK }).state === "dead");

  // No lock at all.
  fs.rmSync(LOCK, { force: true });
  check("no lock file reads as none",
    resolveLockState({ lockFile: LOCK, expectedRoot: WORK }).state === "none");
} finally {
  child.kill();
  other.kill();
  fs.rmSync(WORK, { recursive: true, force: true });
}

console.log(failures === 0 ? "  all checks passed" : `  ${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);


