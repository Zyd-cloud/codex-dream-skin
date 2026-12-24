import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Keep the recovery guard executable without launching Codex. The harness
// supplies fake CIM/process objects and verifies that the force-close path
// only accepts an official Store Codex executable.
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const launcher = path.join(root, "launcher", "launch-codex.ps1");
const source = fs.readFileSync(launcher, "utf8");
assert.match(source, /function Stop-CodexPackageProcesses/);
assert.match(source, /function Wait-CodexPackageProcessesGone/);
assert.match(source, /graceful close timed out/);
assert.match(source, /exit 2/);

const start = source.indexOf("function Stop-CodexPackageProcesses");
const end = source.indexOf("function Get-CodexPortOwnerPid");
assert.ok(start >= 0 && end > start);
const helper = source.slice(start, end);
const harness = [
  "$ErrorActionPreference = 'Stop'",
  "$script:kills = 0",
  "$script:official = $true",
  "function Write-LaunchLog { param([string]$Message) }",
  "function Get-CimInstance { param([string]$ClassName, [string]$Filter, [string]$ErrorAction); if ($script:official) { [pscustomobject]@{ ExecutablePath = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_test\\app\\ChatGPT.exe' } } else { [pscustomobject]@{ ExecutablePath = 'C:\\Windows\\System32\\notepad.exe' } } }",
  "$fake = [pscustomobject]@{ Id = 4242; HasExited = $false }",
  "$fake | Add-Member -MemberType ScriptMethod -Name Kill -Value { $this.HasExited = $true; $script:kills++ }",
  "$fake | Add-Member -MemberType ScriptMethod -Name WaitForExit -Value { param([int]$Milliseconds) return $true }",
  "$fake | Add-Member -MemberType ScriptMethod -Name Dispose -Value { }",
  "function Get-Process { param([int]$Id, [string]$ErrorAction) return $fake }",
  helper,
  "$candidate = [pscustomobject]@{ Id = 4242 }",
  "Stop-CodexPackageProcesses -Processes @($candidate) -Reason 'test' | Out-Null",
  "if ($script:kills -ne 1) { throw 'official Codex process was not stopped' }",
  "$script:official = $false",
  "Stop-CodexPackageProcesses -Processes @($candidate) -Reason 'foreign-test' | Out-Null",
  "if ($script:kills -ne 1) { throw 'foreign process was stopped' }",
  "$script:official = $true",
  "$script:round = 0",
  "function Get-CodexPackageProcesses { $script:round++; if ($script:round -le 2) { return @([pscustomobject]@{ Id = 4242 }) }; return @() }",
  "if (-not (Wait-CodexPackageProcessesGone -Seconds 2)) { throw 'replacement process did not clear' }",
  "if ($script:kills -ne 3) { throw 'replacement process was not cleaned' }",
  "'launcher recovery guard passed'",
].join("\n");
const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", harness], {
  encoding: "utf8",
  windowsHide: true,
  timeout: 20000,
});
assert.equal(result.status, 0, String(result.error || result.stderr || result.stdout));
assert.match(result.stdout, /launcher recovery guard passed/);
console.log("Launcher recovery force-close guard passed");
