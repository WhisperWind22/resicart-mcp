<# Real Windows cmd -> WSL binary protocol probe. No registry or merchant calls. #>
param(
    [Parameter(Mandatory=$true)][string]$WslSourceDir,
    [Parameter(Mandatory=$true)][string]$WslTargetConfig,
    [Parameter(Mandatory=$true)][string]$WslUser,
    [string]$Distribution = 'Ubuntu'
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$installer = Join-Path (Split-Path $PSScriptRoot -Parent) 'scripts\install-windows-wsl-native.ps1'
$id = 'abcdefghijklmnopabcdefghijklmnop'
$folder = Join-Path $PSScriptRoot '..\temp-host'
$plan = & $installer -ExtensionId $id -WslSourceDir $WslSourceDir -WslTargetConfig $WslTargetConfig `
    -WslUser $WslUser -Distribution $Distribution `
    -InstallDirectory ([IO.Path]::GetFullPath($folder)) -PlanOnly | ConvertFrom-Json
$launcher = $plan.manifest.path
$content = [Text.Encoding]::ASCII.GetBytes($plan.launcher)
if (Test-Path -LiteralPath $launcher) {
    if ([Convert]::ToBase64String([IO.File]::ReadAllBytes($launcher)) -cne [Convert]::ToBase64String($content)) {
        throw 'BINARY_PROBE_EXISTING_FILE'
    }
} else {
    [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($launcher)) | Out-Null
    [IO.File]::WriteAllBytes($launcher, $content)
}
function Invoke-FramedHost([string]$CallerOrigin, [byte[]]$Frame) {
    $psi = New-Object Diagnostics.ProcessStartInfo
    $psi.FileName = Join-Path $env:SystemRoot 'System32\cmd.exe'
    $psi.Arguments = '/d /s /c ""' + $launcher + '" "' + $CallerOrigin + '" --parent-window=0"'
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardInput = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $process = New-Object Diagnostics.Process
    $process.StartInfo = $psi
    $watch = [Diagnostics.Stopwatch]::StartNew()
    $started = $false
    try {
        if (-not $process.Start()) { throw 'BINARY_PROBE_START_FAILED' }
        $started = $true
        $streams = @()
        foreach ($stream in @($process.StandardOutput.BaseStream, $process.StandardError.BaseStream)) {
            $buffer = New-Object byte[] 4097
            $streams += @{stream=$stream; buffer=$buffer; count=0; done=$false; task=$stream.ReadAsync($buffer, 0, 4097)}
        }
        if ($Frame.Length) { $process.StandardInput.BaseStream.Write($Frame, 0, $Frame.Length) }
        $process.StandardInput.Close()
        while (-not ($process.HasExited -and $streams[0].done -and $streams[1].done)) {
            if ($watch.ElapsedMilliseconds -ge 15000) { throw 'BINARY_PROBE_TIMEOUT' }
            foreach ($s in $streams) {
                if (-not $s.done -and $s.task.IsCompleted) {
                    $read = $s.task.GetAwaiter().GetResult()
                    $s.count += $read
                    if ($s.count -gt 4096) { throw 'BINARY_PROBE_OUTPUT_LIMIT' }
                    if ($read -eq 0) { $s.done = $true }
                    else { $s.task = $s.stream.ReadAsync($s.buffer, $s.count, 4097-$s.count) }
                }
            }
            [Threading.Thread]::Sleep(10)
        }
        $bytes = New-Object byte[] $streams[0].count
        [Array]::Copy($streams[0].buffer, $bytes, $bytes.Length)
        return @{bytes=$bytes; exit_code=$process.ExitCode; stderr_bytes=$streams[1].count}
    } finally {
        if ($started -and -not $process.HasExited) {
            $process.Kill()
            if (-not $process.WaitForExit(1000)) { throw 'BINARY_PROBE_PROCESS_STOP_FAILED' }
        }
        $process.Dispose()
    }
}
# Pretty JSON includes physical line breaks; the string also includes Unicode
# and an escaped newline. Both streams remain binary across cmd and WSL.
$unicode = ([char]0x41A).ToString() + "`n" + [char]0x451
$payload = [Text.Encoding]::UTF8.GetBytes((@{version=1; operation='windows_transport_probe'; text=$unicode} | ConvertTo-Json))
$frame = New-Object byte[] (4+$payload.Length)
[Array]::Copy([BitConverter]::GetBytes([uint32]$payload.Length), 0, $frame, 0, 4)
[Array]::Copy($payload, 0, $frame, 4, $payload.Length)
$result = Invoke-FramedHost "chrome-extension://$id/" $frame
if ($result.bytes.Length -lt 4 -or $result.exit_code -ne 2 -or $result.stderr_bytes -ne 0) {
    $diagnosticText = [Text.Encoding]::Unicode.GetString($result.bytes)
    $code = [regex]::Match($diagnosticText, 'Wsl/[A-Za-z0-9_/-]+').Value
    [ordered]@{probe_status='failed'; stdout_bytes=$result.bytes.Length; exit_code=$result.exit_code; stderr_bytes=$result.stderr_bytes; wsl_error_code=$code} | ConvertTo-Json -Compress
    throw 'BINARY_PROBE_HOST_FAILED'
}
$length = [BitConverter]::ToUInt32($result.bytes, 0)
if ($length -ne $result.bytes.Length-4) { throw 'BINARY_PROBE_FRAME_INVALID' }
$reply = [Text.Encoding]::UTF8.GetString($result.bytes, 4, $length) | ConvertFrom-Json
if ($reply.version -ne 1 -or $reply.imported -ne $false -or $reply.live_verified -ne $false -or
    $reply.error -cne 'WB_NATIVE_INVALID_REQUEST') { throw 'BINARY_PROBE_REPLY_INVALID' }
$denied = Invoke-FramedHost 'chrome-extension://pppppppppppppppppppppppppppppppp/' (New-Object byte[] 0)
if ($denied.bytes.Length -ne 0 -or $denied.stderr_bytes -ne 0 -or $denied.exit_code -ne 2) {
    throw 'BINARY_PROBE_ORIGIN_INVALID'
}
[ordered]@{passed=$true; binary_frames=1; origin_denied=$true; registry_written=$false; merchant_requests=0} |
    ConvertTo-Json -Compress
