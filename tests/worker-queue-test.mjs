// Exercise the real command loop with a held image response, a disposable
// Magpie registration and an isolated engine that only reports test data.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'dreamskin queue '));
const plugin = path.join(work, 'plugins/node_modules/codex-dream-skin');
const state = path.join(work, 'state');
const config = path.join(work, 'plugins.json');
const file = name => path.join(state, name);
const request = obj => fs.writeFileSync(config, JSON.stringify({ plugins: [{ spec: 'github:example/codex-dream-skin', options: { request: obj } }] }));
const page = path.join(plugin,'page/state.js');
const read = () => JSON.parse(fs.readFileSync(page,'utf8').split(' = ')[1].split(';\n')[0]);
const claim = id => file('claims/' + id + '.json');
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
// Prepend a BOM: Windows PowerShell 5.1 reads a BOM-less script as ANSI and
// mangles the Chinese reply string, which breaks the mock's quoting.
fs.writeFileSync(file('engine/scripts/control-dream-skin.ps1'), '\uFEFF' + [
  'param($Action, $StateRoot, $ThemeId, $PreviewDir, $Port, [switch]$WithStatus)',
  // The real engine prints UTF-8 regardless of the console code page.
  '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)',
  '$active = Join-Path $StateRoot "active.txt"',
  'if ($Action -in @("switch", "delete", "refresh-previews")) { [IO.File]::AppendAllText((Join-Path $StateRoot "writes.txt"), $Action + "/") }',
  'if ($Action -eq "switch") { [IO.File]::WriteAllText($active, $ThemeId) }',
  '$status = @{ok=$true; active=[IO.File]::ReadAllText($active); themes=@()}',
  '$msg = if ($Action -eq "resume") { "皮肤已重新应用（Codex 已开启 CDP，未重启）" } else { "" }',
  'if ($WithStatus) { @{ok=$true; message=$msg; status=$status} | ConvertTo-Json -Compress } else { $status | ConvertTo-Json -Compress }',
].join('\r\n'));
fs.writeFileSync(file('active.txt'),'first');
fs.writeFileSync(file('market.json'),JSON.stringify([{id:'ver_one',themeId:'one',preview:'missing.jpg'}]));
fs.writeFileSync(path.join(plugin,'mock.mjs'), [
  'import fs from "node:fs";',
  'import path from "node:path";',
  'import { setTimeout as delay } from "node:timers/promises";',
  'const rename = fs.renameSync;',
  'let busyReads = 2;',
  'fs.renameSync = (src, dest) => {',
  '  if (path.basename(dest) === "state.js" && fs.existsSync(dest) && busyReads-- > 0) {',
  '    throw Object.assign(new Error("reader holds state.js"), {code:"EPERM"});',
  '  }',
  '  if (path.basename(dest) === "crash-1.json") {',
  '    rename(src, dest);',
  '    fs.writeFileSync("before-publish", "");',
  '    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);',
  '    return;',
  '  }',
  '  return rename(src, dest);',
  '};',
  'globalThis.fetch = async (url, {signal}) => {',
  '  fs.writeFileSync("started", "");',
  '  while(!fs.existsSync("resume")) await delay(25, undefined, {signal});',
  '  return new Response(Buffer.concat([Buffer.from([255,216,255]),Buffer.alloc(600)]),{headers:{"Content-Type":"image/jpeg"}});',
  '};',
  'await import("./worker.mjs");',
].join('\n'));
request({});
const start = () => spawn(process.execPath, ['mock.mjs'], {cwd:plugin,windowsHide:true,stdio:'inherit',
  env:{...process.env,CODEX_DREAM_SKIN_ROOT:state,CODEX_DREAM_SKIN_PLUGINS_JSON:config}});
let child = start();
async function restart() {
  const exited = once(child, 'exit');
  child.kill();
  await exited;
  fs.rmSync(page, {force:true});
  child = start();
  await waitFor(()=>fs.existsSync(page), 'worker restart');
}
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
  assert.doesNotMatch(fs.readFileSync(file('plugin-autostart.log'),'utf8'),/publish failed/);

  // A resume while no command is pending must carry the engine's own reply
  // through to the page instead of the old generic "皮肤已重新应用".
  request({id:'resume-1',action:'resume'});
  await waitFor(()=>read().id==='resume-1','resume command');
  assert.equal(read().ok,true);
  assert.equal(read().message,'皮肤已重新应用（Codex 已开启 CDP，未重启）');
  assert.equal(read().state.active,'second');

  // Kill the actual worker in the exact gap between saving and publishing a
  // switch. Even if state.js is gone, restart must answer without switching.
  request({id:'crash-1',action:'switch',themeId:'third'});
  await waitFor(()=>fs.existsSync(path.join(plugin,'before-publish')), 'receipt written');
  const saved = JSON.parse(fs.readFileSync(claim('crash-1'),'utf8'));
  assert.equal(saved.done,true);
  assert.equal(saved.ok,true);
  assert.match(saved.message,/third/);
  // The crashed switch has not published yet, so the page still shows the
  // most recent reply, which is now the resume above.
  assert.equal(read().id,'resume-1');
  const writes = () => fs.readFileSync(file('writes.txt'),'utf8');
  const afterSwitch = writes();
  assert.equal(afterSwitch, 'refresh-previews/switch/switch/');
  await restart();
  assert.equal(read().id,'crash-1');
  assert.equal(read().message,saved.message);
  assert.equal(read().state.active,'third');
  const rev = read().rev;
  await delay(3500);
  assert.equal(read().rev,rev,'a parked request must not cause constant republishing');
  assert.equal(writes(),afterSwitch);

  // Both failed and successful receipts must survive intervening requests.
  request({id:'failed-1',action:'switch',themeId:'bad/id'});
  await waitFor(()=>read().id==='failed-1','failed command');
  const failure = read().error;
  assert.ok(failure && !read().ok);
  fs.writeFileSync(file('active.txt'),'changed-externally');
  request({id:'crash-1',action:'switch',themeId:'third'});
  await waitFor(()=>read().id==='crash-1','recovered successful reply');
  assert.equal(read().message,saved.message);
  assert.equal(read().state.active,'changed-externally');
  request({id:'failed-1',action:'switch',themeId:'bad/id'});
  await waitFor(()=>read().id==='failed-1','recovered failed reply');
  assert.equal(read().error,failure);
  assert.equal(read().ok,false);

  const legacy = {id:'legacy',action:'switch'};
  fs.writeFileSync(claim(legacy.id),JSON.stringify({...legacy, done:true, ok:true, at:1}));
  request({...legacy,themeId:'old-theme'});
  await waitFor(()=>read().id===legacy.id,'old format receipt');
  assert.equal(read().ok,true);
  assert.equal(read().state.active,'changed-externally');
  fs.writeFileSync(claim('broken'),'{');
  request({id:'broken',action:'delete',themeId:'first'});
  await waitFor(()=>read().id==='broken','invalid receipt');
  assert.equal(read().ok,false);
  assert.match(read().error,/记录损坏/);
  const repaired = JSON.parse(fs.readFileSync(claim('broken'),'utf8'));
  assert.equal(repaired.done,true);
  assert.equal(repaired.ok,false);
  assert.equal(writes(),afterSwitch);

  // An old worker might have committed a mutation before it died. A new
  // worker should not repeat it, even when the pending claim is brand new.
  const interrupted = {id:'delete-1',action:'delete',themeId:'first'};
  fs.writeFileSync(claim(interrupted.id),JSON.stringify({...interrupted, at:Date.now()}));
  request(interrupted);
  await waitFor(()=>read().id===interrupted.id,'interrupted delete');
  assert.equal(read().ok,false);
  assert.match(read().error,/无法确认/);
  assert.equal(JSON.parse(fs.readFileSync(claim(interrupted.id),'utf8')).done,true);
  assert.equal(writes(),afterSwitch);
  const retry = {id:'refresh-2',action:'refresh'};
  fs.writeFileSync(claim(retry.id),JSON.stringify({...retry,at:Date.now()}));
  request(retry);
  await waitFor(()=>read().id===retry.id,'interrupted safe refresh');
  assert.equal(read().ok,true);
  assert.equal(writes(),afterSwitch+'refresh-previews/');
  console.log('Crash recovery, no duplicate mutations, saved failures and immediate safe retry passed');

  fs.writeFileSync(file('uninstalled.json'),'{}');
  await waitFor(()=>child.exitCode!==null,'shutdown');
  assert.equal(child.exitCode,0);
  assert.equal(fs.existsSync(file('worker.pid')),false);
  console.log('Switch completed before preview, reply survived refresh, worker released lock');
} finally {
  if (child.exitCode===null) child.kill();
  if (process.env.KEEP_QUEUE_WORK) console.log('kept work dir: '+work);
  else fs.rmSync(work,{recursive:true,force:true,maxRetries:20,retryDelay:200});
}
