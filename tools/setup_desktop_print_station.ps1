# Shop Desktop Print Station Audit & Setup Script (Run on SHOP DESKTOP `192.168.31.242` ONLY)
# Default mode is READ-ONLY (-DryRun). Pass -Apply (as Administrator) to apply safe fixes.
#
# Usage on the shop desktop:
#   Audit only:   powershell -ExecutionPolicy Bypass -File .\tools\setup_desktop_print_station.ps1
#   Apply fixes:  powershell -ExecutionPolicy Bypass -File .\tools\setup_desktop_print_station.ps1 -Apply

param(
    [string]$ExpectedDesktopIp = "192.168.31.242",
    [string]$HpWifiIp = "192.168.31.2",
    [int]$HpWifiPort = 9100,
    [string]$HpQueueName = "HP Laser MFP 131 133 135-138 (Wi-Fi)",
    [string]$EpsonQueueName = "EPSON L3110 Series",
    [string]$WifiProfileName = "ARKA",
    [switch]$Apply = $false
)

$root = (Get-Item $PSScriptRoot).Parent.FullName
$watchdogScript = Join-Path $root "tools\kalpana_watchdog.ps1"
$taskName = "KalpanaEnterprise-AlwaysOn"

Write-Host "=================================================================" -ForegroundColor Cyan
Write-Host "  Kalpana Enterprises - SHOP DESKTOP Print Station Audit/Setup   " -ForegroundColor Cyan
Write-Host "  Mode: $(if ($Apply) { 'APPLY CHANGES' } else { 'READ-ONLY AUDIT (pass -Apply to make changes)' })" -ForegroundColor $(if ($Apply) { "Yellow" } else { "Green" })
Write-Host "=================================================================" -ForegroundColor Cyan

# 1. Host IP & Wi-Fi Profile check
$ips = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { $_.IPAddress -like "192.168.*" }
Write-Host "`n[1] Host IPv4 Addresses:" -ForegroundColor White
$ips | Format-Table InterfaceAlias, IPAddress, PrefixLength -AutoSize
$hasExpectedIp = [bool]($ips | Where-Object { $_.IPAddress -eq $ExpectedDesktopIp })
if (-not $hasExpectedIp) {
    Write-Host "  [WARN] This PC does NOT hold expected desktop IP $ExpectedDesktopIp." -ForegroundColor Yellow
    Write-Host "         If you are on your laptop, STOP here and run this on the shop desktop." -ForegroundColor Yellow
}

$profiles = Get-NetConnectionProfile -ErrorAction SilentlyContinue
Write-Host "[2] Network Profiles:" -ForegroundColor White
$profiles | Format-Table Name, InterfaceAlias, NetworkCategory -AutoSize
$wifiProf = $profiles | Where-Object { $_.Name -like "$WifiProfileName*" -and $_.NetworkCategory -ne "Private" }
if ($wifiProf -and $Apply) {
    foreach ($wp in $wifiProf) {
        Set-NetConnectionProfile -InterfaceIndex $wp.InterfaceIndex -NetworkCategory Private -ErrorAction Stop
        Write-Host "  [OK] Set '$($wp.Name)' to Private network category." -ForegroundColor Green
    }
} elseif ($wifiProf) {
    Write-Host "  [ACTION NEEDED] Set Wi-Fi profile '$($wifiProf.Name)' from Public -> Private (run with -Apply)." -ForegroundColor Yellow
}

# 2. Spooler & Default Printer Management
Write-Host "`n[3] Spooler & Windows Default Printer Setting:" -ForegroundColor White
$spooler = Get-Service -Name "Spooler"
Write-Host "  Spooler: $($spooler.Status) ($($spooler.StartType))"
$legacy = (Get-ItemProperty -Path "HKCU:\Software\Microsoft\Windows NT\CurrentVersion\Windows" -Name LegacyDefaultPrinterMode -ErrorAction SilentlyContinue).LegacyDefaultPrinterMode
Write-Host "  LegacyDefaultPrinterMode: $legacy (0 = OFF / Manual Default [recommended])"
if ($Apply -and $legacy -ne 0) {
    Set-ItemProperty -Path "HKCU:\Software\Microsoft\Windows NT\CurrentVersion\Windows" -Name LegacyDefaultPrinterMode -Value 0
    Write-Host "  [OK] Disabled 'Let Windows manage my default printer'." -ForegroundColor Green
}

# 3. Installed Queues & Ports
Write-Host "`n[4] Installed Printers:" -ForegroundColor White
Get-Printer | Format-Table Name, DriverName, PortName, PrinterStatus, Shared, Default -AutoSize
Write-Host "[5] TCP/IP & USB Ports:" -ForegroundColor White
Get-PrinterPort | Where-Object { $_.Name -match 'IP_|USB|WSD' } | Format-Table Name, PrinterHostAddress, PortNumber, PortMonitor -AutoSize

$hpQueue = Get-Printer -Name $HpQueueName -ErrorAction SilentlyContinue
if ($hpQueue) {
    Write-Host "  [OK] Found HP Wi-Fi queue: $HpQueueName (Port: $($hpQueue.PortName))" -ForegroundColor Green
    if ($hpQueue.PortName -like "*WSD*") {
        Write-Host "  [WARN] HP queue uses WSD port! Recreate on Standard TCP/IP Port $HpWifiIp (RAW 9100)." -ForegroundColor Red
    }
    if ($Apply) {
        (New-Object -ComObject WScript.Network).SetDefaultPrinter($HpQueueName)
        Write-Host "  [OK] Set '$HpQueueName' as Windows DEFAULT printer." -ForegroundColor Green
    }
} else {
    Write-Host "  [ERROR] HP Wi-Fi queue '$HpQueueName' not found!" -ForegroundColor Red
}

$epsonQueue = Get-Printer -Name $EpsonQueueName -ErrorAction SilentlyContinue
if ($epsonQueue) {
    Write-Host "  [OK] Found Epson USB queue: $EpsonQueueName (Port: $($epsonQueue.PortName))" -ForegroundColor Green
} else {
    Write-Host "  [WARN] Epson USB queue '$EpsonQueueName' not found. Plug in Epson USB cable and install EPSON L3110 driver." -ForegroundColor Yellow
}

# 4. HP Wi-Fi TCP 9100 check
Write-Host "`n[6] Testing HP Wi-Fi Printer TCP $HpWifiIp`:$HpWifiPort..." -ForegroundColor White
$tcpOk = Test-NetConnection -ComputerName $HpWifiIp -Port $HpWifiPort -InformationLevel Quiet -WarningAction SilentlyContinue
Write-Host "  TCP $HpWifiIp`:$HpWifiPort reachable: $tcpOk" -ForegroundColor $(if ($tcpOk) { "Green" } else { "Red" })

# 5. Stuck jobs
Write-Host "`n[7] Checking for Stuck Print Jobs:" -ForegroundColor White
$foundJobs = $false
Get-Printer | ForEach-Object {
    $jobs = Get-PrintJob -PrinterName $_.Name -ErrorAction SilentlyContinue
    if ($jobs) {
        $foundJobs = $true
        Write-Host "  Jobs on $($_.Name):" -ForegroundColor Yellow
        $jobs | Format-Table Id, DocumentName, JobStatus, TotalPages, SubmittedTime -AutoSize
    }
}
if (-not $foundJobs) { Write-Host "  [OK] 0 stuck jobs." -ForegroundColor Green }

# 6. Watchdog Scheduled Task path
Write-Host "`n[8] Scheduled Task '$taskName':" -ForegroundColor White
$task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($task) {
    $currentArgs = ($task.Actions | ForEach-Object { "$($_.Execute) $($_.Arguments)" }) -join " | "
    Write-Host "  Current Action: $currentArgs"
} else {
    Write-Host "  Task not registered." -ForegroundColor Yellow
}
if ($Apply) {
    if (-not (Test-Path $watchdogScript)) {
        Write-Host "  [ERROR] Watchdog script missing: $watchdogScript" -ForegroundColor Red
    } else {
        Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
        $action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument "-WindowStyle Hidden -ExecutionPolicy Bypass -File ""$watchdogScript"" -HpWifiIp $HpWifiIp -HpWifiPort $HpWifiPort" -WorkingDirectory $root
        $trigger = New-ScheduledTaskTrigger -AtLogOn
        $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
        Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Description "Kalpana Enterprises ARKA Print Station Watchdog" -Force | Out-Null
        Write-Host "  [OK] Registered '$taskName' -> $watchdogScript" -ForegroundColor Green
    }
}

Write-Host "`nDone." -ForegroundColor Cyan
