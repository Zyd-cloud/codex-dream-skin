// A Windows PowerShell 5.1 child inherits PSModulePath from its parent. When
// the parent is PowerShell 7, that path puts the PowerShell 7 module folders
// first, so 5.1 loads modules that need .NET Core. The plugin hands its
// children a Windows PowerShell module path instead.

import assert from "node:assert";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { applyDesktopModulePath, desktopModulePath } from "../psenv.mjs";

let failures = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`  ok   ${name}`);
  } catch (error) {
    failures += 1;
    console.log(`  FAIL ${name} -- ${error.message}`);
  }
}

console.log("module path test");

const ps7Style = [
  "C:\\Users\\hp\\Documents\\PowerShell\\Modules",
  "C:\\Program Files\\PowerShell\\Modules",
  "C:\\somewhere\\native\\powershell\\Modules",
  "C:\\Users\\hp\\Documents\\WindowsPowerShell\\Modules",
  "C:\\Program Files\\WindowsPowerShell\\Modules",
  "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules",
].join(";");

const env = {
  SystemRoot: "C:\\Windows",
  ProgramFiles: "C:\\Program Files",
  USERPROFILE: "C:\\Users\\hp",
  PSModulePath: ps7Style,
};

check("PowerShell 7 module folders are dropped", () => {
  const result = desktopModulePath(env).split(";");
  assert.ok(!result.some((p) => /[\\/]PowerShell[\\/]Modules$/i.test(p) && !/WindowsPowerShell/i.test(p)),
    result.join(" | "));
  assert.ok(!result.some((p) => /native[\\/]powershell[\\/]Modules$/i.test(p)), result.join(" | "));
});

check("the Windows PowerShell folders are kept", () => {
  const result = desktopModulePath(env).split(";");
  assert.ok(result.includes("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules"));
  assert.ok(result.includes("C:\\Program Files\\WindowsPowerShell\\Modules"));
  assert.ok(result.includes("C:\\Users\\hp\\Documents\\WindowsPowerShell\\Modules"));
});

check("no entry is repeated", () => {
  const result = desktopModulePath(env).split(";");
  assert.equal(new Set(result.map((p) => p.toLowerCase())).size, result.length);
});

check("an empty environment still yields the system folders", () => {
  const result = desktopModulePath({}).split(";");
  assert.ok(result.some((p) => /WindowsPowerShell[\\/]v1\.0[\\/]Modules$/i.test(p)), result.join(" | "));
});

check("a user module folder of its own is kept", () => {
  const result = desktopModulePath({
    ...env,
    PSModulePath: `${path.join("C:", "Users", "hp", "MyModules")};${ps7Style}`,
  }).split(";");
  assert.ok(result.includes(path.join("C:", "Users", "hp", "MyModules")), result.join(" | "));
});

check("applyDesktopModulePath updates the process environment used by children", () => {
  const before = process.env.PSModulePath;
  try {
    process.env.PSModulePath = ps7Style;
    applyDesktopModulePath(process.env);
    const out = spawnSync("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command",
      "[Console]::Out.WriteLine($env:PSModulePath)",
    ], { encoding: "utf8", timeout: 20000, windowsHide: true });
    const value = (out.stdout || "").trim();
    assert.ok(value && !/Documents[\\/]PowerShell[\\/]Modules/i.test(value), value || out.stderr);
    assert.ok(/WindowsPowerShell[\\/]/i.test(value), value || out.stderr);
  } finally {
    if (before === undefined) delete process.env.PSModulePath;
    else process.env.PSModulePath = before;
  }
});

console.log(failures === 0 ? "  all checks passed" : `  ${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);

