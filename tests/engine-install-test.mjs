// The market install unpacks a zip. It used to do that with Expand-Archive,
// which unpacks differently depending on which Microsoft.PowerShell.Archive
// module the process happens to load. When a PowerShell 7 module folder came
// first on the module path, Windows PowerShell 5.1 loaded the PowerShell 7
// build, and every install failed with:
//
//   cannot find an overload for "ExtractToDirectory" and the argument count: "3"
//
// The test puts a deliberately broken archive module in front of the module
// path -- one that fails the same way -- and checks that installing a theme
// still works. It also checks that a package cannot write outside the folder
// it was unpacked into.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PLUGIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const CONTROL = path.join(PLUGIN, "engine", "scripts", "control-dream-skin.ps1");
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), "dreamskin-install-"));
const STATE = path.join(WORK, "state");
const MODULES = path.join(WORK, "modules");
const SAMPLE_IMAGE = path.join(PLUGIN, "themes", "b-5", "image.jpg");

let failures = 0;
function check(name, condition, detail = "") {
  if (condition) {
    console.log(`  ok   ${name}`);
  } else {
    failures += 1;
    console.log(`  FAIL ${name}${detail ? ` -- ${detail}` : ""}`);
  }
}

function makeModule() {
  const dir = path.join(MODULES, "Microsoft.PowerShell.Archive");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "Microsoft.PowerShell.Archive.psd1"), [
    "@{",
    "  RootModule = 'Microsoft.PowerShell.Archive.psm1'",
    "  ModuleVersion = '1.2.7'",
    "  GUID = '11111111-2222-3333-4444-555555555555'",
    "  PowerShellVersion = '3.0'",
    "}",
    "",
  ].join("\n"), "utf8");
  // The PowerShell 7 module unpacks through a three-argument overload that
  // .NET Framework does not have. Reproduce exactly that failure.
  fs.writeFileSync(path.join(dir, "Microsoft.PowerShell.Archive.psm1"), [
    "function Expand-Archive {",
    "  [CmdletBinding()]",
    "  param(",
    "    [Parameter(Mandatory = $true)][string]$LiteralPath,",
    "    [Parameter(Mandatory = $true)][string]$DestinationPath,",
    "    [switch]$Force",
    "  )",
    "  Add-Type -AssemblyName System.IO.Compression.FileSystem",
    "  $archive = [System.IO.Compression.ZipFile]::OpenRead($LiteralPath)",
    "  try {",
    "    [System.IO.Compression.ZipFileExtensions]::ExtractToDirectory($archive, $DestinationPath, $true)",
    "  } finally {",
    "    $archive.Dispose()",
    "  }",
    "}",
    "Export-ModuleMember -Function Expand-Archive",
    "",
  ].join("\n"), "utf8");
  return MODULES;
}

function psQuote(value) {
  return value.replace(/'/g, "''");
}

function makeThemeZip(target, extra = null) {
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, "theme.json"), JSON.stringify({
    schemaVersion: 1,
    id: "zip-test",
    name: "Zip Test",
    appearance: "dark",
    image: "image.jpg",
    art: { taskMode: "ambient", safeArea: "none", focusX: 0.5, focusY: 0.5 },
    colors: { background: "#101014", panel: "#181820", accent: "#4f8cff", text: "#f2f4f8", line: "#2a2a33" },
  }), "utf8");
  // A real image: the engine checks that the file really is one.
  fs.copyFileSync(SAMPLE_IMAGE, path.join(target, "image.jpg"));
  if (extra) extra(target);
  const zip = path.join(WORK, `theme-${Math.random().toString(36).slice(2)}.zip`);
  // Compress-Archive is a cmdlet too, so build the zip with .NET.
  const ps = [
    "Add-Type -AssemblyName System.IO.Compression.FileSystem",
    `$zip = [System.IO.Compression.ZipFile]::Open('${psQuote(zip)}', 'Create')`,
    "try {",
    `  Get-ChildItem -LiteralPath '${psQuote(target)}' -Recurse -File | ForEach-Object {`,
    `    $name = $_.FullName.Substring('${psQuote(target)}'.Length).TrimStart('\\').Replace('\\', '/')`,
    "    [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $_.FullName, $name, 'Optimal') | Out-Null",
    "  }",
    "} finally { $zip.Dispose() }",
  ].join("\r\n");
  const out = spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", ps],
    { encoding: "utf8", timeout: 60000, windowsHide: true });
  if (out.status !== 0) throw new Error(`zip build failed: ${out.stderr || out.stdout}`);
  return zip;
}

function makeEscapeZip(target) {
  const zip = path.join(WORK, `escape-${Math.random().toString(36).slice(2)}.zip`);
  const ps = [
    "Add-Type -AssemblyName System.IO.Compression.FileSystem",
    `$zip = [System.IO.Compression.ZipFile]::Open('${psQuote(zip)}', 'Create')`,
    "try {",
    "  $entry = $zip.CreateEntry('../outside.txt')",
    "  $writer = New-Object System.IO.StreamWriter($entry.Open())",
    "  try { $writer.Write('escaped') } finally { $writer.Dispose() }",
    `  $entry2 = $zip.CreateEntry('${psQuote(path.basename(target) + "/theme.json")}')`,
    "  $writer2 = New-Object System.IO.StreamWriter($entry2.Open())",
    "  try { $writer2.Write('{}') } finally { $writer2.Dispose() }",
    "} finally { $zip.Dispose() }",
  ].join("\r\n");
  const out = spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", ps],
    { encoding: "utf8", timeout: 60000, windowsHide: true });
  if (out.status !== 0) throw new Error(`escape zip build failed: ${out.stderr || out.stdout}`);
  return zip;
}

function install(zip, themeId, modulePath) {
  const out = spawnSync("powershell.exe", [
    "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", CONTROL,
    "-Action", "install",
    "-ThemeId", themeId,
    "-SourceZip", zip,
    "-StateRoot", STATE,
  ], {
    encoding: "utf8",
    timeout: 120000,
    windowsHide: true,
    env: modulePath ? { ...process.env, PSModulePath: modulePath } : process.env,
  });
  const line = (out.stdout || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop() || "";
  let parsed = null;
  try { parsed = JSON.parse(line); } catch {}
  return { parsed, stdout: out.stdout, stderr: out.stderr, status: out.status };
}

console.log("engine install test");

// 1. A broken archive module sits in front of the module path. The install
//    must still work, because the engine no longer uses Expand-Archive.
const poison = makeModule();
const zip = makeThemeZip(path.join(WORK, "src", "zip-test"));
const broken = install(zip, "zip-test", `${poison};${process.env.PSModulePath || ""}`);
check("install succeeds with a broken archive module first on the module path",
  broken.parsed?.ok === true, broken.parsed?.error || broken.stderr || "no result");
check("the theme landed in the library",
  fs.existsSync(path.join(STATE, "themes", "zip-test", "theme.json")));

// 2. The same install without the poisoned path still works.
const zip2 = makeThemeZip(path.join(WORK, "src", "zip-plain"));
const plain = install(zip2, "zip-plain", null);
check("install succeeds on a clean module path", plain.parsed?.ok === true,
  plain.parsed?.error || plain.stderr || "no result");

// 3. A package must not be able to write outside the folder it is unpacked
//    into. The entry name below tries to climb out with "..".
const escapeTarget = path.join(WORK, "outside.txt");
const zip3 = makeEscapeZip(path.join(WORK, "src", "zip-evil"));
const evil = install(zip3, "zip-evil", `${poison};${process.env.PSModulePath || ""}`);
check("a package that climbs out of the target folder is refused",
  evil.parsed?.ok !== true, evil.parsed?.error || "the install was accepted");
check("nothing was written outside the target folder",
  !fs.existsSync(escapeTarget));

fs.rmSync(WORK, { recursive: true, force: true });
console.log(failures === 0 ? "  all checks passed" : `  ${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);

