// Loaded in place of Magpie's bridge only on the plugin's page service.
// The fragment survives refresh but never reaches the server in a URL.
(() => {
  const key = location.hash.slice(1);
  const root = new URL("./", location.href);
  const web = root.pathname.endsWith("/_magpie/service/");
  const reopen = "请从 Magpie 重新打开梦境皮肤。";
  const offline = "暂时无法连接主题服务，正在重试。若仍未恢复，" + reopen;
  let nextWarm = 0;

  // A request to the Web proxy's root also starts a stopped plugin host.
  // It is only a GET of the HTML, never a replay of a failed operation.
  function warm() {
    if (!web || Date.now() < nextWarm) return;
    nextWarm = Date.now() + 10000;
    fetch(new URL("?warm=" + Date.now(), root), {
      mode: "no-cors", credentials: "omit",
      cache: "no-store", referrerPolicy: "no-referrer", signal: AbortSignal.timeout(9000),
    }).catch(() => {});
  }

  async function request(path, body) {
    if (!/^[0-9a-f]{64}$/.test(key)) throw new Error("主题服务连接已失效，" + reopen);
    const headers = { "X-Dream-Skin": key };
    if (body) headers["Content-Type"] = "application/json";
    let response;
    try {
      response = await fetch(new URL(path, root), {
        headers, method: body ? "POST" : "GET", body: body && JSON.stringify(body),
        credentials: "omit", redirect: "error", cache: "no-store",
        referrerPolicy: "no-referrer", signal: AbortSignal.timeout(8000),
      });
    } catch {
      warm();
      throw new Error(offline);
    }
    switch (response.status) {
      case 401: case 403: throw new Error("主题服务连接已失效，" + reopen);
      case 409: throw new Error("另一项操作正在进行，请稍后再试。");
      case 503:
        warm();
        throw new Error("主题服务尚未就绪，请稍后再试。");
      case 502: case 504:
        warm();
        throw new Error(offline);
    }
    if (!response.ok) throw new Error("主题服务请求失败（" + response.status + "），" + reopen);
    return response;
  }

  async function state() {
    const response = await request("state");
    if (response.status === 204) return null;
    const data = await response.json().catch(() => null);
    if (!data?.state) throw new Error("暂时无法读取主题状态，正在重试。");
    return data;
  }

  async function command(value) {
    const response = await request("command", value);
    const receipt = await response.json().catch(() => null);
    if (response.status !== 202 || receipt?.ok !== true) {
      throw new Error("未收到操作确认，请先检查当前主题。");
    }
    return true;
  }

  // Cache the promise as well as its result. The grid can be rebuilt while
  // a preview is still loading, and two cards can name the same file.
  const previews = new Map();
  function loadImage(img) {
    const name = img.dataset.preview;
    if (!img.isConnected || img.src) return;
    if (!previews.has(name)) {
      const promise = request("previews/" + encodeURIComponent(name))
        .then(response => response.blob()).then(blob => URL.createObjectURL(blob));
      previews.set(name, promise);
    }
    const promise = previews.get(name);
    promise.then(url => {
      if (img.isConnected && previews.get(name) === promise) img.src = url;
    }, () => {
      if (previews.get(name) === promise) previews.delete(name);
      img.hidden = true;
      img.parentElement?.classList.add("none");
    });
  }

  const observer = new IntersectionObserver(entries => {
    for (const { target, isIntersecting } of entries) {
      if (!isIntersecting) continue;
      observer.unobserve(target);
      loadImage(target);
    }
  }, { rootMargin: "250px" });

  function preview(img, name) {
    if (typeof name === "string" && /^[^/\\?#]+\.(?:jpe?g|png|webp)$/i.test(name)) {
      img.dataset.preview = name;
    }
  }

  function trimPreviews(clear = false) {
    observer.disconnect();
    const used = new Set();
    if (!clear) {
      for (const img of document.querySelectorAll("img[data-preview]")) {
        used.add(img.dataset.preview);
        if (!img.src) observer.observe(img);
      }
    }
    for (const [name, promise] of previews) {
      if (used.has(name)) continue;
      previews.delete(name);
      promise.then(url => URL.revokeObjectURL(url), () => {});
    }
  }
  addEventListener("pagehide", event => { if (!event.persisted) trimPreviews(true); });

  globalThis.__DREAM_SERVICE__ = Object.freeze({ state, command, preview, trimPreviews });
})();
