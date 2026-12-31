# Run under Windows PowerShell 5.1, using a disposable executable in both roles.
$ErrorActionPreference = 'Stop'
$root = Join-Path $env:TEMP ("Novion & " + [char]0x6d4b + [char]0x8bd5 + " " + [Guid]::NewGuid())
$passed = $false
New-Item -ItemType Directory -Path $root | Out-Null
try {
  $exe = Join-Path $root 'fixture.exe'
  $installer = Join-Path $root 'installer.exe'
  $log = Join-Path $root 'report.log'
  $script = Join-Path $root 'helper.ps1'
  $marker = Join-Path $root 'restarted'
  # TEMP and the child process can use different short/long names for the same directory.
  $cwdProbe = [IO.Path]::GetRandomFileName()
  New-Item -ItemType File -Path (Join-Path $root $cwdProbe) | Out-Null
  # Compile outside the test host so it cannot keep fixture.exe loaded.
  $compiler = Join-Path ([Runtime.InteropServices.RuntimeEnvironment]::GetRuntimeDirectory()) 'csc.exe'
  $source = Join-Path $root 'fixture.cs'
  Set-Content -LiteralPath $source -Encoding ASCII -Value @'
using System;
using System.IO;
using System.Reflection;
[assembly: AssemblyInformationalVersion("1.2.3")]
public class Fixture {
  public static int Main(string[] args) {
    string root = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
    if (args.Length == 0) {
      // Publish the marker only after its contents have been written and closed.
      string marker = Path.Combine(root, "restarted");
      File.WriteAllText(marker + ".tmp", Environment.CurrentDirectory);
      File.Move(marker + ".tmp", marker);
      return 0;
    }
    if (String.Join(" ", args) != "/S /UPDATE /D=" + root) return 91;
    return Int32.Parse(File.ReadAllText(Path.Combine(root, "result")));
  }
}
'@
  & $compiler /nologo /target:exe "/out:$exe" $source
  if ($LASTEXITCODE -ne 0) { throw "Fixture compilation failed: $LASTEXITCODE" }
  Copy-Item -LiteralPath $exe -Destination $installer
  foreach ($case in @(
    @{ code = 17; version = '1.2.3'; message = 'NSIS: exit=17' },
    @{ code = 0; version = '1.2.4'; message = 'verify-version: NSIS exit=0, ProductVersion=1.2.3' },
    @{ code = 0; version = '1.2.3'; message = 'restart: ProductVersion=1.2.3' }
  )) {
    Copy-Item "$PSScriptRoot/../src-tauri/src/update-windows.ps1" $script
    Set-Content -LiteralPath "$root/result" -Value $case.code -Encoding ASCII
    & $script -AppExe $exe -Installer $installer -Expected $case.version -AppPid 2147483647 -Diagnostic $log
    $actual = [IO.File]::ReadAllText($log)
    if ($actual -ne $case.message) { throw "Unexpected helper result: $actual" }
    for ($i = 0; $i -lt 50 -and !(Test-Path -LiteralPath $marker); $i++) {
      Start-Sleep -Milliseconds 100
    }
    if (!(Test-Path -LiteralPath $marker)) { throw "Timed out waiting for restart after $actual" }
    $restartDir = [IO.File]::ReadAllText($marker)
    if (!(Test-Path -LiteralPath (Join-Path $restartDir $cwdProbe) -PathType Leaf)) {
      throw "Wrong restart directory after $actual. Expected '$root', got '$restartDir'"
    }
    Remove-Item -LiteralPath $marker
  }
  if (Test-Path -LiteralPath $installer) { throw 'Installer not cleaned up' }
  $passed = $true
} finally {
  # The restart marker can appear just before Windows releases the executable.
  for ($attempt = 1; $attempt -le 50; $attempt++) {
    try {
      Remove-Item -LiteralPath $root -Recurse -Force
      break
    } catch {
      if ($attempt -eq 50) {
        if ($passed) { throw }
        Write-Warning "Cleanup failed for $root : $_"
        break
      }
      Start-Sleep -Milliseconds 100
    }
  }
}
