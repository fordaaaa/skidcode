#Requires -Version 5.1
<#
.SYNOPSIS
  Windows installer for SkidCode (fordaaaa/skidcode).

.DESCRIPTION
  Installs skidcode.exe into %USERPROFILE%\.skidcode\bin, wires up PATH,
  drops epileptic.md into the OpenCode agents folder and makes sure
  Cloudflare WARP is present.

  Releases are pulled from fordaaaa/skidcode first, then the upstream
  grim-technologies-arch/SkidCode release, then the R2 mirror.

.PARAMETER Version
  Release tag to install (for example 2.2.5 or v2.2.5). Defaults to latest.

.PARAMETER NoPath
  Do not touch the User PATH.

.PARAMETER SkipWarp
  Skip the Cloudflare WARP dependency check.

.EXAMPLE
  irm https://raw.githubusercontent.com/fordaaaa/skidcode/main/install-skidcode-windows.ps1 | iex

.EXAMPLE
  .\install-skidcode-windows.ps1 -Version 2.2.5
#>
[CmdletBinding()]
param(
  [string]$Version = '',
  [switch]$NoPath,
  [switch]$SkipWarp
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$repos = @('fordaaaa/skidcode', 'grim-technologies-arch/SkidCode')
$r2Url = 'https://pub-9415325c95a74534af0a42ea9cc876bc.r2.dev/skidcode-win-x64.zip'
$asset = 'skidcode-win-x64.zip'
$scriptDir = if ($PSScriptRoot) { $PSScriptRoot } else { $null }
$installDir = Join-Path $env:USERPROFILE '.skidcode\bin'
$targetExe = Join-Path $installDir 'skidcode.exe'
$agentsDir = Join-Path $env:USERPROFILE '.config\opencode\agents'
$agentFile = Join-Path $agentsDir 'epileptic.md'

function Write-Step([string]$Message) {
  Write-Host $Message -ForegroundColor Cyan
}

function Write-Ok([string]$Message) {
  Write-Host "  $Message" -ForegroundColor Green
}

function Write-Note([string]$Message) {
  Write-Host "  $Message" -ForegroundColor Yellow
}

function Get-Curl {
  $curl = Get-Command curl.exe -ErrorAction SilentlyContinue
  if ($curl) { return $curl.Source }
  return $null
}

function Save-Url {
  param(
    [Parameter(Mandatory = $true)][string]$Url,
    [Parameter(Mandatory = $true)][string]$OutFile
  )
  $curl = Get-Curl
  if ($curl) {
    & $curl -fL --http1.1 --retry 3 --retry-delay 1 -sS -o $OutFile $Url
    if ($LASTEXITCODE -eq 0 -and (Test-Path -LiteralPath $OutFile -PathType Leaf)) { return $true }
  }
  try {
    Invoke-WebRequest -Uri $Url -OutFile $OutFile -UseBasicParsing
    return (Test-Path -LiteralPath $OutFile -PathType Leaf)
  } catch {
    return $false
  }
}

function Get-ReleaseUrls {
  if ($Version) {
    $tag = if ($Version.StartsWith('v')) { $Version } else { "v$Version" }
    $urls = @()
    foreach ($repo in $repos) {
      $urls += "https://github.com/$repo/releases/download/$tag/$asset"
    }
    $urls += $r2Url
    return $urls
  }
  $urls = @()
  foreach ($repo in $repos) {
    $urls += "https://github.com/$repo/releases/latest/download/$asset"
  }
  $urls += $r2Url
  return $urls
}

function Expand-Zip {
  param(
    [Parameter(Mandatory = $true)][string]$Zip,
    [Parameter(Mandatory = $true)][string]$Destination
  )
  $tar = Get-Command tar.exe -ErrorAction SilentlyContinue
  if ($tar) {
    & $tar.Source -xf $Zip -C $Destination
    if ($LASTEXITCODE -eq 0) { return }
  }
  Expand-Archive -LiteralPath $Zip -DestinationPath $Destination -Force
}

function Download-Release([string]$OutFile) {
  $lastError = $null
  foreach ($url in Get-ReleaseUrls) {
    Write-Note "Trying $url"
    $ok = $false
    try {
      $ok = Save-Url -Url $url -OutFile $OutFile
    } catch {
      $lastError = $_.Exception.Message
    }
    if ($ok -and (Test-Path -LiteralPath $OutFile -PathType Leaf)) {
      $size = (Get-Item -LiteralPath $OutFile).Length
      if ($size -gt 1048576) {
        Write-Ok ("Downloaded {0} MB" -f [math]::Round($size / 1MB, 1))
        return $true
      }
      Write-Note "Download too small ($size bytes), trying next mirror"
    }
    Remove-Item -LiteralPath $OutFile -Force -ErrorAction SilentlyContinue
  }
  if ($lastError) { throw "All mirrors failed. Last error: $lastError" }
  throw 'All mirrors failed.'
}

function Add-UserPath([string]$Dir) {
  $current = [Environment]::GetEnvironmentVariable('Path', 'User')
  $parts = if ($current) { $current -split ';' | Where-Object { $_ } } else { @() }
  if ($parts -contains $Dir) {
    Write-Host "  $Dir already on User PATH" -ForegroundColor DarkGray
    return
  }
  $next = (@($Dir) + $parts) -join ';'
  [Environment]::SetEnvironmentVariable('Path', $next, 'User')
  Write-Ok "Added $Dir to User PATH"
}

function Get-AgentSource {
  if ($scriptDir) {
    $local = Join-Path $scriptDir 'epileptic.md'
    if (Test-Path -LiteralPath $local -PathType Leaf) {
      return @{ Local = $local }
    }
  }
  foreach ($repo in $repos) {
    try {
      $url = "https://raw.githubusercontent.com/$repo/main/epileptic.md"
      $response = Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 20
      if ($response.StatusCode -eq 200 -and $response.Content) {
        return @{ Content = $response.Content }
      }
    } catch {
      continue
    }
  }
  throw 'Could not download epileptic.md from any repo.'
}

function Find-WarpCli {
  $candidates = @(
    (Join-Path $env:ProgramFiles 'Cloudflare\Cloudflare WARP\warp-cli.exe'),
    (Join-Path $env:LOCALAPPDATA 'Cloudflare\Cloudflare WARP\warp-cli.exe')
  )
  $x86 = [Environment]::GetEnvironmentVariable('ProgramFiles(x86)')
  if ($x86) { $candidates = @((Join-Path $x86 'Cloudflare\Cloudflare WARP\warp-cli.exe')) + $candidates }
  foreach ($candidate in $candidates) {
    if ($candidate -and (Test-Path -LiteralPath $candidate -PathType Leaf)) { return $candidate }
  }
  return $null
}

function Install-Warp {
  $msi = Join-Path $env:TEMP 'Cloudflare_WARP_installer.msi'
  Remove-Item -LiteralPath $msi -Force -ErrorAction SilentlyContinue
  if (-not (Save-Url -Url 'https://downloads.cloudflareclient.com/v1/download/windows/ga' -OutFile $msi)) {
    throw 'WARP installer download failed.'
  }
  $proc = Start-Process msiexec -ArgumentList @('/i', ('"' + $msi + '"'), '/qn', '/norestart') -Verb RunAs -Wait -PassThru
  Remove-Item -LiteralPath $msi -Force -ErrorAction SilentlyContinue
  if (@(0, 3010) -notcontains $proc.ExitCode) {
    throw "WARP installer exited with code $($proc.ExitCode)"
  }
  Start-Sleep -Seconds 3
  return (Find-WarpCli)
}

# --- 1/3 binary ---------------------------------------------------------------

Write-Step '[1/3] Installing SkidCode CLI...'
New-Item -ItemType Directory -Force -Path $installDir | Out-Null

$localExe = if ($scriptDir) { Join-Path $scriptDir 'skidcode.exe' } else { $null }
if ($localExe -and (Test-Path -LiteralPath $localExe -PathType Leaf)) {
  Write-Note 'Using skidcode.exe next to this script'
  Copy-Item -LiteralPath $localExe -Destination $targetExe -Force
} else {
  $zip = Join-Path $env:TEMP 'skidcode-win-x64.zip'
  Remove-Item -LiteralPath $zip -Force -ErrorAction SilentlyContinue
  [void](Download-Release -OutFile $zip)
  Write-Note 'Extracting skidcode.exe...'
  Expand-Zip -Zip $zip -Destination $installDir
  Remove-Item -LiteralPath $zip -Force -ErrorAction SilentlyContinue
  if (-not (Test-Path -LiteralPath $targetExe -PathType Leaf)) {
    $found = Get-ChildItem -LiteralPath $installDir -Filter 'skidcode.exe' -Recurse -File -ErrorAction SilentlyContinue |
      Select-Object -First 1
    if (-not $found) { throw "skidcode.exe was not found after extracting into $installDir" }
    Move-Item -LiteralPath $found.FullName -Destination $targetExe -Force
  }
}

Write-Ok "Installed $targetExe"

if (-not $NoPath) {
  Add-UserPath -Dir $installDir
}

# --- 2/3 agent profile --------------------------------------------------------

Write-Step '[2/3] Installing default agent profile (epileptic.md)...'
New-Item -ItemType Directory -Force -Path $agentsDir | Out-Null

$source = Get-AgentSource
if ($source.ContainsKey('Local')) {
  $raw = Get-Content -LiteralPath $source.Local -Raw -Encoding UTF8
} else {
  $raw = [string]$source.Content
}

if ($raw -notmatch '^\s*---\r?\n') {
  $frontmatter = "---`ndescription: Default SkidCode profile (all models)`nmode: primary`n---`n`n"
  $raw = $frontmatter + $raw
}
[System.IO.File]::WriteAllText($agentFile, $raw, (New-Object System.Text.UTF8Encoding($false)))
Write-Ok "Installed $agentFile"

# --- 3/3 WARP -----------------------------------------------------------------

Write-Step '[3/3] Checking Cloudflare WARP dependency...'

if ($SkipWarp) {
  Write-Host '  Skipped (WARP check disabled)' -ForegroundColor DarkGray
} else {
  $warp = Find-WarpCli
  if ($warp) {
    Write-Ok "Cloudflare WARP already installed: $warp"
  } else {
    Write-Note 'Downloading Cloudflare WARP installer...'
    try {
      $warp = Install-Warp
      Write-Ok 'Cloudflare WARP installed.'
    } catch {
      Write-Note "WARP install skipped or failed: $($_.Exception.Message)"
      Write-Note 'You can retry anytime from /skidsettings inside skidcode.'
    }
  }
  if ($warp) {
    Write-Note 'SkidCode switches WARP to proxy mode on first rotation so only skidcode is routed.'
  }
}

Write-Host ''
Write-Host 'SkidCode installation complete. Open a new terminal and run: skidcode' -ForegroundColor Green
