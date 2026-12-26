# Kalpana Enterprise V2 - Multi-Channel & Printer Health Audit Script
# Run on the SHOP DESKTOP (192.168.31.242). Pass -DesktopIp / -HpWifiIp to override defaults.

param(
    [string]$DesktopIp = $env:SHOP_DESKTOP_IP,
    [string]$HpWifiIp = $env:HP_WIFI_IP,
    [int]$HpWifiPort = 9100,
    [string]$HpQueueName = "HP Laser MFP 131 133 135-138 (Wi-Fi)",
    [string]$EpsonQueueName = "EPSON L3110 Series",
    [switch]$AutoFix = $false
)

if ([string]::IsNullOrWhiteSpace($DesktopIp)) { $DesktopIp = "192.168.31.242" }
if ([string]::IsNullOrWhiteSpace($HpWifiIp)) { $HpWifiIp = "192.168.31.2" }

$root = (Get-Item $PSScriptRoot).Parent.FullName
$logDir = Join-Path $root "logs"
if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Force -Path $logDir | Out-Null }
$dailyLog = Join-Path $logDir "daily_channel_health_$(Get-Date -Format 'yyyy-MM-dd').log"

function Write-HealthLog([string]$msg, [string]$level = "INFO") {
    $timestamp = Get-Date -Format "yyyy-MM-dd HH:mm:ss"
    $line = "[$timestamp] [$level] $msg"
    Write-Host $line -ForegroundColor $(if ($level -eq "ERROR") { "Red" } elseif ($level -eq "WARN") { "Yellow" } elseif ($level -eq "PASS") { "Green" } else { "Cyan" })
    Add-Content -Path $dailyLog -Value $line -Encoding UTF8 -ErrorAction SilentlyContinue
}

function Test-TcpPort([string]$targetHost, [int]$port, [int]$timeoutMs = 1500) {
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

Write-Host "`n=================================================================" -ForegroundColor Cyan
Write-Host "  Kalpana Enterprise: Multi-Channel & Dual-Printer Health Audit  " -ForegroundColor Cyan
Write-Host "  Target Desktop: $DesktopIp | HP Wi-Fi: $HpWifiIp`:$HpWifiPort  " -ForegroundColor Cyan
Write-Host "=================================================================" -ForegroundColor Cyan

$allPassed = $true

# 1. Print Spooler & Queues
$spooler = Get-Service -Name "Spooler" -ErrorAction SilentlyContinue
if ($spooler -and $spooler.Status -eq "Running") {
    Write-HealthLog "Windows Print Spooler is RUNNING." "PASS"
} else {
    Write-HealthLog "Windows Print Spooler is NOT running!" "ERROR"
    $allPassed = $false
}

$hpQueue = Get-Printer -Name $HpQueueName -ErrorAction SilentlyContinue
$epsonQueue = Get-Printer -Name $EpsonQueueName -ErrorAction SilentlyContinue
if ($hpQueue) {
    Write-HealthLog "HP Queue [$HpQueueName] installed (Port: $($hpQueue.PortName), Status: $($hpQueue.PrinterStatus))." "PASS"
} else {
    Write-HealthLog "HP Queue [$HpQueueName] NOT installed on this PC." "ERROR"
    $allPassed = $false
}
if ($epsonQueue) {
    Write-HealthLog "Epson Queue [$EpsonQueueName] installed (Port: $($epsonQueue.PortName), Status: $($epsonQueue.PrinterStatus))." "PASS"
} else {
    Write-HealthLog "Epson Queue [$EpsonQueueName] NOT installed on this PC." "WARN"
}

if (Test-TcpPort $HpWifiIp $HpWifiPort 1500) {
    Write-HealthLog "HP Wi-Fi TCP $HpWifiIp`:$HpWifiPort is REACHABLE." "PASS"
} else {
    Write-HealthLog "HP Wi-Fi TCP $HpWifiIp`:$HpWifiPort is UNREACHABLE (B&W jobs will hold for retry)." "ERROR"
    $allPassed = $false
}

# 2. Local Print Daemon (Ports 5000 & 8082)
$p5000 = Test-TcpPort "127.0.0.1" 5000
$p8082 = Test-TcpPort "127.0.0.1" 8082
if ($p5000 -and $p8082) {
    try {
        $sw = [System.Diagnostics.Stopwatch]::StartNew()
        $health = Invoke-RestMethod -Uri "http://127.0.0.1:5000/health" -TimeoutSec 4 -UseBasicParsing -ErrorAction Stop
        $sw.Stop()
        Write-HealthLog "Local Print Daemon (5000 & 8082) ONLINE for desktop $DesktopIp (Latency: $($sw.ElapsedMilliseconds)ms)." "PASS"
    } catch {
        Write-HealthLog "Daemon ports open but /health failed: $($_.Exception.Message)" "WARN"
        $allPassed = $false
    }
} else {
    Write-HealthLog "Print Daemon OFFLINE (5000=$p5000, 8082=$p8082)." "ERROR"
    $allPassed = $false
    if ($AutoFix) {
        Write-HealthLog "Auto-starting daemon\arka_print_daemon.js..." "WARN"
        Start-Process -FilePath "cmd.exe" -ArgumentList "/c ""cd /d ""$root"" && node.exe daemon\arka_print_daemon.js""" -WindowStyle Hidden
    }
}

# 3. Cloudflare HTTPS Tunnel
$cloudflaredProc = Get-Process -Name "cloudflared" -ErrorAction SilentlyContinue
$activeTunnelUrl = $env:CLOUDFLARE_TUNNEL_URL
if ([string]::IsNullOrWhiteSpace($activeTunnelUrl)) {
    $activeJson = Join-Path $root "active_tunnel.json"
    if (Test-Path $activeJson) {
        try { $activeTunnelUrl = (Get-Content $activeJson -Raw | ConvertFrom-Json).tunnelUrl } catch {}
    }
}

if ($cloudflaredProc -and -not [string]::IsNullOrWhiteSpace($activeTunnelUrl)) {
    try {
        $sw = [System.Diagnostics.Stopwatch]::StartNew()
        $null = Invoke-RestMethod -Uri "$($activeTunnelUrl.TrimEnd('/'))/api/v1/health" -TimeoutSec 8 -UseBasicParsing -ErrorAction Stop
        $sw.Stop()
        Write-HealthLog "4G/5G Cloudflare Tunnel VERIFIED LIVE: $activeTunnelUrl ($($sw.ElapsedMilliseconds)ms)." "PASS"
    } catch {
        Write-HealthLog "Cloudflare Tunnel failed probe ($activeTunnelUrl): $($_.Exception.Message)" "ERROR"
        $allPassed = $false
    }
} else {
    Write-HealthLog "Cloudflare Tunnel not running or URL missing." "ERROR"
    $allPassed = $false
}

Write-Host "=================================================================" -ForegroundColor Cyan
if ($allPassed) {
    Write-HealthLog "OVERALL STATUS: ALL CHECKS PASSED." "PASS"
} else {
    Write-HealthLog "OVERALL STATUS: ONE OR MORE CHECKS NEED ATTENTION." "WARN"
}
