# Codex Dream Skin worker watchdog.
#
# The plugin worker is spawned by magpie's plugin host when the host loads.
# That host is torn down and re-created on every options write, and the worker
# itself has no way to restart after a crash: if it dies between host loads,
# the page stays frozen (stale state.js) until the user happens to click the
# plugin again -- sometimes for hours. This watchdog closes that gap.
#
# It is launched DETACHED by the worker after the worker wins its lock, so it
# outlives the worker. It revives a worker only when the process is genuinely
# gone. A worker that is alive but quiet is busy -- a long PowerShell call
# blocks its event loop, so the heartbeat cannot beat while it works -- and
# for that case the guardian beats for it instead of starting a second one.
# The worker's own atomic lock (claimWorkerSlot) makes an accidental double
# start harmless anyway.
#
# It is deliberately quiet on the healthy path -- no log writes when all is
# well, only when it actually revives a dead worker or hits an error.

param(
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

# Only one guardian per machine.
$mutex = New-Object System.Threading.Mutex($false, 'Local\CodexDreamSkinWorkerGuardian')
if (-not $mutex.WaitOne(0)) { $mutex.Dispose(); exit 0 }

function Get-WorkerInfo {
  if (-not (Test-Path -LiteralPath $pidFile -PathType Leaf)) { return $null }
  try { return Get-Content -LiteralPath $pidFile -Raw -Encoding UTF8 | ConvertFrom-Json } catch { return $null }
}

function Test-PidAlive {
  param([int]$ProcessId)
  if ($ProcessId -le 0) { return $false }
  $p = Get-CimInstance Win32_Process -Filter "ProcessId=$ProcessId" -ErrorAction SilentlyContinue
  if (-not $p) { return $false }
  # A recycled PID is not our worker unless the command line still matches.
  return [bool]($p.CommandLine -like '*worker.mjs*')
}

function Find-Bun {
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
  while ($true) {
    $info = Get-WorkerInfo
    $revive = $false

    if (-not $info) {
      # No lock file at all: only revive if a worker was known before. A fresh
      # install with no worker is magpie's job to start, not ours.
      Start-Sleep -Seconds $IntervalSeconds
      continue
    }

    $age = (Get-Date) - (Get-Item -LiteralPath $pidFile).LastWriteTime
    $alive = Test-PidAlive -ProcessId ([int]$info.pid)
    if (-not $alive) {
      $revive = $true
    } elseif ($age.TotalSeconds -gt $StaleSeconds) {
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
      $root = if ($info.root) { "$($info.root)" } else { $null }
      $worker = if ($root) { Join-Path $root 'worker.mjs' } else { $null }
      $bun = Find-Bun
      if (-not $bun -or -not $worker -or -not (Test-Path -LiteralPath $worker -PathType Leaf)) {
        Write-Log "revive skipped: bun or worker.mjs unavailable (bun=$bun worker=$worker)"
        Start-Sleep -Seconds $IntervalSeconds
        continue
      }

      # Clear the stale lock so claimWorkerSlot can take it cleanly. The worker
      # also self-heals a dead holder, but removing it here avoids one lost tick.
      $holderAlive = Test-PidAlive -ProcessId ([int]$info.pid)
      if (-not $holderAlive) {
        try { Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue } catch {}
      }

      try {
        $env:CODEX_DREAM_SKIN_WORKER = '1'
        $p = Start-Process -FilePath $bun -ArgumentList @($worker) -PassThru -WindowStyle Hidden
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
