# Codex Dream Skin worker watchdog.
#
# The plugin worker is spawned by magpie's plugin host when the host loads.
# That host is torn down and re-created on every options write, and the worker
# itself has no way to restart after a crash: if it dies between host loads,
# the page stays frozen (stale state.js) until the user happens to click the
# plugin again -- sometimes for hours. This watchdog closes that gap.
#
# The worker starts this helper after it wins the lock. The guardian has an
# independent lifetime. It revives a worker only when the process is genuinely
# gone. A worker that is alive but quiet is busy -- a long PowerShell call
# blocks its event loop, so the heartbeat cannot beat while it works -- and
# for that case the guardian beats for it instead of starting a second one.
# The worker's own atomic lock (claimWorkerSlot) makes an accidental double
# start harmless anyway.
#
# It is deliberately quiet on the healthy path -- no log writes when all is
# well, only when it actually revives a dead worker or hits an error.

param(
  [Parameter(Mandatory = $true)][string]$WorkerRoot,
  [int]$IntervalSeconds = 20,
  # How long the lock file may go without a beat before the guardian beats it
  # for the worker.
  [int]$StaleSeconds = 75,
  [string]$StateRoot = (Join-Path $env:LOCALAPPDATA 'CodexDreamSkin')
)

$ErrorActionPreference = 'Continue'

$pidFile = Join-Path $StateRoot 'worker.pid'
$logFile = Join-Path $StateRoot 'plugin-autostart.log'

function Write-Log {
  param([string]$Message)
  try {
    $stamp = (Get-Date).ToUniversalTime().ToString('o')
    Add-Content -LiteralPath $logFile -Value "$stamp guardian: $Message" -ErrorAction Stop
  } catch {}
}

. (Join-Path $PSScriptRoot 'common-windows.ps1')
if (Test-DreamSkinRemoved $StateRoot) { exit 0 }
$mutex = Enter-DreamSkinOperationLock -StateRoot $StateRoot -Purpose Guardian -Optional
if (-not $mutex) { exit 0 }

function Get-WorkerInfo {
  if (-not (Test-Path -LiteralPath $pidFile -PathType Leaf)) { return $null }
  try { return Get-Content -LiteralPath $pidFile -Raw -Encoding UTF8 | ConvertFrom-Json } catch { return $null }
}

function Get-WorkerIdentity {
  param([int]$ProcessId)
  if ($ProcessId -le 0) { return 'unknown' }
  try {
    $p = Get-CimInstance Win32_Process -Filter "ProcessId=$ProcessId" -ErrorAction Stop
    if (-not $p) { return 'gone' }
    if (-not $p.CommandLine) { return 'unknown' }
    if (Test-DreamSkinHelper $p $StateRoot worker $WorkerRoot) { return 'match' }
    return 'mismatch'
  } catch { return 'unknown' }
}

function Find-Bun {
  $runtime = Get-DreamSkinHostRuntimePath
  if ($runtime) { return $runtime }
  # The worker runs under magpie's bundled bun. Prefer the one already running
  # a worker/plugin so the runtime matches exactly; fall back to a glob.
  try {
    $running = Get-CimInstance Win32_Process -Filter "Name='magpie-bun.exe'" -ErrorAction SilentlyContinue |
      Where-Object { $_.ExecutablePath -and (Test-Path -LiteralPath $_.ExecutablePath -PathType Leaf) } |
      Select-Object -First 1
    if ($running) { return $running.ExecutablePath }
  } catch {}
  try {
    $candidate = Get-ChildItem (Join-Path $env:USERPROFILE '.cache\magpie\bun\*\magpie-bun.exe') -ErrorAction SilentlyContinue |
      Sort-Object FullName -Descending | Select-Object -First 1
    if ($candidate) { return $candidate.FullName }
  } catch {}
  return $null
}

try {
  $missingTicks = 0
  $revivedPid = 0
  while ($true) {
    if (Test-DreamSkinRemoved $StateRoot) { break }
    $info = Get-WorkerInfo
    $revive = $false

    if (-not $info) {
      # No lock file at all: only revive if a worker was known before. A fresh
      # install with no worker is magpie's job to start, not ours.
      # A clean uninstall removes the lock and stops the worker, so leave after
      # a few quiet checks instead of staying resident forever.
      $missingTicks += 1
      if ($missingTicks -ge 6) { break }
      Start-Sleep -Seconds $IntervalSeconds
      continue
    }
    $missingTicks = 0

    if (-not (Test-DreamSkinPathEqual $info.root $WorkerRoot)) { break }
    $age = (Get-Date) - (Get-Item -LiteralPath $pidFile).LastWriteTime
    $identity = Get-WorkerIdentity -ProcessId ([int]$info.pid)
    if ($identity -eq 'gone' -or ($identity -eq 'mismatch' -and $age.TotalSeconds -gt $StaleSeconds)) {
      $revive = $true
    } elseif ($identity -eq 'match' -and $age.TotalSeconds -gt $StaleSeconds) {
      # The lock file went quiet, but the worker is still running. It is
      # probably busy: the heartbeat is a timer, and a long PowerShell call
      # blocks the worker's event loop, so it cannot beat while it works.
      # Starting a second worker would not help -- the lock is still held --
      # so beat for it instead and wait.
      if ($age.TotalSeconds -gt 900) {
        Write-Log "worker $($info.pid) has not beaten for $([int]$age.TotalSeconds)s but is alive"
      }
      try { (Get-Item -LiteralPath $pidFile).LastWriteTime = Get-Date } catch {}
    }

    if ($revive) {
      # Stop if the package disappeared or the last attempt did not claim the
      # lock. Magpie can start the registered copy after an update.
      if ($revivedPid -eq $info.pid) { break }
      $worker = Join-Path $WorkerRoot 'worker.mjs'
      if (-not (Test-Path -LiteralPath $worker -PathType Leaf)) { break }
      $bun = Find-Bun
      if (-not $bun -or -not $worker -or -not (Test-Path -LiteralPath $worker -PathType Leaf)) {
        Write-Log "revive skipped: bun or worker.mjs unavailable (bun=$bun worker=$worker)"
        Start-Sleep -Seconds $IntervalSeconds
        continue
      }

      # The new worker rechecks ownership and reclaims the lock itself.
      if (Test-DreamSkinRemoved $StateRoot) { break }
      try {
        $env:CODEX_DREAM_SKIN_WORKER = '1'
        $env:CODEX_DREAM_SKIN_ROOT = $StateRoot
        $line = ConvertTo-DreamSkinArgumentLine @($worker,'--state-root',$StateRoot)
        $p = Start-Process -FilePath $bun -ArgumentList $line -PassThru -WindowStyle Hidden
        $revivedPid = $info.pid
        # Drop the dead worker's liveness marker too, otherwise the health pass
        # counts two "live" workers for up to its 10-minute interval and logs a
        # false alarm. The new worker writes its own marker on the first beat.
        $oldMarker = Join-Path $StateRoot ("workers\{0}.json" -f ([int]$info.pid))
        try { Remove-Item -LiteralPath $oldMarker -Force -ErrorAction SilentlyContinue } catch {}
        Write-Log "revived dead worker (old pid=$($info.pid) age=$([int]$age.TotalSeconds)s) -> new pid=$($p.Id)"
      } catch {
        Write-Log "revive failed: $($_.Exception.Message)"
      }
    }

    Start-Sleep -Seconds $IntervalSeconds
  }
} finally {
  $mutex.ReleaseMutex()
  $mutex.Dispose()
}
