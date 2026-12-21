// Verifies the page polls fast after a click instead of waiting out the idle
// 2 s cadence. The bridge records the moment options.set is called (t0). A Node
// watcher sees that and, 500 ms later, writes state.js with the new active
// theme -- simulating a worker that answered quickly. The test measures how
// long the page takes to notice. With the old fixed 2 s poll the worst case was
// ~2 s+; with fast polling it should be well under 1.5 s.

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PLUGIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const EDGE = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), "dreamskin-fastpoll-"));
const PORT = 9425;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function stateWith(active, rev, reqId) {
  return {
    rev, id: reqId || "", ok: true, message: `已切换到 ${active}`, error: "",
    state: {
      paused: false, active, codexRunning: true, cdpUp: true,
      injector: { count: 1, fresh: true }, market: [],
      themes: [
        { id: "aaa", name: "主题 A", appearance: "dark", taskMode: "full", safeArea: "none", focusX: 0.5, focusY: 0.5, preview: "", colors: {} },
        { id: "bbb", name: "主题 B", appearance: "dark", taskMode: "ambient", safeArea: "none", focusX: 0.5, focusY: 0.5, preview: "", colors: {} },
      ],
    },
  };
}
function writeState(payload) {
  fs.writeFileSync(path.join(WORK, "state.js"),
    `globalThis.__DREAM_SKIN_STATE__ = ${JSON.stringify(payload)};\n`, "utf8");
}
function stage() {
  fs.cpSync(path.join(PLUGIN, "page"), WORK, { recursive: true });
  fs.rmSync(path.join(WORK, "state.js"), { force: true });
  fs.mkdirSync(path.join(WORK, "_magpie"), { recursive: true });
  fs.writeFileSync(path.join(WORK, "_magpie", "bridge.js"), `
    window.__SET_AT = 0;
    window.__REQ_ID = "";
    window.magpie = {
      ready: Promise.resolve({ dark: true, lang: "zh", tokens: {} }),
      theme: { dark: true, lang: "zh", tokens: {} },
      onTheme() {}, context: {}, onAction() {},
      options: {
        get: async () => ({ request: {} }),
        set: async (o) => { window.__SET_AT = Date.now(); window.__REQ_ID = (o.request && o.request.id) || ""; return o; },
      },
      read: async () => ({}),
    };
  `, "utf8");
  writeState(stateWith("aaa", 1));
}

async function connect(url) {
  const ws = new WebSocket(url);
  let next = 0;
  const waiting = new Map();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); }
  };
  await new Promise((r) => { ws.onopen = r; });
  return (method, params) => new Promise((r) => {
    const id = ++next;
    waiting.set(id, r);
    ws.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(send, expression) {
  const res = await send("Runtime.evaluate", {
    expression: `JSON.stringify(${expression})`, returnByValue: true, awaitPromise: true,
  });
  const v = res.result?.result?.value;
  return v ? JSON.parse(v) : null;
}

let rev = 2;
stage();
const edge = spawn(EDGE, [
  "--headless=new", `--remote-debugging-port=${PORT}`,
  `--user-data-dir=${path.join(WORK, "profile")}`,
  "--no-first-run", "--disable-gpu",
  `file:///${path.join(WORK, "index.html").replace(/\\/g, "/")}`,
], { stdio: "ignore", windowsHide: true });

let failures = 0;
const check = (label, ok, extra = "") => {
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}${extra ? "  " + extra : ""}`);
  if (!ok) failures += 1;
};

try {
  let page = null;
  for (let i = 0; i < 40 && !page; i += 1) {
    await sleep(300);
    try {
      page = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json())
        .find((t) => t.type === "page" && t.webSocketDebuggerUrl);
    } catch {}
  }
  if (!page) throw new Error("headless Edge never opened a page");
  const send = await connect(page.webSocketDebuggerUrl);
  await send("Runtime.enable", {});
  await sleep(900);

  const cards = await evaluate(send, `document.querySelectorAll('#themes .card').length`);
  check("two theme cards rendered", cards === 2, `got ${cards}`);

  // Click the second card's pick button (records t0 in the bridge).
  await evaluate(send, `(function(){ document.querySelectorAll('#themes .card .pick')[1].click(); return true; })()`);

  // Wait for t0 to be registered, then simulate a worker reply 500 ms later by
  // writing state.js from the Node side. The page's cache-busted script reload
  // will pick it up.
  let t0 = 0;
  for (let i = 0; i < 40 && !t0; i += 1) {
    await sleep(25);
    t0 = await evaluate(send, `window.__SET_AT`);
  }
  check("click reached the bridge", t0 > 0, `t0=${t0}`);
  const reqId = await evaluate(send, `window.__REQ_ID`);
  const publishIn = setTimeout(() => { writeState(stateWith("bbb", rev++, reqId)); }, 500);

  // Poll until the second card reads 使用中 and capture when it first appeared.
  let landedDelay = -1;
  for (let i = 0; i < 60; i += 1) {
    await sleep(40);
    const pick = await evaluate(send, `document.querySelectorAll('#themes .card .pick')[1].textContent.trim()`);
    if (pick.includes("使用中")) { landedDelay = Date.now() - (t0 + 500); break; }
  }
  clearTimeout(publishIn);

  // From publish to visible should be one fast-poll tick (~300 ms), well under
  // the old worst case of 2 s.
  check("published state noticed in < 1000ms", landedDelay >= 0 && landedDelay < 1000, `post-publish delay=${landedDelay}ms`);
} catch (error) {
  console.log("ERROR:", error.message);
  failures += 1;
} finally {
  try { edge.kill("SIGKILL"); } catch {}
  try { fs.rmSync(WORK, { recursive: true, force: true }); } catch {}
}
console.log(failures === 0 ? "ALL PASS" : `${failures} FAILURE(S)`);
process.exit(failures ? 1 : 0);
