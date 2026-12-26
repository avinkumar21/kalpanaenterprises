# Resilient 24/7 Watchdog for Kalpana Enterprises / ARKA Shop Desktop Print Station
# Monitors:
#   1. Windows Print Spooler service
#   2. ARKA Local Print Service Daemon (daemon\arka_print_daemon.js on Ports 5000 & 8082)
#   3. Cloudflare Tunnel (tools\tunnel_manager.js / cloudflared.exe)
#   4. HP Wi-Fi printer TCP reachability (default 192.168.31.2:9100 — logs state transitions only)
#   5. Optional Frontend dev server on Port 80 (only when -ManageFrontend is passed)
#
# Includes bounded restart limits so broken configs never trigger infinite crash loops.

param(
    [string]$HpWifiIp = $env:HP_WIFI_IP,
    [int]$HpWifiPort = 9100,
    [int]$PollSeconds = 20,
    [int]$MaxRestartsPerHour = 10,
    [switch]$ManageFrontend = $false
)

if ([string]::IsNullOrWhiteSpace($HpWifiIp)) { $HpWifiIp = "192.168.31.2" }

$root = (Get-Item $PSScriptRoot).Parent.FullName
$logDir = Join-Path $root "logs"
if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Force -Path $logDir | Out-Null }
$watchdogLog = Join-Path $logDir "watchdog.log"
$printLog = Join-Path $logDir "print_engine_out.log"
$tunnelOutLog = Join-Path $logDir "tunnel_manager_out.log"
$frontendLog = Join-Path $logDir "frontend_out.log"

$restartTimestamps = @{
    daemon   = New-Object System.Collections.Generic.List[datetime]
    tunnel   = New-Object System.Collections.Generic.List[datetime]
    spooler  = New-Object System.Collections.Generic.List[datetime]
    frontend = New-Object System.Collections.Generic.List[datetime]
}
$lastHpReachable = $null

function Write-Log([string]$message, [string]$level = "INFO") {
    $timestamp = Get-Date -Format "yyyy-MM-dd HH:mm:ss"
    $entry = "[$timestamp] [$level] $message"
    Add-Content -Path $watchdogLog -Value $entry -Encoding UTF8 -ErrorAction SilentlyContinue
}

function Can-Restart([string]$component) {
    $cutoff = (Get-Date).AddHours(-1)
    $list = $restartTimestamps[$component]
    for ($i = $list.Count - 1; $i -ge 0; $i--) {
        if ($list[$i] -lt $cutoff) { $list.RemoveAt($i) }
    }
    if ($list.Count -ge $MaxRestartsPerHour) {
        Write-Log "Restart budget exhausted for [$component] ($MaxRestartsPerHour/hr). Backing off to prevent crash loop." "ERROR"
        return $false
    }
    $list.Add((Get-Date))
    return $true
}

function Test-TcpPort([string]$targetHost, [int]$port, [int]$timeoutMs = 1200) {
    $tcp = $null
    try {
        $tcp = New-Object System.Net.Sockets.TcpClient
        $conn = $tcp.BeginConnect($targetHost, $port, $null, $null)
        if ($conn.AsyncWaitHandle.WaitOne($timeoutMs, $false) -and $tcp.Connected) {
            $tcp.EndConnect($conn)
            return $true
        }
        return $false
    } catch {
        return $false
    } finally {
        if ($tcp) { $tcp.Close() }
    }
}

Write-Log "Watchdog started. Root=$root | HP=$HpWifiIp`:$HpWifiPort | Poll=${PollSeconds}s | ManageFrontend=$ManageFrontend" "STARTUP"

$iteration = 0

while ($true) {
    try {
        $iteration++

        # 1. Windows Print Spooler Service
        $spooler = Get-Service -Name "Spooler" -ErrorAction SilentlyContinue
        if ($spooler -and $spooler.Status -ne "Running") {
            Write-Log "Print Spooler is [$($spooler.Status)]. Attempting restart..." "WARN"
            if (Can-Restart "spooler") {
                try {
                    Start-Service -Name "Spooler" -ErrorAction Stop
                    Write-Log "Print Spooler restarted successfully." "HEAL"
                } catch {
                    Write-Log "Could not restart Spooler (may require elevation): $($_.Exception.Message)" "ERROR"
                }
            }
        }

        # 2. ARKA Local Print Service Daemon (Port 5000 & Port 8082)
        $port5000Up = Test-TcpPort "127.0.0.1" 5000
        $port8082Up = Test-TcpPort "127.0.0.1" 8082
        if (-not ($port5000Up -and $port8082Up)) {
            Write-Log "Print Daemon unhealthy (5000=$port5000Up, 8082=$port8082Up). Restarting daemon\arka_print_daemon.js..." "WARN"
            if (Can-Restart "daemon") {
                $cmdArgs = "/c ""cd /d ""$root"" && node.exe daemon\arka_print_daemon.js >> ""$printLog"" 2>&1"""
                Start-Process -FilePath "cmd.exe" -ArgumentList $cmdArgs -WindowStyle Hidden
                Write-Log "ARKA Print Daemon relaunched." "HEAL"
                Start-Sleep -Seconds 6
            }
        }

        # 3. Cloudflare Tunnel (never kills healthy cloudflared)
        $cloudflaredUp = [bool](Get-Process -Name "cloudflared" -ErrorAction SilentlyContinue)
        if (-not $cloudflaredUp) {
            Write-Log "cloudflared.exe is not running. Launching tools\tunnel_manager.js..." "WARN"
            if (Can-Restart "tunnel") {
                $tunnelScript = Join-Path $root "tools\tunnel_manager.js"
                if (Test-Path $tunnelScript) {
                    $cmdArgs = "/c ""cd /d ""$root"" && node.exe tools\tunnel_manager.js >> ""$tunnelOutLog"" 2>&1"""
                    Start-Process -FilePath "cmd.exe" -ArgumentList $cmdArgs -WindowStyle Hidden
                    Write-Log "Tunnel manager relaunched." "HEAL"
                    Start-Sleep -Seconds 5
                }
            }
        }

        # 4. HP Wi-Fi Printer TCP Reachability (log transitions only)
        $hpReachable = Test-TcpPort $HpWifiIp $HpWifiPort 1500
        if ($null -eq $lastHpReachable -or $hpReachable -ne $lastHpReachable) {
            $stateText = if ($hpReachable) { "REACHABLE" } else { "UNREACHABLE" }
            $lvl = if ($hpReachable) { "INFO" } else { "WARN" }
            Write-Log "HP Wi-Fi Printer ($HpWifiIp`:$HpWifiPort) transitioned to $stateText." $lvl
            $lastHpReachable = $hpReachable
        }

        # 5. Optional Frontend Server on Port 80
        if ($ManageFrontend -and -not (Test-TcpPort "127.0.0.1" 80)) {
            Write-Log "Port 80 (Frontend) offline. Restarting..." "WARN"
            if (Can-Restart "frontend") {
                $uiDir = Join-Path $root "frontend"
                $cmdArgs = "/c ""cd /d ""$uiDir"" && npm.cmd run dev >> ""$frontendLog"" 2>&1"""
                Start-Process -FilePath "cmd.exe" -ArgumentList $cmdArgs -WindowStyle Hidden
                Write-Log "Frontend dev server relaunched." "HEAL"
                Start-Sleep -Seconds 6
            }
        }

        # 6. Periodic Health Audit (every ~10 minutes)
        if ($iteration % 30 -eq 0) {
            $verifyScript = Join-Path $root "tools\verify_all_channels.ps1"
            if (Test-Path $verifyScript) {
                Start-Process -FilePath "powershell.exe" -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File ""$verifyScript""" -WindowStyle Hidden
            }
        }
    } catch {
        Write-Log "Watchdog loop error: $($_.Exception.Message)" "ERROR"
    }

    Start-Sleep -Seconds $PollSeconds
}
