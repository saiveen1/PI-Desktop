[CmdletBinding()]
param([switch]$CheckOnly)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$scratch = if ($env:PI_SCRATCH_DIR) { $env:PI_SCRATCH_DIR } else { [IO.Path]::GetTempPath() }
$run = Join-Path (Resolve-Path -LiteralPath $scratch).ProviderPath ('pi-personal-build-' + [guid]::NewGuid().ToString('N'))
if ($run.Contains('%')) { throw 'The build scratch path must not contain percent signs (cmd.exe expands them).' }
$null = New-Item -ItemType Directory -Path $run
$batch = Join-Path $run 'build.cmd'
$log = Join-Path $run 'output.log'
$status = Join-Path $run 'exit.txt'
$option = if ($CheckOnly) { ' --check' } else { '' }
@"
@echo off
setlocal EnableExtensions DisableDelayedExpansion
set "ERRORLEVEL="
call pnpm.cmd dist:personal$option > "%~dp0output.log" 2>&1
set "buildExit=%errorlevel%"
> "%~dp0exit.txt" echo %buildExit%
exit /b %buildExit%
"@ | Set-Content -LiteralPath $batch -Encoding Ascii

# Keep PowerShell in the caller; this workstation rejects it as a WMI child.
$cmd = Join-Path ([Environment]::SystemDirectory) 'cmd.exe'
$result = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
    CommandLine = '"{0}" /d /s /v:off /c ""{1}""' -f $cmd, $batch
    CurrentDirectory = $root
}
if ($result.ReturnValue -ne 0) { throw "WMI build launch failed ($($result.ReturnValue)). Run directory: $run" }
Write-Host "WMI build PID $($result.ProcessId). Log: $log"
$process = Get-Process -Id $result.ProcessId -ErrorAction SilentlyContinue
if ($process) { Wait-Process -InputObject $process }

$code = 0
if (!(Test-Path -LiteralPath $status -PathType Leaf) -or
    ![int]::TryParse((Get-Content -LiteralPath $status -Raw), [ref]$code)) {
    throw "WMI build PID $($result.ProcessId) exited without a valid pnpm exit status. Log: $log"
}
Write-Host "pnpm exited with code $code. Log: $log"
exit $code
