function Test-DreamSkinRemoved {
  param([string]$StateRoot)
  return (Test-Path -LiteralPath (Join-Path $StateRoot 'uninstalled.json'))
}

# Only accept command lines emitted by the launcher. In particular a different
# entry script, a quoted argument containing a script path, or a different state
# directory is not an owned process.
function Test-DreamSkinHelper {
  param($ProcessInfo, [string]$StateRoot, [string]$Role, [string]$WorkerRoot)
  if (-not $ProcessInfo.CommandLine) { return $false }
  $tokens = @([regex]::Matches($ProcessInfo.CommandLine, '"([^"]*)"|(\S+)') | ForEach-Object { $_.Value.Trim('"') })
  if ($tokens.Count -lt 2) { return $false }
  $scripts = Join-Path $StateRoot 'engine\scripts'
  if ($Role -eq 'worker') {
    if ($ProcessInfo.Name -notin @('node.exe','magpie-bun.exe','bun.exe') -or -not $WorkerRoot) { return $false }
    # Keep in sync with matchesWorkerCommand in proclive.mjs. The Magpie host
    # prepends its own opens.js shim to the Bun scripts it launches.
    $absolute = '^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+[\\/])'
    $entry = 1
    if ($tokens[1] -ceq '--preload') {
      if ($tokens.Count -ne 6 -or $ProcessInfo.Name -ne 'magpie-bun.exe') { return $false }
      $exe = $tokens[0]
      $preload = $tokens[2]
      if ($exe -notmatch $absolute -or $ProcessInfo.ExecutablePath -notmatch $absolute -or $preload -notmatch $absolute) { return $false }
      if (-not (Test-DreamSkinPathEqual $exe $ProcessInfo.ExecutablePath)) { return $false }
      try {
        if ([IO.Path]::GetFileName($exe) -ne 'magpie-bun.exe' -or
            [IO.Path]::GetFileName($preload) -notmatch '^opens-[a-f0-9]{12}\.js$') { return $false }
        $bun = [IO.Path]::GetDirectoryName([IO.Path]::GetDirectoryName($exe))
        if ([IO.Path]::GetFileName($bun) -ne 'bun') { return $false }
        $hostDir = [IO.Path]::Combine([IO.Path]::GetDirectoryName($bun), 'plugin-host')
        if (-not (Test-DreamSkinPathEqual ([IO.Path]::GetDirectoryName($preload)) $hostDir)) { return $false }
      } catch { return $false }
      $entry = 3
    }
    return ($tokens.Count -eq ($entry + 3) -and $tokens[$entry] -match $absolute -and
      (Test-DreamSkinPathEqual $tokens[$entry] (Join-Path $WorkerRoot 'worker.mjs')) -and
      $tokens[$entry+1] -ceq '--state-root' -and $tokens[$entry+2] -match $absolute -and
      (Test-DreamSkinPathEqual $tokens[$entry+2] $StateRoot))
  }
  if ($Role -eq 'injector') {
    if ($ProcessInfo.Name -notin @('node.exe','magpie-bun.exe','bun.exe') -or $tokens.Count -ne 13) { return $false }
    return ((Test-DreamSkinPathEqual $tokens[1] (Join-Path $scripts 'injector.mjs')) -and
      $tokens[2] -ceq '--watch' -and $tokens[3] -ceq '--port' -and $tokens[4] -match '^\d+$' -and
      $tokens[5] -ceq '--browser-id' -and $tokens[6] -match '^[a-z0-9._-]{1,200}$' -and
      $tokens[7] -ceq '--theme-dir' -and (Test-DreamSkinPathEqual $tokens[8] (Join-Path $StateRoot 'active-theme')) -and
      $tokens[9] -ceq '--pause-file' -and (Test-DreamSkinPathEqual $tokens[10] (Join-Path $StateRoot 'paused')) -and
      $tokens[11] -ceq '--state-root' -and (Test-DreamSkinPathEqual $tokens[12] $StateRoot))
  }
  if ($Role -notin @('watch-codex','guard-worker','ensure-injector') -or $ProcessInfo.Name -ne 'powershell.exe') { return $false }
  $index = [array]::IndexOf($tokens, '-File')
  if ($index -le 0 -or $tokens -contains '-Command' -or $tokens.Count -ne ($index + 6)) { return $false }
  if (-not (Test-DreamSkinPathEqual $tokens[$index+1] (Join-Path $scripts ($Role + '.ps1')))) { return $false }
  if ($tokens[$index+2] -ne '-StateRoot' -or -not (Test-DreamSkinPathEqual $tokens[$index+3] $StateRoot)) { return $false }
  if ($Role -eq 'guard-worker') { return $tokens[$index+4] -eq '-WorkerRoot' }
  return ($tokens[$index+4] -eq '-Port' -and $tokens[$index+5] -match '^\d+$')
}

function Get-DreamSkinHelpers {
  param([string]$StateRoot, [string[]]$Roles = @('injector'))
  $filter = "Name='node.exe' OR Name='magpie-bun.exe' OR Name='bun.exe'"
  if ($Roles.Count -ne 1 -or $Roles[0] -ne 'injector') { $filter += " OR Name='powershell.exe'" }
  foreach ($p in (Get-CimInstance Win32_Process -Filter $filter -ErrorAction Stop)) {
    foreach ($role in $Roles) {
      if (Test-DreamSkinHelper $p $StateRoot $role) { $p; break }
    }
  }
}

function Stop-DreamSkinHelper {
  param($ProcessInfo, [string]$StateRoot, [string[]]$Roles = @('injector'))
  $processId = [int]$ProcessInfo.ProcessId
  $handle = Get-Process -Id $processId -ErrorAction SilentlyContinue
  if (-not $handle) { return }
  try {
    $null = $handle.Handle
    $current = Get-CimInstance Win32_Process -Filter "ProcessId=$processId" -ErrorAction Stop
    if (-not $current -or $current.CreationDate -ne $ProcessInfo.CreationDate) { return }
    foreach ($role in $Roles) {
      if (Test-DreamSkinHelper $current $StateRoot $role) {
        if (-not $handle.HasExited) { $handle.Kill() }
        if (-not $handle.WaitForExit(3000)) { throw "Helper $processId did not exit." }
        return
      }
    }
    throw "Helper $processId identity changed."
  } finally { $handle.Dispose() }
}

function Invoke-DreamSkinDeactivation {
  param([string]$StateRoot, [string]$AddedAt, [int]$TimeoutMs = 15000)
  $StateRoot = [IO.Path]::GetFullPath($StateRoot).TrimEnd('\')
  Ensure-DreamSkinManagedDirectory $StateRoot $StateRoot
  $marker = Join-Path $StateRoot 'uninstalled.json'
  $request = Join-Path $StateRoot 'deactivate-request.json'
  $ack = Join-Path $StateRoot 'deactivate-ack.json'
  $record = @{ id = [guid]::NewGuid().ToString('N'); stateRoot = $StateRoot; addedAt = $AddedAt; finished = $false }
  Write-DreamSkinState $marker $record
  try {
    $null = Set-DreamSkinPaused -Paused $true -StateRoot $StateRoot
    $helpers = @('watch-codex','guard-worker','ensure-injector')
    foreach ($p in @(Get-DreamSkinHelpers $StateRoot $helpers)) { Stop-DreamSkinHelper $p $StateRoot $helpers }
    $active = @(Get-DreamSkinHelpers $StateRoot)
    $confirmed = ($active.Count -eq 0)
    if ($active.Count) {
      Write-DreamSkinState $request $record
      $deadline = [datetime]::UtcNow.AddMilliseconds($TimeoutMs)
      do {
        try {
          $reply = (Read-DreamSkinUtf8File $ack) | ConvertFrom-Json -ErrorAction Stop
          $confirmed = ($active.Count -eq 1 -and $reply.id -ceq $record.id -and
            (Test-DreamSkinPathEqual $reply.stateRoot $StateRoot) -and $reply.pid -eq $active[0].ProcessId -and $reply.ok -eq $true)
        } catch { $confirmed = $false }
        if ($confirmed) { break }
        Start-Sleep -Milliseconds 125
      } while ([datetime]::UtcNow -lt $deadline)
    }
    foreach ($p in @(Get-DreamSkinHelpers $StateRoot)) { Stop-DreamSkinHelper $p $StateRoot }
    if (@(Get-DreamSkinHelpers $StateRoot ($helpers + 'injector')).Count) { throw 'A Dream Skin helper did not exit.' }
    if (-not $confirmed) { throw 'Injector did not confirm cleanup before the deadline.' }
    foreach ($file in @($request,$ack)) { if (Test-Path -LiteralPath $file) { Remove-Item -LiteralPath $file -Force } }
  } finally {
    $record.finished = $true
    Write-DreamSkinState $marker $record
  }
}
