import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Verify that "Apply again" (resume) chooses the right path based on whether
// Codex is running with CDP, and that cooldown markers never lock out recovery
// after an interrupted run. Nothing here touches a real Codex or port.
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const scripts = path.join(root, "engine", "scripts");
const controlFile = path.join(scripts, "control-dream-skin.ps1");
const ensureFile = path.join(scripts, "ensure-injector.ps1");
const controlSource = fs.readFileSync(controlFile, "utf8");
const ensureSource = fs.readFileSync(ensureFile, "utf8");

const resumeStart = controlSource.indexOf("    'resume' {");
const resumeEnd = controlSource.indexOf("    'delete' {");
assert.ok(resumeStart > 0 && resumeEnd > resumeStart, "resume branch located");
const resumeBranch = controlSource.slice(resumeStart, resumeEnd);

// ensure-injector top declarations (functions + cooldown helpers, before any work)
const ensureBodyStart = ensureSource.indexOf("# --- the actual work");
assert.ok(ensureBodyStart > 0, "ensure-injector body boundary found");
const cooldownStart = ensureSource.indexOf("function Test-RelaunchCooling");
const cooldownEnd = ensureSource.indexOf("# --- the actual work");
const cooldownHelpers = ensureSource.slice(cooldownStart, cooldownEnd);

const work = fs.mkdtempSync(path.join(os.tmpdir(), "dreamskin-resume-test-"));
const state = path.join(work, "state");
fs.mkdirSync(state, { recursive: true });

const harness = [
  "$ErrorActionPreference = 'Stop'",
  `. '${scripts.replace(/'/g, "''")}\\common-windows.ps1'`,
  `. '${scripts.replace(/'/g, "''")}\\theme-windows.ps1'`,
  `$StateRoot = '${state.replace(/'/g, "''")}'`,
  `$Active = '${state.replace(/'/g, "''")}\\active'`,
  "$Port = 9335",
  "$ForceRelaunch = $false",
  "$Action = 'resume'",
  "$operationLock = $null",
  "$script:before = @{ paused = $false; codexCdp = $true; cdpUp = $true; injectorFresh = $true; active = 'theme-a' }",
  "$script:after = @{ paused = $false; codexCdp = $true; cdpUp = $true; injectorFresh = $true; active = 'theme-a' }",
  "$script:ensureResult = @{ ok = $true }",
  "$script:ensureCalls = @()",
  "function Write-Result { param([hashtable]$Payload) $Payload['action'] = $Action; $Payload['ok'] = [bool]($Payload['ok']); $global:lastResult = ($Payload | ConvertTo-Json -Compress) }",
  "function Fail { param([string]$Message) throw $Message }",
  "$script:statusCalls = 0",
  "function Get-StatusPayload { $script:statusCalls += 1; if ($script:statusCalls -le 1) { return $script:before }; return $script:after }",
  "function Set-DreamSkinPaused { param([bool]$Paused, [string]$StateRoot) return $Paused }",
  "function Exit-DreamSkinOperationLock { param($Mutex) }",
  "function Invoke-InjectorEnsure { param([switch]$RelaunchCdp, [int]$TimeoutMs) $script:ensureCalls += [bool]$RelaunchCdp; return $script:ensureResult }",
  "function Run-Resume { $global:lastResult = $null; $script:statusCalls = 0; try { switch ('resume') { " + resumeBranch + " } } catch { Write-Result @{ ok = $false; error = \"$($_.Exception.Message)\" } }; return $global:lastResult }",
  // Case 1: Codex already on CDP -> no relaunch, unpauses and ensures injector.
  "$script:before = @{ paused = $false; codexCdp = $true; cdpUp = $true; injectorFresh = $true; active = 'theme-a' }",
  "$script:after = @{ paused = $false; codexCdp = $true; cdpUp = $true; injectorFresh = $true; active = 'theme-a' }",
  "$r1 = Run-Resume | ConvertFrom-Json",
  "if (-not $r1.ok -or $r1.mode -ne 'cdp-existing' -or $r1.restarted -ne $false) { throw \"case1 wrong reply: $($r1 | ConvertTo-Json -Compress)\" }",
  "if ($script:ensureCalls.Count -ne 1 -or $script:ensureCalls[0] -ne $false) { throw 'case1 relaunched Codex despite CDP' }",
  // Case 2: Codex not on CDP -> relaunch with CDP, real success message.
  "$script:ensureCalls = @()",
  "$script:before = @{ paused = $false; codexCdp = $false; cdpUp = $false; injectorFresh = $false; active = 'theme-a' }",
  "$script:after = @{ paused = $false; codexCdp = $true; cdpUp = $true; injectorFresh = $true; active = 'theme-a' }",
  "$r2 = Run-Resume | ConvertFrom-Json",
  "if (-not $r2.ok -or $r2.mode -ne 'cdp-relaunched' -or $r2.restarted -ne $true) { throw \"case2 wrong reply: $($r2 | ConvertTo-Json -Compress)\" }",
  "if ($script:ensureCalls.Count -ne 1 -or $script:ensureCalls[0] -ne $true) { throw 'case2 did not request CDP relaunch' }",
  // Case 3: Codex not on CDP and relaunch fails -> must report failure, never pretend.
  "$script:before = @{ paused = $false; codexCdp = $false; cdpUp = $false; injectorFresh = $false; active = 'theme-a' }",
  "$script:ensureResult = @{ ok = $false; reason = 'launcher failed with exit code 2' }",
  "$r3 = Run-Resume | ConvertFrom-Json",
  "if ($r3.ok -ne $false) { throw 'case3 pretended success on failed relaunch' }",
  "if ($r3.error -notmatch 'CDP' -or $r3.error -notmatch 'exit code 2') { throw \"case3 missing reason: $($r3.error)\" }",
  // Case 4: CDP endpoint up, but injector cannot attach -> failure reported.
  "$script:before = @{ paused = $false; codexCdp = $true; cdpUp = $true; injectorFresh = $false; active = 'theme-a' }",
  "$script:after = @{ paused = $false; codexCdp = $true; cdpUp = $true; injectorFresh = $false; active = 'theme-a' }",
  "$script:ensureResult = @{ ok = $true }",
  "$r4 = Run-Resume | ConvertFrom-Json",
  "if ($r4.ok -ne $false) { throw 'case4 pretended success with stale injector' }",
  // Case 5: legacy bare-timestamp cooldown file is discarded (orphan from killed run).
  "$Force = $false; $ForceRelaunch = $false",
  `$relaunchCooldownFile = Join-Path $StateRoot 'plugin-relaunch-cooldown.txt'`,
  "$relaunchInProgressFile = Join-Path $StateRoot 'plugin-relaunch-in-progress.json'",
  "$relaunchCooldownMinutes = 3",
  cooldownHelpers,
  "[System.IO.File]::WriteAllText($relaunchCooldownFile, (Get-Date).ToString('o'))",
  "if (Test-RelaunchCooling) { throw 'legacy orphan cooldown still blocks recovery' }",
  "if (Test-Path -LiteralPath $relaunchCooldownFile) { throw 'legacy cooldown file was not cleaned' }",
  // Case 6: real completed failure cools down background runs, but Force bypasses it.
  "$script:relaunchError = 'simulated failure'",
  "Set-RelaunchCooldown",
  "if (-not (Test-RelaunchCooling)) { throw 'completed failure did not enter cooldown' }",
  "$Force = $true",
  "if (Test-RelaunchCooling) { throw 'Force did not bypass cooldown' }",
  "$Force = $false; $ForceRelaunch = $true",
  "if (Test-RelaunchCooling) { throw 'ForceRelaunch did not bypass cooldown' }",
  "'resume mode and cooldown tests passed'",
].join("\n");

try {
  const out = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", harness], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 30000,
  });
  assert.equal(out.status, 0, String(out.stderr || out.stdout));
  assert.match(out.stdout, /resume mode and cooldown tests passed/);
  console.log("Resume CDP/non-CDP branching and cooldown guard tests passed");
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}

// Static contracts with worker.mjs and the launcher.
assert.match(ensureSource, /'-Cdp'/);
assert.match(ensureSource, /powershell\.exe @psArgs/);
const workerSource = fs.readFileSync(path.join(root, "worker.mjs"), "utf8");
assert.match(workerSource, /r\.message \|\| "皮肤已重新应用"/);
const launcherSource = fs.readFileSync(path.join(root, "launcher", "launch-codex.ps1"), "utf8");
assert.match(launcherSource, /\[switch\]\$Cdp/);
assert.match(launcherSource, /\[int\]\$GraceSeconds = 8/);
