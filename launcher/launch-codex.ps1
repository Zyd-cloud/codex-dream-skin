# Codex launcher.
#
# Modes:
#   native  - start Codex exactly as the Start menu does, no extra flags.
#             Used to isolate whether Codex itself objects to the debugging port.
#   skin    - start Codex with --remote-debugging-port so the Dream Skin injector
#             can attach. This is the normal mode.
#
# The mode is chosen by the presence of a `native.flag` file next to this script,
# so switching needs no edit and no shortcut change.
#
# Why the wait-for-exit loop: Codex is a Chromium/Electron app holding an
# exclusive lock on its user-data-dir. Closing it and immediately starting it
# again made the new instance lose that race and exit within seconds with no
# error at all -- no crash dump, no Windows event, and Sentry reporting
# "status: ok, errors: 0". That is the "closes and never comes back" report.
# Waiting for every ChatGPT.exe to disappear first removes the race.

param(
  # The CDP port the skin's injector will look for. Bootstrap and the supervisor
  # pass the plugin's own value; the default matches it for a manual run.
  [int]$Port = 9335,
  # Force CDP mode even when a local native.flag exists (used by the supervisor
  # and manual resume, which specifically need the debugging endpoint).
  [switch]$Cdp,
  # Codex stays alive in the system tray on WM_CLOSE, so a long graceful wait
  # never finishes and only delays recovery. Give it a short window to exit on
  # its own before force-closing the remaining package processes.
  [int]$GraceSeconds = 8
)

$ErrorActionPreference = 'Stop'

# Started from the shortcut there is no -Port on the command line, so take it
# from the settings file bootstrap wrote. That keeps the port defined in one
# place while still letting the supervisor override it explicitly.
if (-not $PSBoundParameters.ContainsKey('Port')) {
  try {
    $settingsPath = Join-Path $PSScriptRoot 'settings.json'
    if (Test-Path -LiteralPath $settingsPath -PathType Leaf) {
      $settings = Get-Content -LiteralPath $settingsPath -Raw -Encoding UTF8 | ConvertFrom-Json
      if ($settings.port) { $Port = [int]$settings.port }
    }
  } catch {}
}

$nativeFlag = Join-Path $PSScriptRoot 'native.flag'
$native = (Test-Path -LiteralPath $nativeFlag -PathType Leaf) -and -not $Cdp
$launchLog = Join-Path $PSScriptRoot 'launch.log'

function Write-LaunchLog {
  param([string]$Message)
  try {
    $stamp = (Get-Date).ToString('o')
    Add-Content -LiteralPath $launchLog -Value "$stamp $Message" -ErrorAction Stop
  } catch {}
}

# Wait until no ChatGPT.exe is left. A Chromium app can take a few seconds to
# release its profile lock, and starting inside that window is what failed.
#
# A Codex that already has a visible window is only left alone if it is the one
# we need: running WITH our CDP port. Raising a plain Codex (started from the
# Start menu, no --remote-debugging-port) and stopping here left the skin
# permanently unattached -- there is no endpoint for the injector to connect
# to. In that case we close the plain Codex first and start a CDP-enabled one.
Add-Type -Namespace Win32Window -Name Api -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
'@ -ErrorAction SilentlyContinue

function Get-CodexPackageProcesses {
  # ChatGPT Desktop may have the same executable name. Only the Store Codex
  # package owns the window this launcher is allowed to ask to close.
  Get-Process -Name 'ChatGPT' -ErrorAction SilentlyContinue | Where-Object {
    $_.Path -match '\\WindowsApps\\OpenAI\.Codex_[^\\]+\\app\\ChatGPT\.exe$'
  }
}

function Get-CodexMainWindow {
  Get-CodexPackageProcesses | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
}

# A Store Codex instance can keep one or more ChatGPT.exe children alive after
# its main window accepted WM_CLOSE. The old launcher treated those children
# as a reason to abandon recovery forever. Keep the force-close operation
# narrowly scoped to the installed OpenAI.Codex package and verify the process
# identity again immediately before terminating it.
function Stop-CodexPackageProcesses {
  param(
    [object[]]$Processes,
    [string]$Reason = 'CDP recovery'
  )
  $stopped = 0
  foreach ($candidate in @($Processes)) {
    $processId = 0
    try { $processId = [int]$candidate.Id } catch { try { $processId = [int]$candidate.ProcessId } catch {} }
    if ($processId -le 0) { continue }
    $current = Get-CimInstance Win32_Process -Filter "ProcessId = $processId" -ErrorAction SilentlyContinue
    if (-not $current -or $current.ExecutablePath -notmatch '\\WindowsApps\\OpenAI\.Codex_[^\\]+\\app\\ChatGPT\.exe$') { continue }
    $handle = Get-Process -Id $processId -ErrorAction SilentlyContinue
    if (-not $handle) { continue }
    try {
      Write-LaunchLog "force-closing Codex pid $processId ($Reason)"
      $handle.Kill()
      $handle.WaitForExit(5000) | Out-Null
      if ($handle.HasExited) { $stopped += 1 }
    } catch {
      Write-LaunchLog ("could not force-close Codex pid " + $processId + ": " + $_.Exception.Message)
    } finally {
      $handle.Dispose()
    }
  }
  return $stopped
}

function Wait-CodexPackageProcessesGone {
  param([int]$Seconds = 12)
  $deadline = (Get-Date).AddSeconds($Seconds)
  do {
    $remaining = @(Get-CodexPackageProcesses)
    if (-not $remaining) { return $true }
    # An external launcher can replace a process while the old one exits. Keep
    # recovery bounded, but clean each replacement that still belongs to the
    # Codex package instead of mistaking it for a successful restart.
    Stop-CodexPackageProcesses -Processes $remaining -Reason 'waiting for Codex to release its profile lock' | Out-Null
    Start-Sleep -Milliseconds 350
  } while ((Get-Date) -lt $deadline)
  return (@(Get-CodexPackageProcesses).Count -eq 0)
}

function Get-CodexPortOwnerPid {
  try {
    $listeners = @(Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue)
    foreach ($listener in $listeners) {
      $proc = Get-CimInstance Win32_Process -Filter "ProcessId = $([int]$listener.OwningProcess)" -ErrorAction SilentlyContinue
      if ($proc -and $proc.ExecutablePath -match '\\WindowsApps\\OpenAI\.Codex_[^\\]+\\app\\ChatGPT\.exe$') { return [int]$proc.ProcessId }
    }
  } catch {}
  return 0
}

function Test-CodexCdpEndpoint {
  try {
    $response = Invoke-WebRequest "http://127.0.0.1:$Port/json/version" -TimeoutSec 2 -UseBasicParsing
    $json = $response.Content | ConvertFrom-Json
    return [bool]($json.webSocketDebuggerUrl -match "/devtools/browser/[A-Za-z0-9._-]{1,200}$")
  } catch { return $false }
}

$closingCodex = $false
$existingWindow = Get-CodexMainWindow
$portOwnerPid = Get-CodexPortOwnerPid
$removedFlag = Test-Path -LiteralPath (Join-Path $PSScriptRoot 'uninstalled.json') -PathType Leaf
if ($portOwnerPid -gt 0 -or (Test-CodexCdpEndpoint)) {
  if ($existingWindow -and -not $env:CODEX_DREAM_SKIN_WORKER) {
    [Win32Window.Api]::ShowWindow($existingWindow.MainWindowHandle, 9) | Out-Null
    [Win32Window.Api]::SetForegroundWindow($existingWindow.MainWindowHandle) | Out-Null
  }
  Write-LaunchLog "Codex already running with CDP on $Port"
  exit 0
}
if ($removedFlag) {
  Write-LaunchLog "plugin is uninstalled; leaving Codex alone"
  exit 0
}
if ($native) {
  Write-LaunchLog "native.flag is set; not relaunching for CDP"
  exit 0
}
$anyCodex = @(Get-CodexPackageProcesses).Count -gt 0
if ($anyCodex) {
  $closingCodex = $true
  if ($existingWindow) {
    Write-LaunchLog "Codex is running without CDP; closing it to relaunch with debugging on $Port"
    try { $existingWindow.CloseMainWindow() | Out-Null } catch {}
  } else {
    Write-LaunchLog "Codex is running without a visible window or CDP; relaunching with debugging on $Port"
  }
}

# Give a graceful close a short window to finish; Codex's close-to-tray
# behaviour means it often only hides the window, and we then force-close.
$waitSeconds = if ($closingCodex) { [math]::Max(0, $GraceSeconds) } else { [math]::Min([math]::Max(0, $GraceSeconds), 8) }
$waitStart = Get-Date
$deadline = $waitStart.AddSeconds($waitSeconds)
$loggedWait = $false
while ((Get-Date) -lt $deadline) {
  if (-not (Get-CodexPackageProcesses)) { break }
  if (-not $loggedWait) {
    Write-LaunchLog 'Waiting for the existing Codex instance to close'
    $loggedWait = $true
  }
  Start-Sleep -Milliseconds 400
}
if (Get-CodexPackageProcesses) {
  $remaining = @(Get-CodexPackageProcesses)
  $ids = ($remaining | ForEach-Object { $_.Id }) -join ','
  Write-LaunchLog ("Codex did not close gracefully within " + $waitSeconds + "s (pid " + $ids + "); forcing a bounded CDP recovery")
  Stop-CodexPackageProcesses -Processes $remaining -Reason 'graceful close timed out' | Out-Null
  if (-not (Wait-CodexPackageProcessesGone -Seconds 12)) {
    $still = @(Get-CodexPackageProcesses)
    $stillIds = ($still | ForEach-Object { $_.Id }) -join ','
    Write-LaunchLog "Codex still running after bounded force-close (pid $stillIds); cannot start CDP safely"
    exit 2
  }
}

$exe = $null
try {
  $package = Get-AppxPackage -Name 'OpenAI.Codex' -ErrorAction Stop |
    Sort-Object Version -Descending |
    Select-Object -First 1
  if ($package -and $package.InstallLocation) {
    $candidate = Join-Path $package.InstallLocation 'app\ChatGPT.exe'
    if (Test-Path -LiteralPath $candidate -PathType Leaf) { $exe = $candidate }
  }
} catch {}

if (-not $exe) {
  try {
    $resolved = Resolve-Path 'C:\Program Files\WindowsApps\OpenAI.Codex_*\app\ChatGPT.exe' -ErrorAction Stop
    $exe = $resolved.Path
  } catch {}
}

if (-not $exe) {
  # Log only, never a MessageBox: this launcher is called by the background
  # supervisor on a timer, and a modal dialog would interrupt the user with no
  # way for them to act on it (they did not click anything). The log is where
  # this belongs.
  Write-LaunchLog "Codex executable not found"
  exit 1
}

# Codex must be started through its package identity, not by running the exe.
#
# The difference is visible on the taskbar: a package activation carries an
# AppUserModelID, so Windows draws the app's registered logo -- the white knot
# the tray uses. Running ChatGPT.exe directly produces a bare process, and the
# taskbar falls back to the icon embedded in the executable, which is the
# beveled blue badge. Same app, two different icons, purely from how it started.
$activationTypeReady = $false
try {
  if (-not ('CodexPackageActivation' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
[ComImport, Guid("2e941141-7f97-4756-ba1d-9decde894a3d"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IApplicationActivationManager {
  int ActivateApplication([In] string appUserModelId, [In] string arguments, [In] int options, [Out] out uint processId);
  int ActivateForFile([In] string appUserModelId, [In] IntPtr itemArray, [In] string verb, [Out] out uint processId);
  int ActivateForProtocol([In] string appUserModelId, [In] IntPtr itemArray, [Out] out uint processId);
}
public class CodexPackageActivation {
  public static uint Activate(string appUserModelId, string arguments) {
    var t = Type.GetTypeFromCLSID(new Guid("45BA127D-10A8-46EA-8AB7-56EA9078943C"));
    var mgr = (IApplicationActivationManager)System.Activator.CreateInstance(t);
    uint processId;
    int hr = mgr.ActivateApplication(appUserModelId, arguments ?? "", 0, out processId);
    if (hr < 0) Marshal.ThrowExceptionForHR(hr);
    return processId;
  }
}
'@ -ErrorAction Stop
  }
  $activationTypeReady = $true
} catch {
  Write-LaunchLog "package activation helper unavailable: $($_.Exception.Message)"
}

$appUserModelId = $null
try {
  $family = $package.PackageFamilyName
  $applicationId = 'App'
  $manifestPath = Join-Path $package.InstallLocation 'AppxManifest.xml'
  if (Test-Path -LiteralPath $manifestPath -PathType Leaf) {
    [xml]$manifest = Get-Content -LiteralPath $manifestPath -Raw
    $entry = $manifest.Package.Applications.Application |
      Where-Object { $_.Executable -like '*ChatGPT.exe' } |
      Sort-Object { $_.Id -ne 'App' } |
      Select-Object -First 1
    if ($entry -and $entry.Id) { $applicationId = "$($entry.Id)" }
  }
  if ($family) { $appUserModelId = "$family!$applicationId" }
} catch {
  Write-LaunchLog "could not resolve the package identity: $($_.Exception.Message)"
}

function Start-CodexPackage {
  param([string]$Arguments)
  if ($activationTypeReady -and $appUserModelId) {
    try {
      $processId = [CodexPackageActivation]::Activate($appUserModelId, $Arguments)
      Write-LaunchLog "activated $appUserModelId (pid $processId)"
      return $true
    } catch {
      Write-LaunchLog "package activation failed: $($_.Exception.Message)"
    }
  }
  return $false
}

if ($native) {
  Write-LaunchLog "launching native (no flags)"
  if (-not (Start-CodexPackage -Arguments '')) {
    Write-LaunchLog "falling back to a direct start; the taskbar icon will be the one in the exe"
    Start-Process -FilePath $exe
  }
} else {
  # The GPU flags are there because this machine raises system-level faults
  # (BlueScreen / LiveKernelEvent) several times a day on an Intel Arc driver.
  # Software rendering keeps Codex off that path.
  $gpuHardware = Test-Path -LiteralPath (Join-Path $PSScriptRoot 'gpu-hardware.flag') -PathType Leaf

  $cdpArgs = @('--remote-debugging-address=127.0.0.1', "--remote-debugging-port=$Port")
  if (-not $gpuHardware) {
    $cdpArgs += @('--disable-gpu', '--use-angle=swiftshader')
  }

  Write-LaunchLog "launching with CDP (gpu=$(if ($gpuHardware) { 'hardware' } else { 'software' }))"
  if (-not (Start-CodexPackage -Arguments ($cdpArgs -join ' '))) {
    Write-LaunchLog "falling back to a direct start; the taskbar icon will be the one in the exe"
    Start-Process -FilePath $exe -ArgumentList $cdpArgs
  }
}
