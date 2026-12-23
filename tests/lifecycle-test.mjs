import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { installation, missingTracker, prepareInstall, registrationFile } from '../installation.mjs';

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'dreamskin life '));
const config = path.join(work, 'plugins.json');
const root = path.resolve(import.meta.dirname, '..');
const scripts = path.join(root, 'engine', 'scripts');
const state = path.join(work, 'state A');
const other = path.join(work, 'state B');
const installed = path.join(work, 'plugins', 'node_modules', 'codex-dream-skin');
const env = { ...process.env, CODEX_DREAM_SKIN_PLUGINS_JSON: config, CODEX_DREAM_SKIN_ROOT: state };
const children = [];
const file = name => path.join(state, name);
const write = (p, data) => fs.writeFileSync(p, JSON.stringify(data));
const ps = (name, args) => {
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(scripts, name + '.ps1'),
    '-StateRoot', state, ...args], { windowsHide: true, encoding: 'utf8', timeout: 26000, env });
  assert.equal(result.status, 0, String(result.error || result.stderr));
  return result.stdout.trim();
};
function simulate(dir, mode) {
  const script = path.join(dir, 'engine', 'scripts', 'injector.mjs');
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(script, [
    'import fs from "node:fs";',
    'const dir = process.argv.at(-1);',
    'setInterval(() => { try {',
    ' const req = JSON.parse(fs.readFileSync(dir+"/deactivate-request.json", "utf8"));',
    ' const mode = process.env.SIM_REPLY;',
    ' if (mode === "timeout") return;',
    ' if (mode === "stale") req.id = "stale";',
    ' if (mode === "wrong") req.stateRoot += "-other";',
    ' fs.writeFileSync(dir+"/deactivate-ack.json", mode === "invalid" ? "{" : JSON.stringify({...req, ok:true, pid:process.pid}));',
    ' if (mode === "success") process.exit(0);',
    '} catch {} }, 40);',
  ].join('\n'));
  const child = spawn(process.execPath, [script, '--watch', '--port', '9949', '--browser-id', 'simulation',
    '--theme-dir', path.join(dir, 'active-theme'), '--pause-file', path.join(dir, 'paused'), '--state-root', dir],
    { env: { ...env, SIM_REPLY: mode }, windowsHide: true, stdio: 'ignore' });
  children.push(child);
  return child;
}
try {
  fs.mkdirSync(installed, { recursive: true });
  assert.equal(registrationFile(installed, { XDG_CONFIG_HOME: other }), config);
  assert.equal(registrationFile(installed, { CODEX_DREAM_SKIN_PLUGINS_JSON: 'override' }), 'override');
  // This suite can itself run inside Magpie's node_modules. Use a distinct
  // checkout for the unmanaged-path case, independent of the runner's path.
  const checkout = path.join(work, 'source', 'codex-dream-skin');
  assert.equal(registrationFile(checkout, { XDG_CONFIG_HOME: other }), path.join(other, 'magpie', 'plugins.json'));
  fs.mkdirSync(state);
  write(path.join(installed, 'package.json'), { name:'codex-dream-skin' });
  write(config, { plugins:[{ spec:'github:example/codex-dream-skin.git#topic/test' }] });
  assert.equal(installation(config, installed).state, 'active');
  assert.equal(installation(config, root).state, 'replaced');
  const missing = missingTracker(120000);
  assert.equal(missing('missing', 1), false);
  assert.equal(missing('active', 119999), false);
  assert.equal(missing('missing', 120002), false);
  fs.writeFileSync(config, '{');
  assert.equal(missing(installation(config, root).state, 249999), false);
  assert.equal(missing('missing', 250000), false);
  assert.equal(missing('missing', 370000), true);
  write(config, { plugins: [{ spec:root, addedAt:'old' }] });
  const lockTest = path.join(work, 'mutex.ps1');
  fs.writeFileSync(lockTest, [
    'param($Scripts, $RootA, $RootB)',
    '$ErrorActionPreference = "Stop"',
    '. (Join-Path $Scripts "common-windows.ps1")',
    '$keeper = New-DreamSkinMutex $RootA Operation',
    '$held = Enter-DreamSkinOperationLock $RootA',
    '$other = Enter-DreamSkinOperationLock $RootB',
    '$thread = [PowerShell]::Create()',
    '$body = {param($s,$a,$b); . (Join-Path $s "common-windows.ps1"); $m = Enter-DreamSkinOperationLock ($a.ToLowerInvariant()+"\\") Operation -Optional; if($m){throw "same lock was free"}; $m = Enter-DreamSkinOperationLock $b; "owned"}',
    'Exit-DreamSkinOperationLock $other',
    '$keepB = New-DreamSkinMutex $RootB Operation',
    '$result = $thread.AddScript($body).AddArgument($Scripts).AddArgument($RootA).AddArgument($RootB).Invoke()',
    'if ($result -ne "owned" -or $thread.HadErrors) { throw "mutex isolation failed" }',
    '$thread.Dispose()',
    'Exit-DreamSkinOperationLock $held',
    '$abandoned = Enter-DreamSkinOperationLock $RootB',
    'Exit-DreamSkinOperationLock $abandoned',
    '$keepB.Dispose(); $keeper.Dispose()',
  ].join('\r\n'));
  const locks = spawnSync('powershell.exe', ['-NoProfile','-ExecutionPolicy','Bypass','-File',lockTest,scripts,state,other],{encoding:'utf8',windowsHide:true,timeout:10000});
  assert.equal(locks.status,0,locks.stderr);
  console.log('Per-root mutex isolation and abandoned owner recovery passed');
  const second = simulate(other, 'timeout');
  const decoy = spawn(process.execPath, ['-e', 'setInterval(()=>{}, 10000)', file('engine/scripts/injector.mjs'), '--watch', '--state-root', state], {stdio:'ignore',windowsHide:true});
  children.push(decoy);
  const call = () => JSON.parse(ps('control-dream-skin', ['-Action','deactivate','-AddedAt','old']));
  const empty = call();
  assert.equal(empty.ok, true, empty.error);
  assert.ok(fs.existsSync(file('uninstalled.json')));
  for (const [name, args] of [['guard-worker',['-WorkerRoot',root]],['ensure-injector',[]],['watch-codex',[]]]) ps(name, args);
  for (const script of ['worker.mjs', 'index.mjs']) {
    const args = script === 'worker.mjs' ? [script] : ['-e', 'import("./index.mjs").then(m=>m.default())'];
    const child = spawnSync(process.execPath, args, { env, cwd: root, windowsHide:true, timeout:5000 });
    assert.equal(child.status, 0, String(child.stderr));
  }
  assert.equal(fs.existsSync(file('worker.pid')), false);
  assert.equal(prepareInstall(installation(config, root), state), false);
  write(config, {plugins:[{spec:root, addedAt:'new'}]});
  assert.equal(prepareInstall(installation(config, root), state), true);
  console.log('Registration, update grace, removal and reinstallation passed');
  const helper = path.join(work, 'check.ps1');
  fs.writeFileSync(helper, [
    'param($StateRoot, $Scripts)',
    '$ErrorActionPreference = "Stop"',
    '. (Join-Path $Scripts "common-windows.ps1")',
    '. (Join-Path $Scripts "theme-windows.ps1")',
    'try { Invoke-DreamSkinDeactivation $StateRoot old 500; "confirmed" } catch { $_.Exception.Message }',
  ].join('\r\n'));
  for (const mode of ['success','stale','wrong','invalid','timeout']) {
    const fake = simulate(state, mode);
    await delay(150);
    const result = spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',helper,state,scripts],{encoding:'utf8',timeout:12000,windowsHide:true});
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, mode === 'success' ? /confirmed/ : /did not confirm/, mode + ': ' + result.stdout);
    await delay(100);
    assert.notEqual(fake.exitCode, null);
    assert.equal(second.exitCode, null);
    assert.equal(decoy.exitCode, null);
    console.log('Cleanup reply ' + mode + ' passed, unrelated processes preserved');
  }
  fs.copyFileSync(path.join(scripts, 'injector.mjs'), file('engine/scripts/injector.mjs'));
  fs.copyFileSync(path.join(scripts, 'image-metadata.mjs'), file('engine/scripts/image-metadata.mjs'));
  const record = { id: 'a'.repeat(32), stateRoot:state };
  for (const name of ['uninstalled.json','deactivate-request.json']) write(file(name), record);
  const actual = spawnSync(process.execPath,[file('engine/scripts/injector.mjs'),'--watch','--browser-id','test','--state-root',state],{timeout:5000,windowsHide:true});
  assert.equal(actual.status, 0, String(actual.stderr));
  const ack = JSON.parse(fs.readFileSync(file('deactivate-ack.json')));
  assert.deepEqual(ack, {...record, pid:actual.pid, ok:true});
  console.log('Real injector acknowledged pending removal before connecting');
} finally {
  for (const child of children) if (child.exitCode === null) child.kill();
  fs.rmSync(work, { recursive:true, force:true, maxRetries:3 });
}
