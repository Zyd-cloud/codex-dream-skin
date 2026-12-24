# Single entry point the magpie plugin calls. Every action prints exactly one
# line of JSON on stdout and never throws, so the plugin host can parse it
# without special-casing failures.
#
#   status                       current state + theme list + preview paths
#   list                         the theme list alone
#   switch  -ThemeId <id>        apply a saved theme
#   pause                        restore Codex's original look
#   resume                       apply the active theme again
#   bootstrap                    first-run setup (engine, themes, shortcuts)
#   refresh-previews             regenerate page/previews/*.jpg
#   prune                        delete archived backgrounds nobody references
#   install -ThemeId <id> -SourceZip|-SourceDir <path>   import a theme

[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$Action,
  [string]$ThemeId,
  [string]$AddedAt,
  [string]$SourceZip,
  [string]$SourceDir,
  [string]$PreviewDir,
  [string]$StateRoot = (Join-Path $env:LOCALAPPDATA 'CodexDreamSkin'),
  [string]$EngineRoot,
  # Same CDP port the plugin decided; the default matches it for a manual run.
  [int]$Port = 9335,
  # For resume: force a CDP relaunch even if the port already responds.
  [switch]$ForceRelaunch,
  # Fields the 'update' action may change. Empty means "leave it alone", so the
  # caller can send just the one thing the user edited.
  [string]$Name,
  [string]$Appearance,
  [string]$TaskMode,
  [string]$SafeArea,
  [string]$FocusX,
  [string]$FocusY,
  # Fold a full status read into this action's reply, so the caller does not need
  # a second PowerShell run (~1.6 s) just to refresh what it shows the page.
  [switch]$WithStatus
)

$ErrorActionPreference = 'Stop'

# PowerShell 5.1 writes UTF-8 JSON with the console's codepage by default, which
# turns any non-ASCII theme name into mojibake for the caller (Node reads it as
# UTF-8). Pin the output encoding before anything is printed.
try {
  [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
  $OutputEncoding = New-Object System.Text.UTF8Encoding($false)
} catch {}
function Write-Result {
  param([hashtable]$Payload)
  $Payload['action'] = $Action
  $Payload['ok'] = [bool]($Payload['ok'])
  # Only for the actions that changed something: 'status' is the status, and a
  # failed action's caller wants the error, not a fresh snapshot.
  if ($WithStatus -and $Action -ne 'status' -and $Payload['ok']) {
    try { $Payload['status'] = Get-StatusPayload } catch {}
  }
  try {
    ConvertTo-Json -InputObject $Payload -Compress -Depth 8
  } catch {
    '{"ok":false,"error":"json-serialisation-failed"}'
  }
}

# Throw rather than `exit 0`: the outer catch turns this into the same JSON, and
# a throw still unwinds through the operation lock's finally so the lock is
# released. `exit` would abandon it (recoverable, but noisy).
function Fail {
  param([string]$Message)
  throw $Message
}

try {
  if (-not $EngineRoot) { $EngineRoot = Split-Path $PSScriptRoot -Parent }
  $scripts = Join-Path $EngineRoot 'scripts'
  . (Join-Path $scripts 'common-windows.ps1')
  . (Join-Path $scripts 'theme-windows.ps1')

  $paths = Get-DreamSkinThemePaths -StateRoot $StateRoot
  $activeTheme = Join-Path $paths.Active 'theme.json'

  function Get-InjectorProcesses {
    Get-DreamSkinHelpers $StateRoot
  }

  function Get-CurrentBrowserId {
    try {
      $r = Invoke-WebRequest "http://127.0.0.1:$Port/json/version" -TimeoutSec 2 -UseBasicParsing
      $m = [regex]::Match(($r.Content | ConvertFrom-Json).webSocketDebuggerUrl, '/browser/([0-9a-fA-F-]{36})$')
      if ($m.Success) { return $m.Groups[1].Value }
    } catch {}
    return $null
  }

  function Get-ThemeList {
    $items = @()
    foreach ($theme in (Get-DreamSkinSavedThemes -StateRoot $StateRoot -SkipImageMetadata)) {
      $entry = [ordered]@{
        id         = "$($theme.Id)"
        name       = "$($theme.Name)"
        directory  = "$($theme.Path)"
        appearance = 'auto'
        taskMode   = 'ambient'
        safeArea   = 'none'
        # The edit dialog prefills from these, so they have to be the values the
        # engine would actually apply, not placeholders.
        focusX     = 0.5
        focusY     = 0.5
        image      = ''
        preview    = ''
      }
      try {
        $tj = Join-Path $theme.Path 'theme.json'
        if (Test-Path -LiteralPath $tj) {
          $raw = Get-Content -LiteralPath $tj -Raw -Encoding UTF8 | ConvertFrom-Json
          if ($raw.image) { $entry.image = "$($raw.image)" }
          if ($raw.appearance) { $entry.appearance = "$($raw.appearance)" }
          if ($raw.art -and $raw.art.taskMode) { $entry.taskMode = "$($raw.art.taskMode)" }
          if ($raw.art -and $raw.art.safeArea) { $entry.safeArea = "$($raw.art.safeArea)" }
          if ($raw.art -and $null -ne $raw.art.focusX) {
            try { $entry.focusX = [double]$raw.art.focusX } catch {}
          }
          if ($raw.art -and $null -ne $raw.art.focusY) {
            try { $entry.focusY = [double]$raw.art.focusY } catch {}
          }
          if ($raw.colors) {
            $entry.colors = [ordered]@{
              background = "$($raw.colors.background)"
              panel      = "$($raw.colors.panel)"
              accent     = "$($raw.colors.accent)"
              text       = "$($raw.colors.text)"
              line       = "$($raw.colors.line)"
            }
          }
        }
      } catch {}
      if ($PreviewDir -and $entry.id) {
        try { Assert-DreamSkinPart $entry.id } catch { continue }
        $candidate = Join-Path $PreviewDir ("{0}.jpg" -f $entry.id)
        if (Test-Path -LiteralPath $candidate) { $entry.preview = "$($entry.id).jpg" }
      }
      $items += [pscustomobject]$entry
    }
    return @($items)
  }

  function Get-ActiveThemeId {
    if (-not (Test-Path -LiteralPath $activeTheme)) { return '' }
    try { return "$((Get-Content -LiteralPath $activeTheme -Raw -Encoding UTF8 | ConvertFrom-Json).id)" } catch { return '' }
  }

  function Convert-ImageWithGdiPlus {
    param(
      [Parameter(Mandatory = $true)][string]$Source,
      [Parameter(Mandatory = $true)][string]$Target,
      [int]$Width = 480,
      $Codec
    )
    $img = [System.Drawing.Image]::FromFile($Source)
    try {
      $h = [int][math]::Round($img.Height * ($Width / $img.Width))
      if ($h -lt 1) { $h = 1 }
      $bmp = New-Object System.Drawing.Bitmap($Width, $h)
      try {
        $g = [System.Drawing.Graphics]::FromImage($bmp)
        try {
          $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
          $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
          $g.DrawImage($img, 0, 0, $Width, $h)
        } finally { $g.Dispose() }
        $params = New-Object System.Drawing.Imaging.EncoderParameters(1)
        $params.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter(
          [System.Drawing.Imaging.Encoder]::Quality, [long]82)
        $bmp.Save($Target, $Codec, $params)
      } finally { $bmp.Dispose() }
    } finally { $img.Dispose() }
  }

  # WIC decodes what GDI+ cannot: WebP, and anything else a Windows codec
  # package adds. WPF's encoder writes the JPEG out.
  function Convert-ImageWithWic {
    param(
      [Parameter(Mandatory = $true)][string]$Source,
      [Parameter(Mandatory = $true)][string]$Target,
      [int]$Width = 480
    )
    Add-Type -AssemblyName PresentationCore -ErrorAction Stop
    Add-Type -AssemblyName WindowsBase -ErrorAction Stop
    $decoder = [System.Windows.Media.Imaging.BitmapDecoder]::Create(
      (New-Object System.Uri($Source)), 'None', 'OnLoad')
    $frame = $decoder.Frames[0]
    if (-not $frame -or $frame.PixelWidth -le 0) { throw 'WIC returned no frame' }

    $scale = [math]::Min(1.0, $Width / $frame.PixelWidth)
    $transform = New-Object System.Windows.Media.ScaleTransform($scale, $scale)
    $scaled = New-Object System.Windows.Media.Imaging.TransformedBitmap($frame, $transform)

    $encoder = New-Object System.Windows.Media.Imaging.JpegBitmapEncoder
    $encoder.QualityLevel = 82
    $encoder.Frames.Add([System.Windows.Media.Imaging.BitmapFrame]::Create($scaled))
    $stream = [System.IO.File]::Create($Target)
    try { $encoder.Save($stream) } finally { $stream.Close(); $stream.Dispose() }
  }

  # Every theme switch archives a fresh copy of the background under images/,
  # and nothing ever removed the old ones: 115 files, 189 MB, of which one was
  # still referenced. Timestamps cannot be trusted here (the copies inherit a
  # bogus LastWriteTime from their source), so age comes from CreationTime.
  function Invoke-ImagePrune {
    $result = [ordered]@{ removed = 0; freedBytes = 0; kept = 0 }
    $imagesDir = Join-Path $StateRoot 'images'
    if (-not (Test-Path -LiteralPath $imagesDir -PathType Container)) { return $result }

    $referenced = New-Object 'System.Collections.Generic.HashSet[string]'
    foreach ($dir in @((Join-Path $StateRoot 'active-theme'), (Join-Path $StateRoot 'themes'))) {
      if (-not (Test-Path -LiteralPath $dir -PathType Container)) { continue }
      foreach ($themeJson in (Get-ChildItem -LiteralPath $dir -Recurse -Filter 'theme.json' -ErrorAction SilentlyContinue)) {
        try {
          $raw = Get-Content -LiteralPath $themeJson.FullName -Raw -Encoding UTF8 | ConvertFrom-Json
          if ($raw.image) { [void]$referenced.Add("$($raw.image)") }
        } catch {}
      }
    }
    # dream-reference.jpg is the engine's own archive, not a theme's copy.
    [void]$referenced.Add('dream-reference.jpg')

    # Nothing resolved means every read failed. Pruning on that would delete the
    # background of the theme currently on screen, so do nothing instead.
    $current = Join-Path $StateRoot 'active-theme\theme.json'
    if (-not (Test-Path -LiteralPath $current -PathType Leaf)) { return $result }

    $cutoff = (Get-Date).AddMinutes(-30)
    foreach ($file in (Get-ChildItem -LiteralPath $imagesDir -File -ErrorAction SilentlyContinue)) {
      if ($referenced.Contains($file.Name)) { $result.kept += 1; continue }
      if ($file.CreationTime -gt $cutoff) { $result.kept += 1; continue }
      try {
        $size = $file.Length
        Remove-Item -LiteralPath $file.FullName -Force -ErrorAction Stop
        $result.removed += 1
        $result.freedBytes += $size
      } catch {}
    }
    return $result
  }

  function Update-Previews {
    param([string]$Directory)
    $result = [ordered]@{ generated = 0; skipped = 0; errors = @() }
    if (-not $Directory) { $result.errors += 'previewDir is empty'; return $result }
    if (-not (Test-Path -LiteralPath $Directory)) {
      New-Item -ItemType Directory -Force -Path $Directory | Out-Null
    }
    try {
      Add-Type -AssemblyName System.Drawing -ErrorAction Stop
    } catch {
      $result.errors += "System.Drawing unavailable: $($_.Exception.Message)"
      return $result
    }
    $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() |
      Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
    if (-not $codec) { $result.errors += 'no JPEG encoder available'; return $result }

    # Get-DreamSkinSavedThemes yields Id/Name/Path. Using anything else here
    # silently produced no previews at all.
    foreach ($theme in (Get-DreamSkinSavedThemes -StateRoot $StateRoot -SkipImageMetadata)) {
      try {
        $tj = Join-Path $theme.Path 'theme.json'
        if (-not (Test-Path -LiteralPath $tj)) { $result.errors += "$($theme.Id): no theme.json"; continue }
        $raw = Get-Content -LiteralPath $tj -Raw -Encoding UTF8 | ConvertFrom-Json
        if (-not $raw.image) { $result.errors += "$($theme.Id): no image field"; continue }
        $src = Join-Path $theme.Path "$($raw.image)"
        if (-not (Test-Path -LiteralPath $src)) { $result.errors += "$($theme.Id): image file missing"; continue }

        Assert-DreamSkinPart $theme.Id
        $out = Join-Path $Directory ("{0}.jpg" -f $theme.Id)
        if ((Test-Path -LiteralPath $out) -and
            ((Get-Item -LiteralPath $out).LastWriteTime -ge (Get-Item -LiteralPath $src).LastWriteTime)) {
          $result.skipped += 1
          continue
        }

        # GDI+ cannot open WebP ("Out of memory"), and market themes ship
        # `background.webp`. WIC can, through the WebpImageExtension that ships
        # with Windows, so it is the fallback rather than the first choice.
        $width = 480
        try {
          Convert-ImageWithGdiPlus -Source $src -Target $out -Width $width -Codec $codec
        } catch {
          Convert-ImageWithWic -Source $src -Target $out -Width $width
        }
        $result.generated += 1
      } catch {
        $result.errors += ("{0}: {1}" -f $theme.Id, $_.Exception.Message)
      }
    }
    return $result
  }

  # Anything that writes the theme store takes the engine's operation lock, so a
  # switch cannot read a theme while an install is still copying it in. The
  # read-only actions stay unlocked: the page polls status every couple of
  # seconds and must not be refused because some other action is running.
  # ensure-injector uses its own mutex, so this does not fight the supervisor.
  $mutating = @('switch', 'pause', 'resume', 'deactivate', 'install', 'delete', 'update', 'prune', 'refresh-previews')

  $operationLock = $null
  if ($mutating -contains $Action) {
    $operationLock = Enter-DreamSkinOperationLock -StateRoot $StateRoot
  }

  # Building the status costs about 1.6 s on top of whatever action ran -- the CIM
  # query, the CDP probe and a theme.json read for every theme. The caller needs a
  # fresh state right after a mutating action anyway, so -WithStatus folds that
  # read into the same PowerShell run instead of paying process startup twice.
  function Get-StatusPayload {
    $injectors = @(Get-InjectorProcesses)
    $browserId = Get-CurrentBrowserId
    $injectorBrowserId = $null
    if ($injectors.Count) {
      $m = [regex]::Match($injectors[0].CommandLine, '--browser-id\s+([0-9a-fA-F-]{36})')
      if ($m.Success) { $injectorBrowserId = $m.Groups[1].Value }
    }
    $codex = @(Get-CimInstance Win32_Process -Filter "Name='ChatGPT.exe'" -ErrorAction SilentlyContinue)
    $codexCdp = [bool](@($codex | Where-Object { $_.CommandLine -and $_.CommandLine -like "*remote-debugging-port=$Port*" }).Count)
    return [ordered]@{
      ok            = $true
      stateRoot     = $StateRoot
      paused        = (Test-DreamSkinPaused -StateRoot $StateRoot)
      active        = (Get-ActiveThemeId)
      themes        = @(Get-ThemeList)
      injectorCount = $injectors.Count
      injectorFresh = [bool]($browserId -and $injectorBrowserId -and ($browserId -eq $injectorBrowserId))
      codexRunning  = ($codex.Count -gt 0)
      cdpUp         = [bool]$browserId
      codexCdp      = $codexCdp
      previewDir    = $PreviewDir
    }
  }

  # Run the injector supervisor (ensure-injector.ps1) in its own powershell.exe
  # process, never under the mutating Operation lock: ensure-injector takes its
  # own Ensure lock and may run for a minute while relaunching Codex.
  function Invoke-InjectorEnsure {
    param([switch]$RelaunchCdp)
    $scriptPath = Join-Path $scripts 'ensure-injector.ps1'
    if (-not (Test-Path -LiteralPath $scriptPath -PathType Leaf)) {
      return @{ ok = $false; reason = 'ensure-injector.ps1 is not deployed' }
    }
    # Never name this $args: PowerShell fills the automatic $args array, which
    # would silently replace our argument list.
    $psArgs = @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden',
      '-File', $scriptPath, '-StateRoot', $StateRoot, '-Port', "$Port",
      '-Force', '-WaitLockMilliseconds', '45000')
    if ($RelaunchCdp) { $psArgs += '-ForceRelaunch' }
    try {
      $output = & powershell.exe @psArgs 2>&1
      $exitCode = if ($null -eq $LASTEXITCODE) { 0 } else { [int]$LASTEXITCODE }
      $lastLine = ($output | ForEach-Object { "$_" } | Where-Object { $_.Trim().StartsWith('{') } | Select-Object -Last 1)
      $parsed = $null
      if ($lastLine) { try { $parsed = $lastLine | ConvertFrom-Json -ErrorAction Stop } catch {} }
      if ($parsed -and $parsed.ok -eq $true) { return @{ ok = $true; mode = "$($parsed.mode)" } }
      $reason = if ($parsed -and $parsed.reason) { "$($parsed.reason)" } else {
        $text = ($output | ForEach-Object { "$_" }) -join ' '
        if ($exitCode -eq 3) { '另一项恢复操作正在运行，请稍后再试' }
        elseif ($text.Trim()) { $text.Trim() }
        else { "皮肤引擎恢复失败（退出码 $exitCode）" }
      }
      if ($reason.Length -gt 400) { $reason = $reason.Substring(0, 400) }
      return @{ ok = $false; reason = $reason }
    } catch {
      return @{ ok = $false; reason = "$($_.Exception.Message)" }
    }
  }

  # Validate a theme id before it is joined to the library path. The install
  # action used to trust it completely: a malformed market response could send
  # "..\..\something", write outside the library, and the failure cleanup would
  # recursively delete that path. Keep the check in one place for every action.
  function Assert-DreamSkinThemeId {
    param([Parameter(Mandatory = $true)][string]$Id)
    if ([string]::IsNullOrWhiteSpace($Id)) { Fail 'themeId is required' }
    if ($Id.Length -gt 100) { Fail 'theme id is too long' }
    if ($Id -eq '.' -or $Id -eq '..' -or $Id.EndsWith('.') -or $Id.EndsWith(' ')) {
      Fail "invalid theme id: $Id"
    }
    if ($Id -match '[\\/:*?"<>\|]' -or $Id -match '[\x00-\x1f]') {
      Fail "invalid theme id: $Id"
    }
    Assert-DreamSkinPart $Id
    $rootFull = [System.IO.Path]::GetFullPath($paths.Saved).TrimEnd('\')
    $full = [System.IO.Path]::GetFullPath((Join-Path $paths.Saved $Id))
    $inside = $full.Equals($rootFull, [System.StringComparison]::OrdinalIgnoreCase) -or
      $full.StartsWith($rootFull + '\', [System.StringComparison]::OrdinalIgnoreCase)
    if (-not $inside) { Fail "invalid theme id: $Id" }
    return $full
  }

  # Resolve a saved theme by id, refusing anything that could point outside the
  # library. The id comes from the page, so it is treated as untrusted input.
  function Resolve-SavedThemeDirectory {
    param([Parameter(Mandatory = $true)][string]$Id)
    $full = Assert-DreamSkinThemeId -Id $Id
    if (-not (Test-Path -LiteralPath $full -PathType Container)) { Fail "theme not found: $Id" }
    # A junction inside the library would let a delete escape it.
    Assert-DreamSkinNoReparseComponents -Path $full
    return $full
  }

  try {
    switch ($Action) {
    'status' {
      Write-Result (Get-StatusPayload)
    }
    'list' {
      Write-Result @{ ok = $true; themes = @(Get-ThemeList) }
    }
    'switch' {
      $dir = Assert-DreamSkinThemeId -Id $ThemeId
      if (-not (Test-Path -LiteralPath $dir -PathType Container)) { Fail "theme not found: $ThemeId" }
      $result = Use-DreamSkinSavedTheme -ThemeDirectory $dir -StateRoot $StateRoot
      Set-DreamSkinPaused -Paused $false -StateRoot $StateRoot | Out-Null
      Write-Result @{ ok = $true; active = "$($result.Theme.id)"; paused = $false }
    }
    'pause' {
      Set-DreamSkinPaused -Paused $true -StateRoot $StateRoot | Out-Null
      Write-Result @{ ok = $true; paused = $true; active = (Get-ActiveThemeId) }
    }
    'deactivate' {
      Invoke-DreamSkinDeactivation -StateRoot $StateRoot -AddedAt $AddedAt
      Write-Result @{ ok = $true; paused = $true; deactivated = $true }
    }
    'resume' {
      # Decide which recovery path applies BEFORE changing anything: is Codex
      # running with our CDP endpoint right now?
      $before = Get-StatusPayload
      $cdpReady = [bool]($before.codexCdp -and $before.cdpUp) -and -not $ForceRelaunch

      # Release the theme-store lock before calling ensure-injector.ps1, which
      # serializes on its own Ensure mutex and may take over a minute when it
      # has to relaunch Codex.
      if ($operationLock) {
        Exit-DreamSkinOperationLock -Mutex $operationLock
        $operationLock = $null
      }

      if ($cdpReady) {
        # Path A: Codex already has CDP open. Never restart Codex; unpause and
        # make sure the injector is attached to this browser instance.
        Set-DreamSkinPaused -Paused $false -StateRoot $StateRoot | Out-Null
        $ensured = Invoke-InjectorEnsure -RelaunchCdp:$false
        if (-not $ensured.ok) { Fail ("Codex 已开启 CDP，但注入器恢复失败：" + $ensured.reason) }
        $msg = if ($before.paused) { '皮肤已启用（Codex 已开启 CDP，未重启）' } else { '皮肤已重新应用（Codex 已开启 CDP，未重启）' }
        $current = Get-StatusPayload
        if (-not $current.injectorFresh) { Fail '注入器已启动但尚未绑定到当前 Codex 实例，请稍后再试' }
        Write-Result @{ ok = $true; mode = 'cdp-existing'; restarted = $false; message = $msg; paused = $current.paused; active = $current.active }
      } else {
        # Path B: Codex is running without CDP (or not running). The skin
        # cannot attach to it, so relaunch Codex with CDP via the launcher
        # instead of pretending that deleting the pause file applied a skin.
        Set-DreamSkinPaused -Paused $false -StateRoot $StateRoot | Out-Null
        $ensured = Invoke-InjectorEnsure -RelaunchCdp:$true
        if (-not $ensured.ok) {
          Fail ("Codex 当前未开启调试端口（CDP），已尝试自动以 CDP 重启恢复，但未成功：" + $ensured.reason)
        }
        $current = Get-StatusPayload
        if (-not ($current.codexCdp -and $current.cdpUp)) {
          Fail 'Codex 重启后仍未开启调试端口（CDP），皮肤无法注入，请查看 launch.log'
        }
        if (-not $current.injectorFresh) {
          Fail 'Codex 已开启调试端口，但注入器未能完成绑定，请再点一次「重新应用」'
        }
        Write-Result @{ ok = $true; mode = 'cdp-relaunched'; restarted = $true; message = '已重启 Codex 开启调试端口并应用皮肤'; paused = $current.paused; active = $current.active }
      }
    }
    'delete' {
      $directory = Resolve-SavedThemeDirectory -Id $ThemeId
      $activeId = Get-ActiveThemeId
      # Refuse rather than guess: deleting the theme that is on screen would leave
      # Codex wearing a skin whose files just vanished.
      if ($activeId -and $activeId -eq $ThemeId) {
        Fail 'this theme is in use; switch to another theme before deleting it'
      }
      Remove-Item -LiteralPath $directory -Recurse -Force -ErrorAction Stop
      if ($PreviewDir) {
        $preview = Join-Path $PreviewDir ("{0}.jpg" -f $ThemeId)
        if (Test-Path -LiteralPath $preview -PathType Leaf) {
          Remove-Item -LiteralPath $preview -Force -ErrorAction SilentlyContinue
        }
      }
      Write-Result @{ ok = $true; deleted = $ThemeId }
    }
    'update' {
      $directory = Resolve-SavedThemeDirectory -Id $ThemeId
      $loaded = Read-DreamSkinTheme -ThemeDirectory $directory -SkipImageMetadata
      # Round-trip through JSON so the object is an editable copy, not the
      # read-only view Read-DreamSkinTheme hands back.
      $theme = $loaded.Theme | ConvertTo-Json -Depth 8 | ConvertFrom-Json

      if ($PSBoundParameters.ContainsKey('Name')) {
        $clean = ("$Name").Trim()
        if (-not $clean) { Fail 'name must not be empty' }
        if ($clean.Length -gt 60) { Fail 'name is too long (max 60 characters)' }
        $theme | Add-Member -NotePropertyName name -NotePropertyValue $clean -Force
      }
      if ($PSBoundParameters.ContainsKey('Appearance')) {
        if (@('auto', 'light', 'dark') -notcontains $Appearance) {
          Fail 'appearance must be auto, light or dark'
        }
        $theme | Add-Member -NotePropertyName appearance -NotePropertyValue $Appearance -Force
      }
      if (-not $theme.art) {
        $theme | Add-Member -NotePropertyName art -NotePropertyValue ([pscustomobject]@{}) -Force
      }
      if ($PSBoundParameters.ContainsKey('TaskMode')) {
        if (@('ambient', 'full', 'off') -notcontains $TaskMode) {
          Fail 'taskMode must be ambient, full or off'
        }
        $theme.art | Add-Member -NotePropertyName taskMode -NotePropertyValue $TaskMode -Force
      }
      if ($PSBoundParameters.ContainsKey('SafeArea')) {
        if (@('left', 'right', 'none') -notcontains $SafeArea) {
          Fail 'safeArea must be left, right or none'
        }
        $theme.art | Add-Member -NotePropertyName safeArea -NotePropertyValue $SafeArea -Force
      }
      foreach ($axis in @('FocusX', 'FocusY')) {
        if (-not $PSBoundParameters.ContainsKey($axis)) { continue }
        $value = 0.0
        if (-not [double]::TryParse("$($PSBoundParameters[$axis])", [ref]$value)) {
          Fail "$axis must be a number between 0 and 1"
        }
        if ($value -lt 0 -or $value -gt 1) { Fail "$axis must be between 0 and 1" }
        $propertyName = if ($axis -eq 'FocusX') { 'focusX' } else { 'focusY' }
        $theme.art | Add-Member -NotePropertyName $propertyName -NotePropertyValue $value -Force
      }

      Write-DreamSkinTheme -ThemeDirectory $directory -Theme $theme
      # Read it back through the validator so a bad edit cannot be left in place.
      $check = Read-DreamSkinTheme -ThemeDirectory $directory -SkipImageMetadata

      # If this is the theme on screen, repaint it so the edit is visible now
      # instead of after the next switch. A paused skin stays paused.
      $applied = $false
      if ((Get-ActiveThemeId) -eq $ThemeId -and -not (Test-DreamSkinPaused -StateRoot $StateRoot)) {
        try { $null = Use-DreamSkinSavedTheme -ThemeDirectory $directory -StateRoot $StateRoot; $applied = $true } catch {}
      }
      if ($PreviewDir -and $PSBoundParameters.ContainsKey('Name')) {
        $null = Update-Previews -Directory $PreviewDir
      }

      Write-Result @{
        ok       = $true
        theme    = @{
          id         = "$($check.Theme.id)"
          name       = "$($check.Theme.name)"
          appearance = "$($check.Theme.appearance)"
          taskMode   = "$($check.Theme.art.taskMode)"
          safeArea   = "$($check.Theme.art.safeArea)"
          focusX     = $check.Theme.art.focusX
          focusY     = $check.Theme.art.focusY
        }
        applied  = $applied
      }
    }
    'refresh-previews' {
      $preview = Update-Previews -Directory $PreviewDir
      Write-Result @{ ok = $true; generated = $preview.generated; skipped = $preview.skipped; errors = @($preview.errors) }
    }
    'prune' {
      $pruned = Invoke-ImagePrune
      Write-Result @{
        ok         = $true
        removed    = $pruned.removed
        kept       = $pruned.kept
        freedBytes = $pruned.freedBytes
      }
    }
    'install' {
      $target = Assert-DreamSkinThemeId -Id $ThemeId
      if (Test-Path -LiteralPath $target) { Fail "theme already exists: $ThemeId" }
      if (-not ($SourceDir -and (Test-Path -LiteralPath $SourceDir -PathType Container)) -and
          -not ($SourceZip -and (Test-Path -LiteralPath $SourceZip -PathType Leaf))) {
        Fail 'sourceZip or sourceDir is required'
      }

      Install-DreamSkinTheme -Paths $paths -Target $target -SourceDir $SourceDir -SourceZip $SourceZip

      if ($PreviewDir) { $null = Update-Previews -Directory $PreviewDir }
      Write-Result @{ ok = $true; installed = $ThemeId }
    }
    'bootstrap' {
      $script = Join-Path $scripts 'bootstrap-dream-skin.ps1'
      if (-not (Test-Path -LiteralPath $script -PathType Leaf)) { Fail 'bootstrap script missing' }
      $json = & $script -EngineRoot $EngineRoot -StateRoot $StateRoot -PreviewDir $PreviewDir
      Write-Output ($json | Select-Object -Last 1)
      exit 0
    }
    default { Fail "unknown action: $Action" }
    }
  } finally {
    if ($operationLock) { Exit-DreamSkinOperationLock -Mutex $operationLock }
  }
} catch {
  Write-Result @{ ok = $false; error = "$($_.Exception.Message)" }
}
