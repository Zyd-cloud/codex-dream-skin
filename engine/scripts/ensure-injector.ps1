# Codex Dream Skin injector supervisor for magpie.
# Run by magpie's plugin host at load time; keeps the injector alive.
#
# The full chain the skin needs is:
#   1. Codex running WITH --remote-debugging-port=9335
#   2. the injector running in watch mode against that browser id
#
# Step 1 goes through launch-codex.ps1, which activates the app through its
# packaged identity (IApplicationActivationManager does forward the arguments).
# That matters beyond bookkeeping: an activation carries an AppUserModelID, so
# the taskbar draws the app's registered logo. Running ChatGPT.exe directly
# produces a bare process, and Windows falls back to the icon embedded in the
# executable -- same app, visibly different taskbar icon.
#
# It is deliberately quiet on the common path: when the injector is already
# running it exits immediately, so a 60s keepalive tick costs one process check.

param(
  # The CDP port to keep alive. The plugin passes its own value so the number is
  # defined in one place; the default matches it for a manual run.
  [int]$Port = 9335,
  [string]$StateRoot = (Join-Path $env:LOCALAPPDATA 'CodexDreamSkin')
)

$ErrorActionPreference = 'Stop'

. (Join-Path $PSScriptRoot 'common-windows.ps1')
if (Test-DreamSkinRemoved $StateRoot) { exit 0 }
$root = $StateRoot
$stateFile = Join-Path $root 'state.json'
$injector = Join-Path $root 'engine\scripts\injector.mjs'
$activeTheme = Join-Path $root 'active-theme'
$pauseFile = Join-Path $root 'paused'
$logFile = Join-Path $root 'plugin-autostart.log'
$port = $Port

# How long to wait before relaunching a Codex that is running without CDP.
# Relaunching closes the user's windows, so it must not happen on every tick.
$relaunchCooldownFile = Join-Path $root 'plugin-relaunch-cooldown.txt'
$relaunchCooldownMinutes = 10

function Write-Log {
  param([string]$Message)
  try {
    $stamp = (Get-Date).ToUniversalTime().ToString('o')
    Add-Content -LiteralPath $logFile -Value "$stamp $Message" -ErrorAction Stop
  } catch {}
}

function Get-State {
  if (-not (Test-Path -LiteralPath $stateFile -PathType Leaf)) { return $null }
  try { return Get-Content -LiteralPath $stateFile -Raw -Encoding UTF8 | ConvertFrom-Json } catch { return $null }
}

function Get-InjectorProcess {
  Get-DreamSkinHelpers $root
}

function Test-InjectorRunning {
  return [bool](Get-InjectorProcess)
}

# A Codex update can leave the old browser identity on our CDP port while the
# new package is still starting. That is not a running injector: treat it as a
# pending identity and keep supervising until the port answers, instead of
# declaring "no CDP browser id" and going to sleep for another 15 seconds.
function Get-BrowserIdWithRetry {
  param([int]$Attempts = 6)
  for ($i = 0; $i -lt $Attempts; $i += 1) {
    $id = Get-BrowserId
    if ($id) { return $id }
    if ($i -lt $Attempts - 1) { Start-Sleep -Milliseconds 500 }
  }
  return $null
}

# The injector is pinned to one browser id with --browser-id. Codex mints a new
# one on every launch, so a surviving injector can end up watching a browser
# that no longer exists. Its own re-anchor path handles that, but it can also
# wedge on a half-open WebSocket to the dead browser; checking here is cheap and
# makes recovery certain rather than best-effort.
function Test-InjectorIdentityCurrent {
  $procs = Get-InjectorProcess
  if (-not $procs) { return $false }
  $expected = $null
  try { $expected = Get-BrowserId } catch { return $false }
  if (-not $expected) { return $false }
  foreach ($proc in $procs) {
    $match = [regex]::Match($proc.CommandLine, '--browser-id\s+([0-9a-fA-F-]{36})')
    if (-not $match.Success) { continue }
    if ($match.Groups[1].Value -ieq $expected) {
      # Also covers an already-running helper after an interrupted first run.
      Sync-CodexIdentity -InjectorProcess $proc -BrowserId $expected
      return $true
    }
  }
  return $false
}

function Stop-Injector {
  foreach ($proc in (Get-InjectorProcess)) {
    Stop-DreamSkinHelper $proc $root
  }
  Start-Sleep -Milliseconds 500
}

function Test-CodexWithCdp {
  $main = Get-CimInstance Win32_Process -Filter "Name='ChatGPT.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -like "*remote-debugging-port=$port*" }
  return [bool]$main
}

function Test-PortUp {
  try {
    return [bool](Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue)
  } catch { return $false }
}

function Get-CodexProcesses {
  return @(Get-CimInstance Win32_Process -Filter "Name='ChatGPT.exe'" -ErrorAction SilentlyContinue)
}

function Get-OldestCodexProcessAge {
  param([AllowEmptyCollection()] [object[]] $Processes)
  $oldest = $null
  foreach ($p in $Processes) {
    try {
      $created = $p.CreationDate
      if ($created -and (($null -eq $oldest) -or ($created -lt $oldest))) { $oldest = $created }
    } catch {}
  }
  if ($null -eq $oldest) { return 0 }
  return ((Get-Date) - $oldest).TotalSeconds
}

function Get-BrowserId {
  # Only a live endpoint counts. Falling back to the id saved in state.json
  # used to start an injector pinned to a browser that was already gone, which
  # then watched nothing and had to be replaced on the next tick.
  if (-not (Test-PortUp)) { return $null }
  try {
    $response = Invoke-WebRequest "http://127.0.0.1:$port/json/version" -TimeoutSec 3 -UseBasicParsing
    $json = $response.Content | ConvertFrom-Json
    if ($json.webSocketDebuggerUrl) {
      $match = [regex]::Match($json.webSocketDebuggerUrl, '/browser/([0-9a-fA-F-]{36})$')
      if ($match.Success) { return $match.Groups[1].Value }
    }
  } catch {
    return $null
  }
  return $null
}

function Get-CodexPackage {
  # Resolve the installed Store package every time. The identity cached in
  # state.json points at the version that was current when the skin was first
  # set up; Codex updates itself in the background, so that path is usually
  # gone by the time we need it. Listing WindowsApps directly does not help:
  # the folder is ACL-restricted and enumeration throws Access denied for a
  # non-elevated process. Get-AppxPackage is the supported way, no elevation.
  try {
    $package = Get-AppxPackage -Name 'OpenAI.Codex' -ErrorAction Stop |
      Sort-Object Version -Descending |
      Select-Object -First 1
    if ($package -and $package.InstallLocation) {
      $exe = Join-Path $package.InstallLocation 'app\ChatGPT.exe'
      if (Test-Path -LiteralPath $exe -PathType Leaf) {
        return [pscustomobject]@{
          Executable       = $exe
          PackageRoot      = "$($package.InstallLocation)"
          PackageFullName  = "$($package.PackageFullName)"
          PackageFamilyName = "$($package.PackageFamilyName)"
          Version          = "$($package.Version)"
        }
      }
    }
  } catch {}
  return $null
}

function Get-CodexExe {
  $package = Get-CodexPackage
  if ($package) { return $package.Executable }

  # Last resort: accept the cached path only if it still exists. A package
  # registered but not yet laid down on disk is better handled by waiting for
  # the next tick than by handing a dead path to Start-Process.
  $state = Get-State
  if ($state -and $state.codexExe -and (Test-Path -LiteralPath $state.codexExe -PathType Leaf)) {
    return $state.codexExe
  }
  return $null
}

# Never publish a partial first-run record. Existing records can refresh their
# package information while waiting for a new injector after a Codex update.
function Sync-CodexIdentity {
  param($InjectorProcess, [string]$BrowserId)
  try {
    # The strict reader distinguishes a missing file from an unreadable one.
    $state = Read-DreamSkinState -Path $stateFile
    if ($null -eq $state) {
      if (-not $InjectorProcess) { return }
      $state = [pscustomobject]@{}
    } elseif ($state -isnot [pscustomobject]) { return }
    $package = Get-CodexPackage
    if (-not $package.Executable -or -not $package.PackageRoot -or -not $package.PackageFullName -or
        -not $package.PackageFamilyName -or -not $package.Version) { return }
    $fields = @{
      codexExe = $package.Executable
      codexPackageRoot = $package.PackageRoot
      codexPackageFullName = $package.PackageFullName
      codexPackageFamilyName = $package.PackageFamilyName
      codexVersion = $package.Version
    }
    if ($InjectorProcess) {
      if (-not (Test-DreamSkinHelper $InjectorProcess $root injector) -or
          -not (Test-DreamSkinBrowserId $BrowserId) -or
          $InjectorProcess.CommandLine -notmatch ("--port\s+$port\s+--browser-id\s+" + [regex]::Escape($BrowserId) + '\s')) { return }
      Assert-DreamSkinPort $port
      $processId = [int]$InjectorProcess.ProcessId
      $startedAt = Get-DreamSkinProcessStartedAt $processId
      $runtime = Get-DreamSkinProcessExecutablePath $InjectorProcess
      if (-not $startedAt -or -not $runtime) { return }
      $fields += @{
        schemaVersion = 3; platform = 'windows'; port = $port
        injectorPid = $processId; injectorStartedAt = $startedAt
        injectorPath = $injector; nodePath = $runtime; browserId = $BrowserId
      }
    }

    $changed = $false
    foreach ($key in $fields.Keys) {
      if ($state.$key -ceq $fields[$key]) { continue }
      $state | Add-Member -MemberType NoteProperty -Name $key -Value $fields[$key] -Force
      $changed = $true
    }
    if ($changed) {
      Write-DreamSkinState -Path $stateFile -State $state
      Write-Log ("state.json: refreshed Codex identity for {0}" -f $package.Version)
    }
  } catch {
    Write-Log "could not update state.json: $($_.Exception.Message)"
  }
}

function Test-RelaunchCooling {
  if (-not (Test-Path -LiteralPath $relaunchCooldownFile -PathType Leaf)) { return $false }
  try {
    $last = [datetime]::Parse((Get-Content -LiteralPath $relaunchCooldownFile -Raw).Trim())
    return ((Get-Date) - $last).TotalMinutes -lt $relaunchCooldownMinutes
  } catch { return $false }
}

function Set-RelaunchCooldown {
  try {
    [System.IO.File]::WriteAllText($relaunchCooldownFile,
      (Get-Date).ToString('o'), (New-Object System.Text.UTF8Encoding($false)))
  } catch {}
}

# --- the actual work -------------------------------------------------------

# Two ticks (the plugin's keepalive and a manual run) can overlap, and both
# would then start an injector. A named mutex makes the whole body exclusive.
$mutex = Enter-DreamSkinOperationLock -StateRoot $root -Purpose Ensure -Optional
if (-not $mutex) { exit 0 }
try {

if ((Test-InjectorRunning) -and (Test-InjectorIdentityCurrent)) { exit 0 }
# Still refresh existing package metadata when no matching injector is up.
Sync-CodexIdentity

if (-not (Test-Path -LiteralPath $injector -PathType Leaf)) {
  Write-Log "injector not installed at $injector"
  exit 0
}

# Step 1: Codex must be running with a CDP endpoint.
#
# Launching Codex the instant a tick noticed it was gone raced with the user's
# own click and produced a double start, which looked like the app flashing
# closed and open. Launching never, on the other hand, left Codex down for good
# after one of those unexplained exits ("disappears and does not come back").
#
# The compromise: only launch once Codex has been continuously absent for a
# while, so a user who is about to click is never raced, and one who already
# clicked and got nothing still gets a working Codex.
$absentSinceFile = Join-Path $root 'codex-absent-since.txt'
$relaunchAfterSeconds = 25
$startupGraceSeconds = 6

if (-not (Test-PortUp)) {
  if (Test-Path -LiteralPath $pauseFile) { exit 0 }
  $absentFor = 0
  $now = Get-Date
  $codexProcesses = @(Get-CodexProcesses)
  $codexAge = Get-OldestCodexProcessAge -Processes $codexProcesses
  # A Codex update often restarts with no CDP flag. If the process has already
  # settled, there is no reason to wait 25 seconds: rebuild it immediately.
  # The short grace only covers a genuine cold start where the window is still
  # being created, so we do not race a user clicking the app.
  if ($codexProcesses.Count -gt 0 -and $codexAge -ge $startupGraceSeconds) {
    Write-Log "Codex is running without CDP and has settled (${codexAge:n0}s); restarting it now"
    try { Remove-Item -LiteralPath $absentSinceFile -Force -ErrorAction SilentlyContinue } catch {}
  } else {
  if ($codexProcesses.Count) { exit 0 }
  $absentSince = $null
  if (Test-Path -LiteralPath $absentSinceFile -PathType Leaf) {
    try { $absentSince = [datetime]::Parse((Get-Content -LiteralPath $absentSinceFile -Raw).Trim()) } catch { $absentSince = $null }
  }
  if (-not $absentSince) {
    try {
      [System.IO.File]::WriteAllText($absentSinceFile, $now.ToString('o'), (New-Object System.Text.UTF8Encoding($false)))
    } catch {}
    Write-Log "no CDP endpoint on port $port; waiting for Codex to be started from the shortcut"
    exit 0
  }

  $absentFor = ($now - $absentSince).TotalSeconds
  if ($absentFor -lt $relaunchAfterSeconds) {
    Write-Log ("no CDP endpoint on port {0}; absent {1:n0}s, will relaunch at {2}s" -f $port, $absentFor, $relaunchAfterSeconds)
    exit 0
  }
  }

  # A relaunch that failed (Codex refused CDP, port stayed down) must not be
  # retried every 90 s: that would close the user's Codex over and over. Back
  # off to the cooldown window after each attempt.
  if (Test-RelaunchCooling) {
    Write-Log ("relaunch on cooldown for {0} more min after a recent attempt" -f $relaunchCooldownMinutes)
    exit 0
  }
  Set-RelaunchCooldown

  # Long enough absent: bring Codex back, with the CDP flag the skin needs.
  try { Remove-Item -LiteralPath $absentSinceFile -Force -ErrorAction SilentlyContinue } catch {}
  $exe = Get-CodexExe
  if (-not $exe) {
    Write-Log "Codex executable not found"
    exit 0
  }
  try {
    # Go through the launcher rather than Start-Process: it activates the app
    # through its package identity, which is what keeps the taskbar showing the
    # app's own logo instead of the icon embedded in ChatGPT.exe.
    if (Test-DreamSkinRemoved $root) { exit 0 }
    $launcher = Join-Path $root 'launch-codex.ps1'
    if (Test-Path -LiteralPath $launcher -PathType Leaf) {
      # A PowerShell script does not reliably update LASTEXITCODE on success.
      # Clear stale native-command state before invoking the launcher so an
      # explicit non-zero exit from the recovery path is the only failure.
      $global:LASTEXITCODE = 0
      & $launcher -Port $port
      $launcherExit = if ($null -eq $LASTEXITCODE) { 0 } else { [int]$LASTEXITCODE }
      if ($launcherExit -ne 0) {
        Write-Log "Codex launcher failed with exit code $launcherExit"
        exit 0
      }
      Write-Log "Codex had been absent for $([math]::Round($absentFor))s; launched it through the launcher on port $port"
    } else {
      Start-Process -FilePath $exe -ArgumentList @('--remote-debugging-address=127.0.0.1', "--remote-debugging-port=$port")
      Write-Log "Codex had been absent for $([math]::Round($absentFor))s; launched it with CDP on port $port (no launcher available)"
    }
  } catch {
    Write-Log "failed to launch Codex: $($_.Exception.Message)"
    exit 0
  }

  $deadline = (Get-Date).AddSeconds(45)
  while (-not (Test-PortUp) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 500 }
  if (-not (Test-PortUp)) {
    Write-Log "Codex did not expose CDP on port $port within 45s"
    exit 0
  }
} else {
  # Codex is up: forget any absence timer and clear the relaunch cooldown, so a
  # future genuine outage is not delayed by a stale backoff from this session.
  if (Test-Path -LiteralPath $absentSinceFile -PathType Leaf) {
    try { Remove-Item -LiteralPath $absentSinceFile -Force -ErrorAction SilentlyContinue } catch {}
  }
  if (Test-Path -LiteralPath $relaunchCooldownFile -PathType Leaf) {
    try { Remove-Item -LiteralPath $relaunchCooldownFile -Force -ErrorAction SilentlyContinue } catch {}
  }
}

# Step 2: start the injector against that browser id.
$browserId = Get-BrowserIdWithRetry
if (-not $browserId) {
  Write-Log "no CDP browser id available yet; waiting for the next tick"
  exit 0
}

if (Test-DreamSkinRemoved $root) { exit 0 }
if (Test-InjectorRunning) {
  if (Test-InjectorIdentityCurrent) { exit 0 }
  Write-Log 'replacing the previous browser identity'
  Stop-Injector
}

try {
  $node = (Get-DreamSkinNodeRuntime).Path
} catch {
  Write-Log "cannot start the injector: $($_.Exception.Message)"
  exit 0
}

$injectorLog = Join-Path $root 'injector-runtime.log'
$injectorErrLog = Join-Path $root 'injector-runtime.log.err'

# Start-Process -RedirectStandardOutput truncates, so a crashed injector's stack
# trace was being lost the moment the next one started. Archive the previous
# pair first: one file per injector run.
foreach ($old in @($injectorLog, $injectorErrLog)) {
  if (Test-Path -LiteralPath $old -PathType Leaf) {
    $size = (Get-Item -LiteralPath $old).Length
    if ($size -gt 0) {
      $archive = "$old." + (Get-Date).ToString('yyyyMMdd-HHmmss-fff')
      try { Move-Item -LiteralPath $old -Destination $archive -Force -ErrorAction Stop } catch {}
    } else {
      try { Remove-Item -LiteralPath $old -Force -ErrorAction SilentlyContinue } catch {}
    }
  }
}

$args = @($injector, '--watch', '--port', "$port", '--browser-id', $browserId,
          '--theme-dir', $activeTheme, '--pause-file', $pauseFile, '--state-root', $root)
$argumentLine = ConvertTo-DreamSkinArgumentLine -Arguments $args
if (Test-DreamSkinRemoved $root) { exit 0 }

try {
  # Redirect stdout/stderr so a wedged or crashing watcher can be diagnosed
  # from the log instead of having its output discarded.
  Start-Process -FilePath $node -ArgumentList $argumentLine -WindowStyle Hidden `
    -RedirectStandardOutput $injectorLog -RedirectStandardError $injectorErrLog
  Write-Log "started injector (node=$node browserId=$browserId)"
  Start-Sleep -Seconds 3
  $null = Test-InjectorIdentityCurrent
} catch {
  Write-Log "failed to start injector: $($_.Exception.Message)"
}

} finally {
  $mutex.ReleaseMutex()
  $mutex.Dispose()
}
