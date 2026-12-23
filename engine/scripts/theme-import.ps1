# Windows PowerShell 5.1 may inherit PowerShell 7's Expand-Archive. Read the
# entries ourselves so neither the module nor its .NET overloads are required.
function Assert-DreamSkinPart {
  param([string]$Name)
  if (-not $Name -or $Name -match '[\x00-\x1f\\/:*?"<>|]|[. ]$|^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\.|$)') {
    throw "Invalid theme path component: $Name"
  }
}

function Copy-DreamSkinStream {
  param([IO.Stream]$Source, [string]$Target, [long]$Length, $Budget)
  try {
    if ($Length -lt 0 -or $Length -gt 64MB -or $Length -gt $Budget.Remaining) { throw 'Theme package size limit exceeded.' }
    if ([IO.Path]::GetFileName($Target) -ieq 'theme.json' -and $Length -gt 1MB) { throw 'Theme metadata too large.' }
    $outFile = [IO.File]::Open($Target, 'CreateNew', 'Write', 'None')
    try {
      $count = 0L
      while (($n = $Source.Read($Budget.Buffer, 0, $Budget.Buffer.Length)) -gt 0) {
        $count += $n
        if ($count -gt $Length) { throw 'Theme entry exceeds its declared size.' }
        $outFile.Write($Budget.Buffer, 0, $n)
      }
      if ($count -ne $Length) { throw 'Truncated theme entry.' }
      $Budget.Remaining -= $count
    } finally { $outFile.Dispose() }
  } finally { $Source.Dispose() }
}

function Expand-DreamSkinArchive {
  param([string]$Path, [string]$Destination)
  Assert-DreamSkinNoReparseComponents -Path $Path
  Assert-DreamSkinNoReparseComponents -Path $Destination
  if ((Get-Item -LiteralPath $Path -ErrorAction Stop).Length -gt 64MB) { throw 'Archive too large.' }
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $archive = [IO.Compression.ZipFile]::OpenRead($Path)
  try {
    $budget = @{ Remaining = 128MB; Buffer = [byte[]]::new(65536) }
    if ($archive.Entries.Count -gt 2048) { throw 'Too many theme entries.' }
    $seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    $spellings = @{}
    foreach ($entry in $archive.Entries) {
      $name = $entry.FullName.Replace('\', '/')
      $directory = $name.EndsWith('/')
      if ($directory) { $name = $name.Substring(0, $name.Length - 1) }
      if (-not $seen.Add($name)) { throw 'Duplicate theme entry.' }
      $kind = ($entry.ExternalAttributes -shr 16) -band 0xf000
      if (($entry.ExternalAttributes -band 1024) -or $kind -notin @(0, 0x4000, 0x8000)) { throw 'Theme links and special files are unsupported.' }
      $target = $Destination
      foreach ($part in $name.Split('/')) {
        Assert-DreamSkinPart $part
        $target = [IO.Path]::Combine($target, $part)
        if ($spellings.ContainsKey($target) -and $spellings[$target] -cne $target) { throw 'Conflicting theme paths.' }
        $spellings[$target] = $target
      }
      if (-not (Test-DreamSkinPathWithin $target $Destination)) { throw 'Invalid archive entry.' }
      Assert-DreamSkinNoReparseComponents -Path $target
      if ($directory) {
        if ($entry.Length -ne 0) { throw 'Unexpected directory contents.' }
        $null = [IO.Directory]::CreateDirectory($target)
      } else {
        $null = [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($target))
        Copy-DreamSkinStream -Source $entry.Open() -Target $target -Length $entry.Length -Budget $budget
      }
    }
  } finally { $archive.Dispose() }
}

function Copy-DreamSkinThemeTree {
  param([string]$Source, [string]$Destination)
  Assert-DreamSkinNoReparseComponents -Path $Source
  if ((Test-DreamSkinPathWithin $Destination $Source) -or (Test-DreamSkinPathEqual $Destination $Source)) { throw 'Theme source contains staging directory.' }
  $budget = @{ Remaining = 128MB; Buffer = [byte[]]::new(65536) }
  $pending = [Collections.Generic.Queue[string]]::new()
  $pending.Enqueue([IO.Path]::GetFullPath($Source))
  $offset = [IO.Path]::GetFullPath($Source).TrimEnd('\').Length + 1
  $count = 0
  while ($pending.Count) {
    foreach ($file in [IO.DirectoryInfo]::new($pending.Dequeue()).EnumerateFileSystemInfos()) {
      if (++$count -gt 2048) { throw 'Too many theme entries.' }
      if ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Theme links are unsupported.' }
      Assert-DreamSkinPart $file.Name
      $target = Join-Path $Destination $file.FullName.Substring($offset)
      Assert-DreamSkinNoReparseComponents -Path $target
      if ($file -is [IO.DirectoryInfo]) {
        $null = [IO.Directory]::CreateDirectory($target)
        $pending.Enqueue($file.FullName)
      } else {
        Copy-DreamSkinStream -Source $file.OpenRead() -Target $target -Length $file.Length -Budget $budget
      }
    }
  }
}

function Install-DreamSkinTheme {
  param($Paths, [string]$Target, [string]$SourceDir, [string]$SourceZip)
  Ensure-DreamSkinManagedDirectory -Path $Paths.Saved -Root $Paths.Root
  $stage = Join-Path $Paths.Root ('.import-' + [guid]::NewGuid().ToString('N'))
  Ensure-DreamSkinManagedDirectory -Path $stage -Root $Paths.Root
  try {
    $theme = $stage
    if ($SourceDir) {
      Copy-DreamSkinThemeTree $SourceDir $stage
    } else {
      Expand-DreamSkinArchive $SourceZip $stage
      $entries = @(Get-ChildItem -LiteralPath $stage -Force)
      if ($entries.Count -eq 1 -and $entries[0].PSIsContainer) { $theme = $entries[0].FullName }
    }
    $loaded = Read-DreamSkinTheme -ThemeDirectory $theme
    # The directory, the library card and the switch command share one id.
    $id = [IO.Path]::GetFileName($Target)
    if ($loaded.Theme.id -cne $id) {
      $loaded.Theme | Add-Member -MemberType NoteProperty -Name id -Value $id -Force
      Write-DreamSkinTheme -ThemeDirectory $theme -Theme $loaded.Theme
    }
    Assert-DreamSkinNoReparseComponents -Path $Target
    [IO.Directory]::Move($theme, $Target)
  } finally {
    if (Test-Path -LiteralPath $stage) { Remove-DreamSkinRuntimeTree -Path $stage -StateRoot $Paths.Root }
  }
}
