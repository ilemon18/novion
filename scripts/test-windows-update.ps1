# Run under Windows PowerShell 5.1, using a disposable executable in both roles.
$ErrorActionPreference = 'Stop'
$root = Join-Path $env:TEMP ("Novion & " + [char]0x6d4b + [char]0x8bd5 + " " + [Guid]::NewGuid())
New-Item -ItemType Directory -Path $root | Out-Null
try {
  $exe = Join-Path $root 'fixture.exe'
  $installer = Join-Path $root 'installer.exe'
  $log = Join-Path $root 'report.log'
  $script = Join-Path $root 'helper.ps1'
  Add-Type -OutputAssembly $exe -OutputType ConsoleApplication -TypeDefinition @'
using System;
using System.IO;
using System.Reflection;
[assembly: AssemblyInformationalVersion("1.2.3")]
public class Fixture {
  public static int Main(string[] args) {
    string root = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
    if (args.Length == 0) {
      File.WriteAllText(Path.Combine(root, "restarted"), "ok");
      return 0;
    }
    if (String.Join(" ", args) != "/S /UPDATE /D=" + root) return 91;
    return Int32.Parse(File.ReadAllText(Path.Combine(root, "result")));
  }
}
'@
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
    for ($i = 0; $i -lt 50 -and !(Test-Path -LiteralPath "$root/restarted"); $i++) {
      Start-Sleep -Milliseconds 100
    }
    Remove-Item -LiteralPath "$root/restarted"
  }
  if (Test-Path -LiteralPath $installer) { throw 'Installer not cleaned up' }
} finally {
  Remove-Item -LiteralPath $root -Recurse -Force
}
