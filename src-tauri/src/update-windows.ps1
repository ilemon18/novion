# Windows PowerShell 5.1. Rust runs a temporary copy of this file.
param(
  [Parameter(Mandatory)][string]$AppExe,
  [Parameter(Mandatory)][string]$Installer,
  [Parameter(Mandatory)][string]$Expected,
  [Parameter(Mandatory)][int]$AppPid,
  [Parameter(Mandatory)][string]$Diagnostic
)
$ErrorActionPreference = 'Stop'
$AppDir = [IO.Path]::GetDirectoryName($AppExe)
$stage = 'wait-for-exit'
$restart = $false

function Write-Diagnostic([string]$Message) {
  try { [IO.File]::WriteAllText($Diagnostic, $Message) } catch { }
}

try {
  Write-Diagnostic $stage
  $old = Get-Process -Id $AppPid -ErrorAction SilentlyContinue
  if ($old -and -not $old.WaitForExit(180000)) { throw 'timeout' }
  $restart = $true

  # Other installations can have the same image name. Only wait for this file.
  $stage = 'wait-for-file'
  $deadline = [DateTime]::UtcNow.AddSeconds(30)
  while ($true) {
    try {
      $handle = [IO.File]::Open($AppExe, 'Open', 'Read', 'None')
      $handle.Dispose()
      break
    } catch [IO.IOException] {
      if ([DateTime]::UtcNow -ge $deadline) { throw }
      Start-Sleep -Milliseconds 250
    }
  }

  $stage = 'NSIS'
  Write-Diagnostic $stage
  # Pass a single Unicode command line directly to NSIS. /D must be last,
  # without quotes, including when the install directory contains spaces.
  $options = [Diagnostics.ProcessStartInfo]::new()
  $options.FileName = $Installer
  $options.Arguments = "/S /UPDATE /D=$AppDir"
  $options.WorkingDirectory = [IO.Path]::GetTempPath()
  # Run the installer directly, independent of Shell file associations.
  $options.UseShellExecute = $false
  $probe = Join-Path $AppDir ([IO.Path]::GetRandomFileName())
  try {
    # PowerShell 5.1 needs explicit enums to distinguish FileAccess from FileSystemRights.
    [IO.FileStream]::new(
      $probe, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write,
      [IO.FileShare]::None, 1, [IO.FileOptions]::DeleteOnClose
    ).Dispose()
  } catch [UnauthorizedAccessException] {
    # Only elevation needs ShellExecute.
    $options.UseShellExecute = $true
    $options.Verb = 'RunAs'
  }
  $process = [Diagnostics.Process]::Start($options)
  $process.WaitForExit()
  if ($process.ExitCode -ne 0) { throw "exit=$($process.ExitCode)" }

  $stage = 'verify-version'
  for ($i = 0; $i -lt 80; $i++) {
    $item = Get-Item -LiteralPath $AppExe -ErrorAction SilentlyContinue
    $version = [string]$item.VersionInfo.ProductVersion
    if ($version -and ($version -split '\+')[0] -eq ($Expected -split '\+')[0]) { break }
    Start-Sleep -Milliseconds 250
  }
  if ($i -eq 80) { throw "NSIS exit=0, ProductVersion=$version" }
  Write-Diagnostic "restart: ProductVersion=$version"
  Remove-Item -LiteralPath $Installer -Force -ErrorAction SilentlyContinue
} catch {
  Write-Diagnostic ("${stage}: " + $_.Exception.Message)
} finally {
  if ($restart -and (Test-Path -LiteralPath $AppExe)) {
    try {
      $launch = [Diagnostics.ProcessStartInfo]::new()
      $launch.FileName = $AppExe
      $launch.WorkingDirectory = $AppDir
      $launch.UseShellExecute = $false
      [Diagnostics.Process]::Start($launch).Dispose()
    }
    catch { Write-Diagnostic ("restart: " + $_.Exception.Message) }
  }
  Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue
}
