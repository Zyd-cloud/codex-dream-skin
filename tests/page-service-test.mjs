// Exercise the real loopback service against a disposable Magpie install.
// Stand in for the worker only at its on-disk lock, claim and snapshot files.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { currentRequest } from '../installation.mjs';
import { startPageService } from '../page-service.mjs';

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'dreamskin page '));
const root = path.join(work, 'plugins/node_modules/codex-dream-skin');
const registration = path.join(work, 'plugins.json');
const stateRoot = path.join(work, 'state');
const file = name => path.join(stateRoot, name);
const page = name => path.join(root, 'page', name);
const write = (name, data) => fs.writeFileSync(name, JSON.stringify(data));
const entry = { spec: 'github:example/codex-dream-skin', addedAt: 1, options: { request: {} } };
const pending = () => currentRequest(root, stateRoot, entry);
let service;
async function start(port) {
  service = startPageService({ root, stateRoot, registration, port });
  await once(service.server, 'listening');
}
async function stop() {
  if (!service) return;
  const stopped = once(service.server, 'close');
  service.close();
  await stopped;
  assert.equal(service.server.listening, false);
  service = null;
}
try {
  fs.mkdirSync(page('previews'), { recursive: true });
  for (const name of ['index.html', 'app.js', 'style.css', 'service-client.js']) {
    fs.copyFileSync(path.join(import.meta.dirname, '..', 'page', name), page(name));
  }
  write(registration, { plugins: [entry] });
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  await start(port);
  const base = 'http://127.0.0.1:' + port;
  const { key } = JSON.parse(fs.readFileSync(file('page-service.json'), 'utf8'));
  const connection = fs.readFileSync(page('connection.js'), 'utf8');
  assert.deepEqual(JSON.parse(connection.split(' = ')[1].split(';')[0]), { port, key });
  // Never reuse a pooled socket from a previous host after a restart.
  const headers = { 'X-Dream-Skin': key, Connection: 'close' };
  const get = route => fetch(base + route, { headers });
  const send = request => fetch(base + '/command', {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(request),
  });
  const html = await (await fetch(base + '/')).text();
  assert.match(html, /src="service-client[.]js"/);
  assert.doesNotMatch(html, /_magpie\/bridge/);
  for (const name of ['app.js', 'style.css', 'service-client.js']) {
    assert.equal(await (await fetch(base + '/' + name)).text(), fs.readFileSync(page(name), 'utf8'));
  }
  assert.equal((await fetch(base + '/state')).status, 403);
  assert.equal((await get('/state')).status, 503);
  const request = { id: 'switch-1', action: 'switch', themeId: 'paper' };
  assert.equal((await send(request)).status, 503);
  write(file('worker.pid'), { pid: process.pid, root, pageService: 1 });
  assert.equal((await get('/state')).status, 204);
  const preview = Buffer.from([255, 216, 255, 217]);
  fs.writeFileSync(page('previews/纸 墨.jpg'), preview);
  const image = await get('/previews/' + encodeURIComponent('纸 墨.jpg'));
  assert.equal(image.headers.get('content-type'), 'image/jpeg');
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), preview);

  // The default empty options.request must not block the first real command.
  async function switchTheme() {
    const response = await send(request);
    assert.equal(response.status, 202);
    assert.deepEqual(await response.json(), { ok: true });
  }
  await switchTheme();
  assert.deepEqual(pending(), request);
  // A host restart must preserve outstanding work and the open page's connection.
  await stop();
  await start(port);
  assert.deepEqual(pending(), request);
  await switchTheme();
  assert.equal((await send({ id: request.id, action: 'pause' })).status, 409);
  assert.equal((await send({ ...request, themeId: 'other' })).status, 409);
  const thumbs = { id: 'thumbs-1', action: 'market-thumbs', ids: ['ver_one'] };
  assert.equal((await send(thumbs)).status, 409);
  assert.deepEqual(pending(), request);
  fs.mkdirSync(file('claims'));
  write(file('claims/switch-1.json'), { ...request, done: true, ok: true });
  const result = { id: request.id, ok: true, rev: 2, state: { active: 'paper' } };
  fs.writeFileSync(page('state.js'), 'globalThis.__DREAM_SKIN_STATE__ = ' + JSON.stringify(result) + ';\n');
  assert.deepEqual(await (await get('/state')).json(), result);
  assert.equal((await send(thumbs)).status, 202);
  const next = { id: 'pause-2', action: 'pause' };
  assert.equal((await send(next)).status, 202);
  assert.deepEqual(pending(), next);
  assert.deepEqual(JSON.parse(fs.readFileSync(registration, 'utf8')), { plugins: [entry] });
} finally {
  await stop();
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 5 });
}
console.log('Page assets, worker readiness, preview, restart, command ordering, receipt and shutdown passed');
