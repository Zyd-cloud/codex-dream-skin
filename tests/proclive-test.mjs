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

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { matchesWorkerCommand, resolveLockState } from "../proclive.mjs";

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

// The host rewrites a Bun child to include its own preload. Exercise both
// probes with identical Windows command lines, including quoted paths.
function checkWorkerCommands() {
  const cache = path.join(WORK, "体验 01", ".cache", "magpie");
  const root = path.join(WORK, "插件 01", "codex-dream-skin");
  const state = path.join(WORK, "状态 01", "CodexDreamSkin");
  const exe = path.join(cache, "bun", "1.5.0", "magpie-bun.exe");
  const shim = path.join(cache, "plugin-host", "opens-2ca96ba4e597.js");
  const entry = path.join(root, "worker.mjs");
  const args = [entry, "--state-root", state];
  const preload = ["--preload", shim];
  const cases = [];
  function add(label, expected, argv, runtime = exe, command = runtime) {
    const line = [command, ...argv].map(arg => /\s/.test(arg) ? '"' + arg + '"' : arg).join(" ");
    cases.push({ label, expected, proc: { Name: path.basename(runtime), ExecutablePath: runtime, CommandLine: line } });
  }
  add("ordinary Magpie worker", true, args);
  add("ordinary Node worker", true, args, path.join(WORK, "node.exe"));
  add("Magpie worker with host preload", true, [...preload, ...args]);
  add("Node with preload", false, [...preload, ...args], path.join(cache, "bun", "1.5.0", "node.exe"));
  add("standalone Bun with preload", false, [...preload, ...args], path.join(cache, "bun", "1.5.0", "bun.exe"));
  add("mismatched executable", false, [...preload, ...args], exe, path.join(WORK, "magpie-bun.exe"));
  add("wrong cache", false, ["--preload", path.join(WORK, "plugin-host", path.basename(shim)), ...args]);
  add("wrong shim name", false, ["--preload", shim.replace("opens-", "other-"), ...args]);
  add("invalid shim hash", false, ["--preload", shim.replace("2ca96ba4e597", "not-a-hash"), ...args]);
  add("relative preload", false, ["--preload", path.relative(cache, shim), ...args]);
  add("wrong flag", false, ["-r", shim, ...args]);
  add("second preload", false, [...preload, ...preload, ...args]);
  add("different entry script", false, [...preload, path.join(root, "index.mjs"), ...args]);
  add("missing state", false, [...preload, entry]);
  add("different state", false, [...preload, entry, "--state-root", state + "-other"]);
  add("trailing arguments", false, [...preload, ...args, "--extra"]);
  const ps = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", [
    '$ErrorActionPreference = "Stop"',
    '. (Join-Path $env:TEST_SCRIPTS "common-windows.ps1")',
    '[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)',
    '$fixture = [Console]::In.ReadToEnd() | ConvertFrom-Json',
    'foreach ($c in $fixture.cases) { Test-DreamSkinHelper $c.proc $fixture.state worker $fixture.root }',
  ].join("\n")], {
    env: { ...process.env, TEST_SCRIPTS: fileURLToPath(new URL("../engine/scripts/", import.meta.url)) },
    input: JSON.stringify({ root, state, cases }), encoding: "utf8", windowsHide: true, timeout: 10000,
  });
  check("PowerShell worker command probe ran", ps.status === 0, String(ps.error || ps.stderr));
  const results = (ps.stdout || "").trim().split(/\r?\n/);
  for (const [i, { label, expected, proc }] of cases.entries()) {
    const js = matchesWorkerCommand(proc, root, state);
    check(label, js === expected && results[i] === (expected ? "True" : "False"),
      "expected=" + expected + " JS=" + js + " PS=" + results[i]);
  }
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
  checkWorkerCommands();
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


