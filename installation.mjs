import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const same = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

// Windows can briefly deny replacement while a reader holds the old file.
// Retry only the atomic rename, never the operation that produced the file.
export function replaceFile(temp, target) {
  for (let delay = 10; ; delay *= 2) {
    try { return fs.renameSync(temp, target); }
    catch (error) {
      if (delay > 80 || !["EBUSY", "EPERM", "EACCES"].includes(error.code)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
    }
  }
}

// The managed package sits beside its registration, even in portable Magpie.
// Do not let a different USERPROFILE in a plugin host select another install.
export function registrationFile(root, env = process.env) {
  if (env.CODEX_DREAM_SKIN_PLUGINS_JSON) return env.CODEX_DREAM_SKIN_PLUGINS_JSON;
  const plugins = path.dirname(path.dirname(root));
  if (same(root, path.join(plugins, "node_modules", "codex-dream-skin")) &&
      path.basename(plugins).toLowerCase() === "plugins") {
    return path.join(path.dirname(plugins), "plugins.json");
  }
  return path.join(env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "magpie", "plugins.json");
}

// Keep the page host and worker in agreement. A development checkout can have
// the very same basename as the GitHub package that Magpie actually serves.
export function installation(config, root) {
  try {
    const doc = JSON.parse(fs.readFileSync(config, "utf8").replace(/^\uFEFF/, ""));
    if (!Array.isArray(doc.plugins)) return { state: "unknown" };
    const roots = doc.plugins.flatMap((entry) => {
      if (typeof entry?.spec !== "string") return [];
      const spec = entry.spec;
      if (/^github:/i.test(spec)) {
        const name = path.basename(spec.split("#")[0]).replace(/\.git$/i, "");
        if (name.toLowerCase() !== "codex-dream-skin") return [];
        return [{ entry, dir: path.join(path.dirname(config), "plugins", "node_modules", name) }];
      }
      return [{ entry, dir: path.resolve(spec) }];
    });
    const own = roots.find(({ dir }) => same(root, dir));
    if (own) return { state: own.entry.off === true ? "disabled" : "active", entry: own.entry };
    const replacement = roots.find(({ dir }) => {
      try { return JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).name === "codex-dream-skin"; }
      catch { return false; }
    });
    return replacement ? { state: "replaced", root: replacement.dir } : { state: "missing" };
  } catch { return { state: "unknown" }; }
}

export function missingTracker(graceMs) {
  let since = null;
  return (state, now = Date.now()) => {
    if (state !== "missing") { since = null; return false; }
    since ??= now;
    return now - since >= graceMs;
  };
}

// Keep a service request across host replacement. Only a new options.request
// (legacy page or CLI) supersedes it, even after old receipts are pruned.
export function currentRequest(root, stateRoot, entry) {
  const legacy = entry.options?.request;
  try {
    const saved = JSON.parse(fs.readFileSync(path.join(stateRoot, "page-command.json"), "utf8"));
    if (saved.root === root && saved.addedAt === entry.addedAt && saved.legacyId === (legacy?.id || "")) {
      return saved.request;
    }
  } catch (error) {
    if (error.code !== "ENOENT") return null;
  }
  return legacy;
}

// Only a confirmed registration following removal may retire a tombstone.
export function prepareInstall(status, stateRoot) {
  if (status.state !== "active") return false;
  const marker = path.join(stateRoot, "uninstalled.json");
  if (!fs.existsSync(marker)) return true;
  try {
    const record = JSON.parse(fs.readFileSync(marker, "utf8"));
    if (!same(record.stateRoot, stateRoot) || !record.id || !record.finished) return false;
    if (record.addedAt && status.entry.addedAt === record.addedAt) return false;
    for (const name of ["deactivate-request.json", "deactivate-ack.json", "uninstalled.json"]) {
      fs.rmSync(path.join(stateRoot, name), { force: true });
    }
    return true;
  } catch { return false; }
}
