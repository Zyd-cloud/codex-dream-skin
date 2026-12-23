// Exercise the real command loop with a held image response, a disposable
// Magpie registration and an isolated engine that only reports test data.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'dreamskin queue '));
const plugin = path.join(work, 'plugins/node_modules/codex-dream-skin');
const state = path.join(work, 'state');
const config = path.join(work, 'plugins.json');
const file = name => path.join(state, name);
const request = obj => fs.writeFileSync(config, JSON.stringify({ plugins: [{ spec: 'github:example/codex-dream-skin', options: { request: obj } }] }));
const read = () => JSON.parse(fs.readFileSync(path.join(plugin,'page/state.js'),'utf8').split(' = ')[1].split(';\n')[0]);
fs.mkdirSync(plugin, { recursive: true });
fs.mkdirSync(file('engine/scripts'), { recursive: true });
for (const name of ['worker.mjs','proclive.mjs','installation.mjs','netguard.mjs','psenv.mjs']) {
  fs.copyFileSync(path.join(import.meta.dirname, '..', name), path.join(plugin, name));
}
fs.writeFileSync(file('engine/scripts/injector.mjs'), '');
for (const script of ['watch-codex','guard-worker']) {
  fs.writeFileSync(file('engine/scripts/' + script + '.ps1'), [
    'param($StateRoot, $WorkerRoot, $Port)',
    'if (-not ($WorkerRoot -or $Port)) { exit 1 }',
    '[IO.File]::WriteAllText((Join-Path $StateRoot "' + script + '.started"), "ok")',
  ].join('\r\n'));
}
fs.writeFileSync(file('engine/scripts/bootstrap-dream-skin.ps1'), [
  'param($EngineRoot,$StateRoot,$PreviewDir,$ThemeLibrary,$DefaultThemeId,$LauncherDir,$Port)',
  '[IO.File]::WriteAllText((Join-Path $StateRoot "runtime.txt"), $env:CODEX_DREAM_SKIN_RUNTIME)',
  'if (Test-Path -LiteralPath (Join-Path $StateRoot "fixed")) { @{ok=$true} | ConvertTo-Json -Compress }',
  'else { @{ok=$false;error="setup failure"} | ConvertTo-Json -Compress }',
].join('\r\n'));
fs.writeFileSync(file('engine/scripts/control-dream-skin.ps1'), [
  'param($Action, $StateRoot, $ThemeId, $PreviewDir, $Port, [switch]$WithStatus)',
  '$active = Join-Path $StateRoot "active.txt"',
  'if ($Action -eq "switch") { [IO.File]::WriteAllText($active, $ThemeId) }',
  '$status = @{ok=$true; active=[IO.File]::ReadAllText($active); themes=@()}',
  'if ($WithStatus) { @{ok=$true; status=$status} | ConvertTo-Json -Compress } else { $status | ConvertTo-Json -Compress }',
].join('\r\n'));
fs.writeFileSync(file('active.txt'),'first');
fs.writeFileSync(file('market.json'),JSON.stringify([{id:'ver_one',themeId:'one',preview:'missing.jpg'}]));
fs.writeFileSync(path.join(plugin,'mock.mjs'), [
  'import fs from "node:fs";',
  'import { setTimeout as delay } from "node:timers/promises";',
  'globalThis.fetch = async (url, {signal}) => {',
  '  fs.writeFileSync("started", "");',
  '  while(!fs.existsSync("resume")) await delay(25, undefined, {signal});',
  '  return new Response(Buffer.concat([Buffer.from([255,216,255]),Buffer.alloc(600)]),{headers:{"Content-Type":"image/jpeg"}});',
  '};',
  'await import("./worker.mjs");',
].join('\n'));
request({});
const child = spawn(process.execPath, ['mock.mjs'], {cwd:plugin,windowsHide:true,stdio:'inherit',
  env:{...process.env,CODEX_DREAM_SKIN_ROOT:state,CODEX_DREAM_SKIN_PLUGINS_JSON:config}});
async function waitFor(condition, label) {
  const deadline = Date.now()+18000;
  while (Date.now()<deadline) {
    if (condition()) return;
    assert.equal(child.exitCode, null, label);
    await delay(80);
  }
  throw new Error('Timeout: '+label+'\n'+fs.readFileSync(file('plugin-autostart.log'),'utf8'));
}
try {
  await waitFor(()=>fs.existsSync(path.join(plugin,'page/state.js')), 'setup failure');
  assert.equal(read().ok,false);
  assert.equal(read().state.error,'setup failure');
  assert.equal(fs.existsSync(file('bootstrap.json')),false);
  assert.equal(fs.existsSync(file('watch-codex.started')),false);
  assert.equal(fs.readFileSync(file('runtime.txt'),'utf8').toLowerCase(), process.execPath.toLowerCase());
  fs.writeFileSync(file('fixed'),'');
  request({id:'recover',action:'refresh'});
  await waitFor(()=>read().id==='recover','setup retry');
  assert.equal(read().ok,true);
  assert.ok(fs.existsSync(file('bootstrap.json')));
  request({id:'preview',action:'market-thumbs',ids:['ver_one']});
  await waitFor(()=>fs.existsSync(path.join(plugin,'started')), 'preview request');
  assert.ok(fs.existsSync(file('guard-worker.started')));
  assert.ok(fs.existsSync(file('watch-codex.started')));
  request({id:'switch-1',action:'switch',themeId:'second'});
  await waitFor(()=>read().id==='switch-1','switch while preview pending');
  assert.equal(read().state.active,'second');
  fs.writeFileSync(path.join(plugin,'resume'),'');
  await waitFor(()=>read().state.market[0].preview==='market-one.jpg','preview completion');
  assert.equal(read().id,'switch-1');
  assert.equal(read().state.active,'second');
  fs.writeFileSync(file('uninstalled.json'),'{}');
  await waitFor(()=>child.exitCode!==null,'shutdown');
  assert.equal(child.exitCode,0);
  assert.equal(fs.existsSync(file('worker.pid')),false);
  console.log('Switch completed before preview, reply survived refresh, worker released lock');
} finally {
  if (child.exitCode===null) child.kill();
  fs.rmSync(work,{recursive:true,force:true,maxRetries:5});
}
