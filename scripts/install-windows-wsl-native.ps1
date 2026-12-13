<#
Register ResiCart for the current Windows user's Chrome, using an existing WSL
installation. This script neither installs WSL nor copies credentials/source.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][string]$ExtensionId,
    [Parameter(Mandatory=$true)][string]$WslSourceDir,
    [Parameter(Mandatory=$true)][string]$WslTargetConfig,
    [string]$Distribution = 'Ubuntu',
    [Parameter(Mandatory=$true)][string]$WslUser,
    [string]$InstallDirectory = "$env:LOCALAPPDATA\LocalCart\native-host",
    [switch]$PlanOnly,
    [switch]$CheckOnly
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$hostName = 'com.localcart.wb_session'
if ($PlanOnly -and $CheckOnly) { throw 'NATIVE_INSTALL_ARGUMENT_INVALID' }

if ($ExtensionId -cnotmatch '\A[a-p]{32}\z' -or
    $Distribution -cnotmatch '\A[A-Za-z0-9][A-Za-z0-9._-]{0,63}\z' -or
    $WslUser -cnotmatch '\A[a-z_][a-z0-9_-]{0,31}\z') {
    throw 'NATIVE_INSTALL_ARGUMENT_INVALID'
}
foreach ($path in @($WslSourceDir, $WslTargetConfig)) {
    # These fixed launcher arguments are deliberately narrower than valid Unix
    # paths: no cmd expansion, quotes, whitespace or shell metacharacters.
    if ($path -cnotmatch '\A/[A-Za-z0-9_./-]+\z' -or
        $path.Split('/') -contains '..' -or $path.Contains('//') -or
        $path.EndsWith('/')) { throw 'NATIVE_INSTALL_WSL_PATH_INVALID' }
}
if ($InstallDirectory -cnotmatch '\A[A-Za-z]:\\[A-Za-z0-9 _().\\-]+\z' -or
    $InstallDirectory.Split('\') -contains '..') {
    throw 'NATIVE_INSTALL_DIRECTORY_INVALID'
}
$InstallDirectory = [IO.Path]::GetFullPath($InstallDirectory).TrimEnd('\')
$launcher = Join-Path $InstallDirectory "$hostName.cmd"
$manifestPath = Join-Path $InstallDirectory "$hostName.json"
$wsl = Join-Path $env:SystemRoot 'System32\wsl.exe'
$origin = "chrome-extension://$ExtensionId/"
# Chrome supplies the caller origin and, on Windows, a parent-window argument.
# Only the origin is forwarded: the POSIX host intentionally rejects extra argv.
# No stdin/stdout is read by cmd; WSL receives the binary protocol directly.
$content = "@echo off`r`nsetlocal DisableDelayedExpansion`r`n" +
    "if not `"%~1`"==`"$origin`" exit /b 2`r`n" +
    "`"$wsl`" --distribution $Distribution --user $WslUser --exec /usr/bin/python3 $WslSourceDir/scripts/localcart-wb-native.py --extension-id $ExtensionId --target-config $WslTargetConfig $origin`r`n" +
    "exit /b %errorlevel%`r`n"
$manifest = [ordered]@{
    name = $hostName
    description = 'ResiCart explicit store session import through WSL'
    path = $launcher
    type = 'stdio'
    allowed_origins = @($origin)
}
if ($PlanOnly) {
    [ordered]@{manifest=$manifest; launcher=$content; manifest_path=$manifestPath} |
        ConvertTo-Json -Depth 5 -Compress
    exit 0
}
if ($env:OS -ne 'Windows_NT' -or -not (Test-Path -LiteralPath $wsl -PathType Leaf)) {
    throw 'NATIVE_INSTALL_PLATFORM'
}
$localRoot = [IO.Path]::GetFullPath($env:LOCALAPPDATA).TrimEnd('\')
if (-not $InstallDirectory.StartsWith($localRoot + '\', [StringComparison]::OrdinalIgnoreCase)) {
    throw 'NATIVE_INSTALL_DIRECTORY_OUTSIDE_LOCALAPPDATA'
}
# Read-only WSL preflight is identical for CheckOnly and installation. Python
# receives fixed source via stdin, never a shell command or credential payload.
$check = @'
import json, os, stat, sys
from pathlib import Path
code = 'NATIVE_INSTALL_WSL_PREFLIGHT_FAILED'
try:
    code = 'NATIVE_INSTALL_PYTHON_VERSION'
    assert sys.version_info >= (3, 10)
    source, config = map(Path, sys.argv[1:])
    code = 'NATIVE_INSTALL_WSL_PATH_UNSAFE'
    for path in (source, config, source / 'scripts/localcart-wb-native.py', source / 'src/ozon_mcp/session_target.py'):
        assert not any(p.is_symlink() for p in (path, *path.parents))
    code = 'NATIVE_INSTALL_WSL_SOURCE_MISSING'
    native = source / 'scripts/localcart-wb-native.py'
    assert source.is_dir() and native.is_file() and (source / 'src/ozon_mcp/session_target.py').is_file()
    code = 'NATIVE_INSTALL_WSL_SOURCE_PERMISSIONS'
    for path in (source, native, source / 'src'):
        info = path.stat()
        assert info.st_uid == os.getuid() and not info.st_mode & 0o022
    assert not native.is_symlink() and not (source / 'scripts').is_symlink()
    code = 'NATIVE_INSTALL_WSL_CONFIG_MISSING'
    assert config.is_file()
    code = 'NATIVE_INSTALL_WSL_CONFIG_PERMISSIONS'
    info = config.stat()
    assert stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid()
    assert stat.S_IMODE(info.st_mode) == 0o600 and info.st_nlink == 1
    code = 'NATIVE_INSTALL_WSL_CONFIG_INVALID'
    sys.path.insert(0, str(source / 'src'))
    from ozon_mcp.session_target import load
    load(config)
    print(json.dumps({'ok': True, 'code': 'NATIVE_INSTALL_PREFLIGHT_OK'}))
except BaseException:
    print(json.dumps({'ok': False, 'code': code}))
    sys.exit(2)
'@
$psi = New-Object Diagnostics.ProcessStartInfo
$psi.FileName = $wsl
$psi.Arguments = "--distribution $Distribution --user $WslUser --exec /usr/bin/python3 -I -B - $WslSourceDir $WslTargetConfig"
$psi.UseShellExecute = $false
$psi.CreateNoWindow = $true
$psi.RedirectStandardInput = $true
$psi.RedirectStandardOutput = $true
$psi.RedirectStandardError = $true
$process = New-Object Diagnostics.Process
$process.StartInfo = $psi
$watch = [Diagnostics.Stopwatch]::StartNew()
$streams = @()
$started = $false
try {
    if (-not $process.Start()) { throw 'NATIVE_INSTALL_WSL_UNAVAILABLE' }
    $started = $true
    foreach ($stream in @($process.StandardOutput.BaseStream, $process.StandardError.BaseStream)) {
        $buffer = New-Object byte[] 4097
        $streams += @{stream=$stream; buffer=$buffer; count=0; done=$false; task=$stream.ReadAsync($buffer, 0, 4097)}
    }
    $process.StandardInput.WriteLine($check)
    $process.StandardInput.Close()
    while (-not ($process.HasExited -and $streams[0].done -and $streams[1].done)) {
        if ($watch.ElapsedMilliseconds -ge 30000) { throw 'NATIVE_INSTALL_WSL_TIMEOUT' }
        foreach ($s in $streams) {
            if (-not $s.done -and $s.task.IsCompleted) {
                $read = $s.task.GetAwaiter().GetResult()
                $s.count += $read
                if ($s.count -gt 4096) { throw 'NATIVE_INSTALL_WSL_REPLY_INVALID' }
                if ($read -eq 0) { $s.done = $true }
                else { $s.task = $s.stream.ReadAsync($s.buffer, $s.count, 4097-$s.count) }
            }
        }
        [Threading.Thread]::Sleep(10)
    }
    $raw = [Text.Encoding]::UTF8.GetString($streams[0].buffer, 0, $streams[0].count)
    try { $reply = $raw | ConvertFrom-Json } catch { throw 'NATIVE_INSTALL_WSL_UNAVAILABLE' }
    $allowed = @('NATIVE_INSTALL_PYTHON_VERSION', 'NATIVE_INSTALL_WSL_PATH_UNSAFE',
        'NATIVE_INSTALL_WSL_SOURCE_MISSING', 'NATIVE_INSTALL_WSL_SOURCE_PERMISSIONS',
        'NATIVE_INSTALL_WSL_CONFIG_MISSING', 'NATIVE_INSTALL_WSL_CONFIG_PERMISSIONS',
        'NATIVE_INSTALL_WSL_CONFIG_INVALID', 'NATIVE_INSTALL_WSL_PREFLIGHT_FAILED')
    if ($process.ExitCode -ne 0 -or $reply.ok -ne $true -or $reply.code -cne 'NATIVE_INSTALL_PREFLIGHT_OK') {
        if ($allowed -ccontains $reply.code) { throw $reply.code }
        throw 'NATIVE_INSTALL_WSL_UNAVAILABLE'
    }
} catch {
    $message = $_.Exception.Message
    if ($message -cnotmatch '\ANATIVE_INSTALL_[A-Z_]+\z') { $message = 'NATIVE_INSTALL_WSL_UNAVAILABLE' }
    throw $message
} finally {
    if ($started -and -not $process.HasExited) {
        $process.Kill()
        if (-not $process.WaitForExit(1000)) { throw 'NATIVE_INSTALL_WSL_PROCESS_STOP_FAILED' }
    }
    $process.Dispose()
}
if ($CheckOnly) {
    [ordered]@{checked=$true; code='NATIVE_INSTALL_PREFLIGHT_OK'; registry_written=$false} | ConvertTo-Json -Compress
    exit 0
}
# Reject reparse-point parents before creating anything. Keep pre-existing
# registrations/files intact unless their bytes already match this exact plan.
for ($p = $InstallDirectory; $p; $p = [IO.Path]::GetDirectoryName($p)) {
    if (Test-Path -LiteralPath $p) {
        $item = Get-Item -LiteralPath $p -Force
        if (-not $item.PSIsContainer -or
            ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'NATIVE_INSTALL_UNSAFE_DIRECTORY'
        }
    }
}
$registryPath = "Software\Google\Chrome\NativeMessagingHosts\$hostName"
foreach ($view in @([Microsoft.Win32.RegistryView]::Registry32, [Microsoft.Win32.RegistryView]::Registry64)) {
    $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser, $view)
    try {
        $existing = $base.OpenSubKey($registryPath)
        if ($null -ne $existing) {
            try {
                if ($existing.GetValue('') -cne $manifestPath) { throw 'NATIVE_INSTALL_EXISTING_REGISTRATION' }
            } finally { $existing.Dispose() }
        }
    } finally { $base.Dispose() }
}
$encoding = New-Object System.Text.UTF8Encoding($false)
$files = @(
    @{path=$launcher; bytes=[Text.Encoding]::ASCII.GetBytes($content)},
    @{path=$manifestPath; bytes=$encoding.GetBytes(($manifest | ConvertTo-Json -Depth 4) + "`n")}
)
foreach ($f in $files) {
    if (Test-Path -LiteralPath $f.path) {
        $item = Get-Item -LiteralPath $f.path -Force
        if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
            [Convert]::ToBase64String([IO.File]::ReadAllBytes($f.path)) -cne
            [Convert]::ToBase64String($f.bytes)) { throw 'NATIVE_INSTALL_EXISTING_FILE' }
    }
}
[IO.Directory]::CreateDirectory($InstallDirectory) | Out-Null
foreach ($f in $files) {
    if (-not (Test-Path -LiteralPath $f.path)) {
        $stream = New-Object IO.FileStream($f.path, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
        try { $stream.Write($f.bytes, 0, $f.bytes.Length); $stream.Flush($true) }
        finally { $stream.Dispose() }
    }
}
$base = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser, [Microsoft.Win32.RegistryView]::Registry64)
try {
    $key = $base.CreateSubKey($registryPath)
    try { $key.SetValue('', $manifestPath, [Microsoft.Win32.RegistryValueKind]::String) }
    finally { $key.Dispose() }
} finally { $base.Dispose() }
[ordered]@{installed=$true; host=$hostName; extension_id=$ExtensionId; manifest_path=$manifestPath} |
    ConvertTo-Json -Compress
