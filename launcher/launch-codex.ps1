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
  [int]$Port = 9335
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
$native = Test-Path -LiteralPath $nativeFlag -PathType Leaf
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

function Get-CodexMainWindow {
  foreach ($p in (Get-Process -Name 'ChatGPT' -ErrorAction SilentlyContinue)) {
    if ($p.MainWindowHandle -ne 0) { return $p }
  }
  return $null
}

function Test-CodexHasCdp {
  # Any ChatGPT.exe carrying our debugging port means the skin can attach.
  $main = Get-CimInstance Win32_Process -Filter "Name='ChatGPT.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -like "*remote-debugging-port=$Port*" }
  return [bool]$main
}

function Get-CodexPortOwnerPid {
  try {
    $listeners = @(Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue)
    foreach ($listener in $listeners) {
      $proc = Get-CimInstance Win32_Process -Filter "ProcessId = $([int]$listener.OwningProcess)" -ErrorAction SilentlyContinue
      if ($proc -and $proc.Name -eq 'ChatGPT.exe') { return [int]$proc.ProcessId }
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
if ($portOwnerPid -gt 0 -and (Test-CodexCdpEndpoint)) {
  # A Codex update can restart the app while keeping the CDP listener alive.
  # That process is already usable; do not close it just because the shortcut
  # was invoked again.
  Write-LaunchLog "Codex CDP endpoint already active on $Port (pid $portOwnerPid); stopped"
  exit 0
}
if ($existingWindow) {
  if (Test-CodexHasCdp -and (Test-CodexCdpEndpoint)) {
    [Win32Window.Api]::ShowWindow($existingWindow.MainWindowHandle, 9) | Out-Null   # SW_RESTORE
    [Win32Window.Api]::SetForegroundWindow($existingWindow.MainWindowHandle) | Out-Null
    Write-LaunchLog "Codex already running with CDP on $Port; raised it and stopped"
    exit 0
  }
  # Plain Codex with no debugging port: close it gracefully so the skin can be
  # applied. Ask the window to close first (WM_CLOSE via CloseMainWindow), which
  # lets Codex save state; force only as a last resort.
  Write-LaunchLog "Codex is running without CDP; closing it to relaunch with debugging on $Port"
  $closingCodex = $true
  try { $existingWindow.CloseMainWindow() | Out-Null } catch {}
}

# A Codex update leaves a fully started process with no CDP flag. Waiting for
# every child process to exit is only needed when WE asked it to close; when
# the app is already settled and we are rebuilding it, a short wait is enough
# for the profile lock to clear.
$waitSeconds = if ($closingCodex) { 30 } else { 8 }
$waitStart = Get-Date
$deadline = $waitStart.AddSeconds($waitSeconds)
$loggedWait = $false
$graceDeadline = $waitStart.AddSeconds(8)
while ((Get-Date) -lt $deadline) {
  $procs = @(Get-CimInstance Win32_Process -Filter "Name='ChatGPT.exe'" -ErrorAction SilentlyContinue)
  if ($procs.Count -eq 0) { break }
  if (-not $loggedWait) {
    Write-LaunchLog "previous Codex still exiting ($($procs.Count) processes, no window yet); waiting"
    $loggedWait = $true
  }
  # Re-ask politely during the grace period; after that, if WE are the ones who
  # decided to close this plain Codex, stop being polite. Otherwise a window
  # that ignores CloseMainWindow would leave the skin permanently unattached.
  if ($closingCodex) {
    if ((Get-Date) -lt $graceDeadline) {
      try { $existingWindow.CloseMainWindow() | Out-Null } catch {}
    } else {
      foreach ($proc in $procs) {
        try { Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue } catch {}
      }
      Write-LaunchLog "force-closed $($procs.Count) unresponsive Codex process(es)"
    }
  }
  Start-Sleep -Milliseconds 400
}
if ($loggedWait) {
  $waited = [math]::Round(((Get-Date) - $waitStart).TotalSeconds, 1)
  Write-LaunchLog "waited ${waited}s for the previous Codex to exit"
}

$stillRunning = @(Get-CimInstance Win32_Process -Filter "Name='ChatGPT.exe'" -ErrorAction SilentlyContinue)
if ($stillRunning.Count -gt 0) {
  if ($closingCodex) {
    # Kill anything that survived the forced close so the new instance does not
    # fight the old one for the profile lock.
    foreach ($proc in $stillRunning) {
      try { Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue } catch {}
    }
    Start-Sleep -Milliseconds 800
    $stillRunning = @(Get-CimInstance Win32_Process -Filter "Name='ChatGPT.exe'" -ErrorAction SilentlyContinue)
  }
  if ($stillRunning.Count -gt 0) {
    # Something the user started is up and we did not decide to close it.
    # Starting another instance would only fight it for the profile lock, so
    # treat this as "bring it to the front" and stop here.
    Write-LaunchLog "Codex is already running after ${waitSeconds}s wait; not starting a second instance"
    exit 0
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
