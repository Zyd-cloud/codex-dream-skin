// Magpie's page.service keeps normal clicks out of options.set, which on
// Windows retires the whole plugin host and its child processes. Only serve
// our four public assets. All user data and writes require the per-install
// capability passed by the original Magpie page, including local requests.
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { installation, currentRequest, replaceFile } from './installation.mjs';
import { readLock, processExists } from './proclive.mjs';

export const DEFAULT_PORT = 34974;
const MAX_BODY = 16 * 1024;
const staticFiles = new Map([
  ['/', ['index.html','text/html']], ['/index.html', ['index.html','text/html']],
  ['/app.js', ['app.js','text/javascript']], ['/service-client.js', ['service-client.js','text/javascript']],
  ['/style.css', ['style.css','text/css']],
]);
const idPattern = /^[a-z0-9_-]{1,128}$/i;
const actions = new Set(['pause','resume','refresh','switch','update','delete','market-load','market-install','market-thumbs','sync']);
const snapshotPrefix = 'globalThis.__DREAM_SKIN_STATE__ = ';

function validRequest(r) {
  if (!r || typeof r.id !== 'string' || !idPattern.test(r.id) || !actions.has(r.action)) return false;
  if (r.action === 'market-thumbs') return Array.isArray(r.ids) && r.ids.length > 0 && r.ids.length <= 72 &&
    r.ids.every(id => typeof id === 'string' && /^[a-z0-9._-]{1,128}$/i.test(id));
  if (['switch','update','delete','market-install'].includes(r.action) &&
      (typeof r.themeId !== 'string' || !r.themeId || r.themeId.length > 128)) return false;
  if (r.action === 'update') {
    const p = r.patch;
    if (!p || typeof p !== 'object' || Array.isArray(p) || !Object.keys(p).length) return false;
    return Object.entries(p).every(([k,v]) => {
      if (k === 'name') return typeof v === 'string' && v.trim() && v.length <= 256;
      if (k === 'focusX' || k === 'focusY') return Number.isFinite(v) && v >= 0 && v <= 1;
      if (k === 'appearance') return ['dark','light','auto'].includes(v);
      if (k === 'taskMode') return ['off','ambient','full'].includes(v);
      if (k === 'safeArea') return ['none','left','right'].includes(v);
      return false;
    });
  }
  return true;
}

function writeAtomic(file, contents) {
  const temp = file + '.' + process.pid + '.tmp';
  try {
    fs.writeFileSync(temp, contents, { mode: 0o600 });
    replaceFile(temp, file);
  } finally { try { fs.unlinkSync(temp); } catch {} }
}

function saveRequest(root, stateRoot, entry, request) {
  const current = currentRequest(root, stateRoot, entry);
  if (current?.id === request.id) return isDeepStrictEqual(current, request) ? 202 : 409;
  // Never let a late thumbnail batch (or a second page) overwrite a click
  // between the HTTP acknowledgement and the worker's next poll.
  // A fresh Magpie install may use the empty default options.request ({}).
  if (typeof current?.id === 'string' && current.action !== 'market-thumbs' && idPattern.test(current.id)) {
    let done = false;
    try { done = JSON.parse(fs.readFileSync(path.join(stateRoot,'claims',current.id+'.json'),'utf8')).done === true; } catch {}
    if (!done) return 409;
  }
  writeAtomic(path.join(stateRoot, 'page-command.json'), JSON.stringify({
    root, addedAt: entry.addedAt, legacyId: entry.options?.request?.id || '', request,
  }));
  return 202;
}

function getKey(stateRoot, root, addedAt) {
  const file = path.join(stateRoot, 'page-service.json');
  try {
    const data = JSON.parse(fs.readFileSync(file,'utf8'));
    if (data.root === root && data.addedAt === addedAt && /^[a-f0-9]{64}$/.test(data.key)) return data.key;
  } catch {}
  const key = randomBytes(32).toString('hex');
  writeAtomic(file, JSON.stringify({root, addedAt, key}));
  return key;
}

export function startPageService({ root, stateRoot, registration, port = DEFAULT_PORT, log = () => {} }) {
  const page = path.join(root,'page');
  const info = path.join(page, 'connection.js');
  const active = () => {
    const record = installation(registration, root);
    return record.state === 'active' && !fs.existsSync(path.join(stateRoot,'uninstalled.json')) ? record.entry : null;
  };
  const initial = active();
  if (!initial || !Number.isInteger(port) || port < 1024 || port > 65535) return null;
  const host = '127.0.0.1:' + port;
  let key, retry, closed = false, failures = 0;
  const server = http.createServer({requestTimeout: 10000, headersTimeout: 8000}, async (req,res) => {
    const send = (status, body='', type='application/json') => {
      res.writeHead(status, { 'Content-Type': type === 'image/jpeg' ? type : type + '; charset=utf-8' });
      res.end(body);
    };
    res.setHeader('Cache-Control','no-store');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src blob: data:; connect-src 'self'; base-uri 'none'; form-action 'none'; object-src 'none'");
    const origin = req.headers.origin;
    if (req.headers.host !== host || (origin !== undefined && origin !== 'null' && origin !== 'http://' + host)) return send(403);
    if (origin) res.setHeader('Access-Control-Allow-Origin', origin);
    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Headers','Content-Type, X-Dream-Skin');
      res.setHeader('Access-Control-Allow-Methods','GET, POST');
      res.setHeader('Access-Control-Max-Age','600');
      return send(204);
    }
    const route = req.url.split('?')[0];
    try {
      if (req.method === 'GET' && staticFiles.has(route)) {
        const [name,type] = staticFiles.get(route);
        let body = await fs.promises.readFile(path.join(page,name),'utf8');
        if (name === 'index.html') body = body.replace('_magpie/bridge.js','service-client.js');
        return send(200,body,type);
      }
      if (!key || req.headers['x-dream-skin'] !== key) return send(403);
      if (req.method === 'GET' && route.startsWith('/previews/')) {
        let name;
        try { name = decodeURIComponent(route.slice(10)); } catch { return send(400); }
        if (!/^[^\\/:*?"<>|\x00-\x1f]{1,180}\.jpg$/iu.test(name)) return send(404);
        const file = path.join(page,'previews',name);
        const st = await fs.promises.lstat(file);
        if (!st.isFile() || st.size > 8 * 1024 * 1024) return send(404);
        return send(200,await fs.promises.readFile(file),'image/jpeg');
      }
      if (req.method === 'GET' && route === '/state') {
        const lock = readLock(path.join(stateRoot,'worker.pid'));
        if (!lock || lock.root !== root || !processExists(lock.pid)) return send(503);
        let state;
        try { state = (await fs.promises.readFile(path.join(page,'state.js'),'utf8')).trim(); }
        catch (err) { if (err.code === 'ENOENT') return send(204); throw err; }
        if (!state.startsWith(snapshotPrefix) || !state.endsWith(';')) return send(503);
        return send(200,state.slice(snapshotPrefix.length,-1));
      }
      if (req.method !== 'POST' || route !== '/command') return send(404);
      if (req.headers['content-type']?.split(';')[0] !== 'application/json') return send(415);
      if (Number(req.headers['content-length']) > MAX_BODY) return send(413);
      const chunks = [];
      let length = 0;
      for await (const chunk of req) {
        length += chunk.length;
        if (length > MAX_BODY) return send(413);
        chunks.push(chunk);
      }
      let r;
      try { r = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return send(400); }
      if (!validRequest(r)) return send(400);
      const entry = active();
      const lock = readLock(path.join(stateRoot,'worker.pid'));
      if (!entry || entry.addedAt !== initial.addedAt || lock?.pageService !== 1 || lock.root !== root || !processExists(lock.pid)) return send(503);
      const status = saveRequest(root,stateRoot,entry,r);
      return send(status,JSON.stringify({ok:status === 202}));
    } catch (error) {
      if (!res.headersSent) send(error.code === 'ENOENT' ? 404 : 500);
    }
  });
  const listen = () => {
    if (closed || active()?.addedAt !== initial.addedAt) return;
    server.listen(port,'127.0.0.1');
    server.unref();
  };
  server.on('listening', () => {
    try {
      fs.mkdirSync(stateRoot,{recursive:true});
      key = getKey(stateRoot,root,initial.addedAt);
      writeAtomic(info, 'globalThis.__DREAM_CONNECTION__ = ' + JSON.stringify({port,key}) + ';\n');
      log('page service ready on ' + host);
    } catch (error) {
      log('page service setup failed: ' + error.message);
      server.close();
    }
  });
  server.on('error', err => {
    if (closed) return;
    if (!failures++) log('page service unavailable on ' + host + ': ' + err.code);
    // An old host can be draining calls while its successor is starting.
    // Never advertise a port we failed to acquire.
    if (err.code === 'EADDRINUSE') {
      retry = setTimeout(listen, Math.min(failures * 1000, 12000));
      retry.unref();
    }
  });
  listen();
  return {server, close(){ closed = true; clearTimeout(retry); server.close(); }};
}
