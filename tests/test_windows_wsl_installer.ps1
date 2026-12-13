<# Offline plan validation. No registry writes, merchant requests or browser. #>
param(
    [string]$WslSourceDir,
    [string]$WslTargetConfig,
    [string]$WslUser,
    [string]$Distribution = 'Ubuntu'
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$installer = Join-Path (Split-Path $PSScriptRoot -Parent) 'scripts\install-windows-wsl-native.ps1'
$argsGood = @{
    ExtensionId = 'abcdefghijklmnopabcdefghijklmnop'
    WslSourceDir = '/home/test/apps/localcart-release'
    WslTargetConfig = '/home/test/.config/localcart/session-target.json'
    WslUser = 'test'
    Distribution = 'Ubuntu'
    InstallDirectory = 'C:\Users\test\AppData\Local\LocalCart\native-host'
    PlanOnly = $true
}
$plan = (& $installer @argsGood | ConvertFrom-Json)
if ($plan.manifest.allowed_origins.Count -ne 1 -or
    $plan.manifest.allowed_origins[0] -cne 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/' -or
    $plan.manifest.type -cne 'stdio' -or
    $plan.launcher.Contains('%*') -or
    -not $plan.launcher.Contains('--distribution Ubuntu --user test --exec /usr/bin/python3 /home/test/apps/localcart-release/scripts/localcart-wb-native.py') -or
    -not $plan.launcher.Contains('--target-config /home/test/.config/localcart/session-target.json chrome-extension://abcdefghijklmnopabcdefghijklmnop/') -or
    -not $plan.launcher.StartsWith("@echo off`r`nsetlocal DisableDelayedExpansion`r`n")) {
    throw 'PLAN_CONTRACT_FAILED'
}
$cases = @(
    @{ExtensionId='abcdefghijklmnopabcdefghijklmnox'},
    @{ExtensionId='*'},
    @{ExtensionId='abcdefghijklmnopabcdefghijklmnop' + "`n"},
    @{WslSourceDir='/home/test/a/../b'},
    @{WslSourceDir='/home/test/source & calc.exe'},
    @{WslTargetConfig='/home/test/%PATH%/config.json'},
    @{WslTargetConfig='/home/test/quote"/config.json'},
    @{WslTargetConfig='/home/test/config.json' + "`n"},
    @{Distribution='Ubuntu & calc.exe'},
    @{Distribution='Ubuntu' + "`n"},
    @{WslUser='root -e sh'},
    @{WslUser='test' + "`n"},
    @{InstallDirectory='C:\Users\test\%PATH%\native-host'},
    @{InstallDirectory='C:\Users\test\..\native-host'},
    @{InstallDirectory='\\server\share\native-host'},
    @{InstallDirectory='C:\Users\test\native-host' + "`n"}
)
foreach ($override in $cases) {
    $candidate = $argsGood.Clone()
    foreach ($key in $override.Keys) { $candidate[$key] = $override[$key] }
    $rejected = $false
    try { $null = & $installer @candidate }
    catch {
        if ($_.Exception.Message -notmatch '^NATIVE_INSTALL_') { throw }
        $rejected = $true
    }
    if (-not $rejected) { throw 'UNSAFE_PLAN_ACCEPTED' }
}
$preflightCases = 0
if ($WslSourceDir -or $WslTargetConfig -or $WslUser) {
    if (-not $WslSourceDir -or -not $WslTargetConfig -or -not $WslUser) {
        throw 'TEST_PREFLIGHT_ARGUMENTS_REQUIRED'
    }
    $check = @{
        ExtensionId=$argsGood.ExtensionId; WslSourceDir=$WslSourceDir
        WslTargetConfig=$WslTargetConfig; WslUser=$WslUser; Distribution=$Distribution; CheckOnly=$true
    }
    $result = (& $installer @check | ConvertFrom-Json)
    if ($result.checked -ne $true -or $result.registry_written -ne $false) { throw 'PREFLIGHT_SUCCESS_FAILED' }
    $checks = @(
        @{change=@{WslSourceDir=($WslSourceDir + '/localcart-installer-intentionally-absent')}; code='NATIVE_INSTALL_WSL_SOURCE_MISSING'},
        @{change=@{WslTargetConfig=($WslTargetConfig + '.localcart-installer-intentionally-absent')}; code='NATIVE_INSTALL_WSL_CONFIG_MISSING'},
        @{change=@{Distribution='ResiCart-Intentionally-Absent'}; code='NATIVE_INSTALL_WSL_UNAVAILABLE'}
    )
    foreach ($case in $checks) {
        $candidate = $check.Clone()
        foreach ($key in $case.change.Keys) { $candidate[$key] = $case.change[$key] }
        $rejected = $false
        try { $null = & $installer @candidate }
        catch {
            if ($_.Exception.Message -cne $case.code) { throw }
            $rejected = $true
        }
        if (-not $rejected) { throw 'INVALID_PREFLIGHT_ACCEPTED' }
    }
    $preflightCases = 1 + $checks.Count
}
[ordered]@{passed=$true; rejected_cases=$cases.Count; preflight_cases=$preflightCases; registry_written=$false} | ConvertTo-Json -Compress
