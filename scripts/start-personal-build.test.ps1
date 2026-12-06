$ErrorActionPreference = 'Stop'
if (!$env:PI_SCRATCH_DIR) { throw 'Set PI_SCRATCH_DIR to an existing session scratch directory.' }

$fixture = Join-Path $env:PI_SCRATCH_DIR ('personal launcher & test ! ' + [guid]::NewGuid().ToString('N'))
$checkout = Join-Path $fixture 'fixture checkout'
$scriptDir = Join-Path $checkout 'scripts'
$null = New-Item -ItemType Directory -Path $scriptDir -Force
$launcher = Join-Path $scriptDir 'start-personal-build.ps1'
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'start-personal-build.ps1') -Destination $launcher
$pnpm = Join-Path $checkout 'pnpm.cmd'
$cargoHome = Join-Path $fixture 'cargo %PATH% & cache !'
$null = New-Item -ItemType Directory -Path $cargoHome
@'
@echo off
cd
echo args=%*
if defined CARGO_HOME set CARGO_HOME
if "%2"=="--check" exit /b 0
1>&2 echo build failure on stderr
exit /b 37
'@ | Set-Content -LiteralPath $pnpm -Encoding Ascii

function Assert-RunLog {
    param([string]$Arguments, [int]$Code, [string]$ExpectedCargoHome)
    $matching = @(Get-ChildItem -LiteralPath $fixture -Directory -Filter 'pi-personal-build-*' | Where-Object {
        $file = Join-Path $_.FullName 'output.log'
        (Test-Path -LiteralPath $file) -and (Get-Content -LiteralPath $file) -contains "args=$Arguments"
    })
    if ($matching.Count -ne 1) { throw "Expected one log for '$Arguments', got $($matching.Count)." }
    $log = Get-Content -LiteralPath (Join-Path $matching[0].FullName 'output.log')
    if ($log -notcontains $checkout) { throw 'pnpm did not run in the launcher checkout.' }
    if ($ExpectedCargoHome -and $log -notcontains "CARGO_HOME=$ExpectedCargoHome") { throw 'CargoHome was not passed literally to the WMI child.' }
    if ((Get-Content -LiteralPath (Join-Path $matching[0].FullName 'exit.txt')) -ne "$Code") { throw 'Incorrect saved exit status.' }
    if ($Code -ne 0 -and $log -notcontains 'build failure on stderr') { throw 'Child stderr was not recorded.' }
}

$previousScratch = $env:PI_SCRATCH_DIR
try {
    $env:PI_SCRATCH_DIR = $fixture
    & $launcher -CheckOnly -CargoHome $cargoHome
    if ($LASTEXITCODE -ne 0) { throw 'Preflight did not return exit 0.' }
    Assert-RunLog 'dist:personal --check' 0 $cargoHome

    & $launcher
    if ($LASTEXITCODE -ne 37) { throw 'Launcher did not return the failing pnpm exit code.' }
    Assert-RunLog 'dist:personal' 37

    # Exiting the shell itself leaves no status; old results must not be reused.
    Set-Content -LiteralPath $pnpm -Value '@exit 23' -Encoding Ascii
    try {
        & $launcher
        throw 'Launcher unexpectedly accepted a missing status.'
    } catch {
        if ($_.Exception.Message -notlike '*exited without a valid pnpm exit status*') { throw }
    }
} finally {
    $env:PI_SCRATCH_DIR = $previousScratch
}
Write-Output 'WMI personal build launcher tests passed.'
