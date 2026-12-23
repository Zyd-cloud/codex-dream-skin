// Windows integration test. Run with Magpie's bundled Bun, or pass its path
// as the first argument to node. Never launch Codex or change user shortcuts.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { desktopModulePath } from '../psenv.mjs';

const root = path.resolve(import.meta.dirname, '..');
const engine = path.join(root, 'engine');
function bundledBun() {
  if (process.versions.bun) return process.execPath;
  const dir = path.join(os.homedir(), '.cache', 'magpie', 'bun');
  if (!fs.existsSync(dir)) return '';
  return fs.readdirSync(dir).sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
    .map(name => path.join(dir, name, 'magpie-bun.exe')).find(file => fs.existsSync(file)) || '';
}
const bun = process.argv[2] || process.env.CODEX_DREAM_SKIN_RUNTIME || bundledBun();
assert.match(path.basename(bun), /^(?:magpie-)?bun\.exe$/i, 'Pass the absolute path to magpie-bun.exe');
const system = path.join(process.env.SystemRoot, 'System32');
const windowsPS = path.join(system, 'WindowsPowerShell', 'v1.0');
const env = { ...process.env, CODEX_DREAM_SKIN_RUNTIME: bun, PSModulePath: desktopModulePath() };
// Windows env keys are case insensitive. Remove inherited Path before setting PATH.
for (const key of Object.keys(env)) if (key.toUpperCase() === 'PATH') delete env[key];
env.PATH = [system, windowsPS, path.join(system, 'Wbem')].join(';');
const flags = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass'];
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'dream skin runtime '));
const state = path.join(work, '新用户 state');
const script = name => path.join(state, 'engine', 'scripts', name);
function run(exe, args, overrides = {}) {
  const result = spawnSync(exe, args, { cwd: root, env: { ...env, ...overrides },
    encoding: 'utf8', windowsHide: true, timeout: 120000 });
  assert.equal(result.status, 0, String(result.error || result.stderr || result.stdout));
  return JSON.parse(result.stdout.trim());
}
const ps = (args, overrides) => run(path.join(windowsPS, 'powershell.exe'), [...flags, ...args], overrides);
try {
  const choose = ['-Command', [
    '$ErrorActionPreference = "Stop"',
    '. ./engine/scripts/common-windows.ps1',
    'if (Get-Command node.exe -ErrorAction SilentlyContinue) { throw "Node leaked into test PATH" }',
    '(Get-DreamSkinNodeRuntime).Path -eq $env:CODEX_DREAM_SKIN_RUNTIME | ConvertTo-Json',
  ].join('; ')];
  assert.equal(ps(choose), true);
  if (!process.versions.bun && Number(process.versions.node.split('.')[0]) >= 22) {
    const withNode = { PATH: path.dirname(process.execPath) + ';' + env.PATH };
    assert.equal(ps(['-Command', [
      '$ErrorActionPreference = "Stop"',
      '. ./engine/scripts/common-windows.ps1',
      '$preferred = (Get-DreamSkinNodeRuntime).Path -eq (Get-Command node.exe).Source',
      '$fallback = (Get-DreamSkinNodeRuntime -MinimumMajor 999).Path -eq $env:CODEX_DREAM_SKIN_RUNTIME',
      '($preferred -and $fallback) | ConvertTo-Json',
    ].join('; ')], withNode), true);
  }
  const setup = ps(['-File', path.join(engine, 'scripts/bootstrap-dream-skin.ps1'),
    '-EngineRoot', engine, '-StateRoot', state, '-ThemeLibrary', path.join(root, 'themes'),
    '-LauncherDir', path.join(root, 'launcher'), '-SkipShortcuts']);
  assert.equal(setup.ok, true, setup.error);
  assert.equal(setup.steps.active, 'z-hou-qingmei');
  const bundled = fs.readdirSync(path.join(root, 'themes')).filter(name =>
    fs.existsSync(path.join(root, 'themes', name, 'theme.json')));
  assert.equal(setup.themes, bundled.length);
  assert.ok(fs.existsSync(path.join(state, 'launch-codex.ps1')));
  const switched = ps(['-File', script('control-dream-skin.ps1'), '-Action', 'switch',
    '-StateRoot', state, '-ThemeId', 'codex-shell-paper']);
  assert.equal(switched.ok, true, switched.error);
  const payload = run(bun, [script('injector.mjs'), '--check-payload', '--theme-dir', path.join(state, 'active-theme')]);
  assert.equal(payload.pass, true);
  assert.equal(payload.themeId, 'codex-shell-paper');
  assert.ok(payload.artMetadata.width > 0);
  console.log('Bun-only bootstrap, ' + setup.themes + ' bundled themes, WebP switch and payload passed');

  // Load only the supervisor's declarations, never its launcher or keepalive.
  // The only process queried is our disposable Bun child, with no CDP socket.
  const supervisor = fs.readFileSync(script('ensure-injector.ps1'), 'utf8');
  const boundary = supervisor.indexOf('# --- the actual work');
  assert.ok(boundary > 0);
  const probe = script('cache-test.ps1');
  fs.writeFileSync(probe, supervisor.slice(0, boundary) + [
    '$proc = Get-CimInstance Win32_Process -Filter "ProcessId=$env:TEST_PROCESS_ID" -ErrorAction Stop',
    'function Get-InjectorProcess { $proc }',
    'function Get-BrowserId { $env:TEST_BROWSER_ID }',
    'Sync-CodexIdentity',
    'if (Test-Path -LiteralPath $stateFile) { throw "Partial state before injector" }',
    'Sync-CodexIdentity -InjectorProcess $proc -BrowserId wrong',
    'if (Test-Path -LiteralPath $stateFile) { throw "Saved wrong browser" }',
    'if (-not (Test-InjectorIdentityCurrent)) { throw "Failed to match test injector" }',
    '$saved = Read-DreamSkinState $stateFile',
    'if ($saved.schemaVersion -ne 3 -or $saved.injectorPid -ne $proc.ProcessId -or',
    '    $saved.browserId -ne $env:TEST_BROWSER_ID -or $saved.port -ne $Port -or',
    '    $saved.nodePath -ne $env:CODEX_DREAM_SKIN_RUNTIME -or $saved.injectorPath -ne $injector) { throw "Bad initial cache" }',
    '$saved | Add-Member -NotePropertyName custom -NotePropertyValue "keep"',
    '$saved.codexVersion = "outdated"',
    'Write-DreamSkinState $stateFile $saved',
    'Sync-CodexIdentity',
    '$fresh = Read-DreamSkinState $stateFile',
    'if ($fresh.custom -ne "keep" -or $fresh.codexVersion -eq "outdated") { throw "Package refresh failed" }',
    'foreach ($bad in @(\'{broken\', \'{"schemaVersion":3}\')) {',
    '  [IO.File]::WriteAllText($stateFile, $bad)',
    '  $null = Test-InjectorIdentityCurrent',
    '  if ([IO.File]::ReadAllText($stateFile) -cne $bad) { throw "Damaged cache overwritten" }',
    '}',
    '$true | ConvertTo-Json',
  ].join('\r\n'));
  const browser = 'aabbccdd-eedd-ccbb-aabb-123456789012';
  fs.writeFileSync(script('injector.mjs'), 'setTimeout(() => {}, 25000);');
  const stub = spawn(bun, [script('injector.mjs'), '--watch', '--port', '19344', '--browser-id', browser,
    '--theme-dir', path.join(state, 'active-theme'), '--pause-file', path.join(state, 'paused'), '--state-root', state],
    { env, windowsHide: true, stdio: 'ignore' });
  try {
    assert.equal(ps(['-File', probe, '-StateRoot', state, '-Port', '19344'], {
      TEST_PROCESS_ID: String(stub.pid), TEST_BROWSER_ID: browser,
    }), true);
  } finally {
    if (stub.exitCode === null) {
      const exited = once(stub, 'exit');
      stub.kill();
      await exited;
    }
  }
  console.log('Schema 3 first-run cache, identity refresh and damaged file preservation passed');
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 4 });
}
