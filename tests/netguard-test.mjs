import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { consume, download, fetchJson } from '../netguard.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dreamskin-net-'));
const file = path.join(dir, 'image.jpg');
const image = fs.readFileSync(new URL('../themes/b-5/image.jpg', import.meta.url));
const digest = createHash('sha256').update(image).digest('hex');
const server = http.createServer((req, res) => {
  if (req.url === '/fail') { res.writeHead(503); return res.end('offline'); }
  if (req.url === '/json') return res.end('{"ok":true}');
  if (req.url === '/chunked') { res.write('abcdefgh'); return res.end('ijklmnop'); }
  res.setHeader('Content-Type', 'image/jpeg');
  if (req.url === '/abort') { res.write(image.subarray(0, 40)); return; }
  if (req.url === '/html') return res.end('<html>'.repeat(300));
  if (req.url === '/badzip') return res.end('PK\x03\x04' + 'x'.repeat(50));
  res.end(image);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const url = 'http://127.0.0.1:' + server.address().port;
try {
  assert.deepEqual(await fetchJson(url + '/json', 40), { ok: true });
  await assert.rejects(fetchJson(url + '/fail', 40), /503/);
  await assert.rejects(fetchJson(url + '/chunked', 9), /limit/);
  for (const len of ['-1', '1.5', 'NaN', '100000000000000000000']) {
    await assert.rejects(consume(new Response('xx', { headers: { 'Content-Length': len } }), 10, () => {}), /Content-Length/);
  }
  await assert.rejects(consume(new Response('xx', { headers: { 'Content-Length': '4' } }), 10, () => {}), /Truncated/);
  fs.writeFileSync(file, 'old');
  const options = { kind: 'thumbnail', expectedSize: image.length, sha256: digest };
  await assert.rejects(download(url, file, { ...options, sha256: '0'.repeat(64) }), /SHA-256/);
  await assert.rejects(download(url, file, { ...options, expectedSize: image.length + 1 }), /大小/);
  await assert.rejects(download(url + '/badzip', file, { kind: 'zip' }), /ZIP/);
  await assert.rejects(download(url + '/html', file, { kind: 'thumbnail' }), /thumbnail/);
  await assert.rejects(download(url + '/abort', file, { ...options, signal: AbortSignal.timeout(100) }));
  assert.equal(fs.readFileSync(file, 'utf8'), 'old');
  assert.deepEqual(fs.readdirSync(dir), ['image.jpg']);
  assert.equal(await download(url, file, options), image.length);
  assert.deepEqual(fs.readFileSync(file), image);
  console.log('Bounded requests, cancellation, metadata checks and atomic writes passed');
} finally {
  server.close();
  server.closeAllConnections?.();
  fs.rmSync(dir, { recursive: true, force: true });
}
