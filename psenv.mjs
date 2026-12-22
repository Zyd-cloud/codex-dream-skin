// A Windows PowerShell 5.1 process inherits PSModulePath from whoever started
// it. When that parent is PowerShell 7 -- the Codex runtime ships one, and so
// does every PowerShell 7 install -- the inherited path points at the
// PowerShell 7 module folders first, so 5.1 loads PowerShell 7 modules such as
// Microsoft.PowerShell.Archive 1.2.7. That build unpacks a zip through a
// three-argument ZipFileExtensions.ExtractToDirectory that .NET Framework does
// not have, so every unzip in the engine died with "cannot find an overload
// for ExtractToDirectory and the argument count 3" and installing a theme
// from the market failed.
//
// Handing the child a Windows-PowerShell-only module path removes the whole
// class of failures, whatever the parent process happened to be. The engine
// no longer depends on Expand-Archive either; this is the second line of
// defence.

import os from "node:os";
import path from "node:path";
import fs from "node:fs";

/**
 * True for a folder that holds PowerShell 7 modules. Those must never be on a
 * Windows PowerShell module path: the 7.x modules call into .NET Core and
 * break as soon as a Windows PowerShell process loads them.
 */
function isPowerShell7ModuleFolder(entry) {
  const normalized = entry.replace(/\//g, "\\").replace(/\\+$/, "");
  if (/windowspowershell/i.test(normalized)) return false;
  if (/(^|\\)powershell[\\/]modules$/i.test(normalized)) return true;
  // A folder that ships the PowerShell 7 module set is just as dangerous,
  // whatever it is called.
  try {
    return fs.readdirSync(normalized).some((name) => /^Microsoft\.PowerShell\./i.test(name));
  } catch {
    return false;
  }
}

/**
 * The module path a Windows PowerShell 5.1 process should use: its own folders
 * plus any user folder that is already a Windows PowerShell one. PowerShell 7
 * folders are dropped on purpose.
 */
export function desktopModulePath(env = process.env) {
  const systemRoot = env.SystemRoot || "C:\\Windows";
  const programFiles = env.ProgramFiles || env.ProgramW6432 || "C:\\Program Files";
  const home = env.USERPROFILE || os.homedir();

  const candidates = [
    path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "Modules"),
    path.join(programFiles, "WindowsPowerShell", "Modules"),
    path.join(home, "Documents", "WindowsPowerShell", "Modules"),
  ];

  // Keep the user module folders that are already Windows PowerShell ones;
  // only the PowerShell 7 folders have to go.
  const inherited = String(env.PSModulePath || "")
    .split(";")
    .map((entry) => entry.trim())
    .filter((entry) => entry && !isPowerShell7ModuleFolder(entry));

  const seen = new Set();
  return [...candidates, ...inherited]
    .filter((entry) => {
      const key = entry.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .join(";");
}

/**
 * Point this process (and therefore every PowerShell it starts) at the
 * Windows PowerShell module folders.
 */
export function applyDesktopModulePath(env = process.env) {
  try {
    env.PSModulePath = desktopModulePath(env);
  } catch {
    // A locked-down environment is not a reason to refuse to work.
  }
  return env.PSModulePath;
}

