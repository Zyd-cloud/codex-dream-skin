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

import { crc32, deflateRawSync } from "node:zlib";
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

function install(zip, themeId, modulePath, source = "-SourceZip") {
  const out = spawnSync("powershell.exe", [
    "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", CONTROL,
    "-Action", "install",
    "-ThemeId", themeId,
    source, zip,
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

// 4. Theme ids arrive from page requests and from market metadata. They are
//    never allowed to address a folder outside the saved-theme library.
const outsideThemes = path.join(STATE, "outside-themes");
const badId = install(zip2, "..\\outside-themes", null);
check("an install id that climbs out of the theme library is refused",
  badId.parsed?.ok !== true, badId.parsed?.error || "the install was accepted");
check("the refused id did not create a folder outside themes",
  !fs.existsSync(outsideThemes));

// Add central-directory entries to a valid theme so an accepted package would
// otherwise install. Reuse the compressed bytes for the aggregate limit case.
function withExtraEntries(entries) {
  const original = fs.readFileSync(zip);
  const end = Buffer.from(original.subarray(-22));
  const offset = end.readUInt32LE(16);
  const files = [original.subarray(0, offset)];
  const directory = [original.subarray(offset, -22)];
  let pos = offset;
  const cache = new Map();
  for (const [name, length = 0, attrs = 0] of entries) {
    const key = Buffer.from(name);
    if (!cache.has(length)) {
      const data = Buffer.alloc(length);
      cache.set(length, { bytes: deflateRawSync(data), checksum: crc32(data) });
    }
    const {bytes, checksum} = cache.get(length);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(bytes.length, 18);
    local.writeUInt32LE(length, 22);
    local.writeUInt16LE(key.length, 26);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50);
    record.writeUInt16LE(0x0314, 4);
    local.copy(record, 6, 4);
    record.writeUInt32LE(attrs, 38);
    record.writeUInt32LE(pos, 42);
    directory.push(record, key);
    files.push(local, key, bytes);
    pos += local.length + key.length + bytes.length;
  }
  const index = Buffer.concat(directory);
  const count = end.readUInt16LE(8) + entries.length;
  end.writeUInt16LE(count, 8);
  end.writeUInt16LE(count, 10);
  end.writeUInt32LE(index.length, 12);
  end.writeUInt32LE(pos, 16);
  const target = path.join(WORK, 'large.zip');
  fs.writeFileSync(target, Buffer.concat([...files, index, end]));
  return target;
}
const MiB = 1024 * 1024;
for (const [name, entries, pattern] of [
  ['count', Array.from({length:2048}, (_,n) => ['extra'+n]), /Too many/],
  ['single', [['large', 64*MiB+1]], /size limit/],
  ['aggregate', [['one',64*MiB],['two',64*MiB]], /size limit/],
  ['collision', [['THEME.JSON']], /Duplicate/],
  ['link', [['link',0,0xa1ff0000]], /links/],
  ['reparse', [['link',0,1024]], /links/],
]) {
  const result = install(withExtraEntries(entries), name);
  check('refused ' + name, result.parsed?.ok === false && pattern.test(result.parsed.error), result.stdout);
}
const folder = path.join(WORK, 'src', 'zip-test');
const dirResult = install(folder, 'local-import', null, '-SourceDir');
check('directory imports are usable by their new library id', dirResult.parsed?.ok &&
  JSON.parse(fs.readFileSync(path.join(STATE, 'themes/local-import/theme.json'), 'utf8')).id === 'local-import', dirResult.stdout);
const junction = path.join(folder, 'redirect');
fs.symlinkSync(path.join(STATE, 'themes'), junction, 'junction');
try {
  const refused = install(folder, 'linked', null, '-SourceDir');
  check('directory imports reject junctions', refused.parsed?.ok === false && /links/.test(refused.parsed.error), refused.stdout);
} finally { fs.unlinkSync(junction); }
check('no staging folders or partial installs remain', !fs.readdirSync(STATE).some(name => name.startsWith('.import-')) &&
  fs.readdirSync(path.join(STATE, 'themes')).length === 3);
fs.rmSync(WORK, { recursive: true, force: true });
console.log(failures === 0 ? "  all checks passed" : `  ${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);

