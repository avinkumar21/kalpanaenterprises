@echo off
title ARKA Local Print Daemon Status & Diagnostics
color 0E
cd /d "D:\Arka\kalpana-enterprises"

echo ===============================================================
echo        ARKA LOCAL PRINT SERVICE DAEMON STATUS CHECK            
echo ===============================================================
echo.

echo [1] Checking Daemon Ports...
powershell -Command "Get-NetTCPConnection -LocalPort 5000, 8082 -State Listen -ErrorAction SilentlyContinue | Select-Object LocalAddress, LocalPort, State | Format-Table -AutoSize"

echo.
echo [2] Probing REST Health Endpoint (http://localhost:5000/health)...
curl.exe -s --max-time 3 http://localhost:5000/health
echo.

echo.
echo [3] HP Printer Wi-Fi Connectivity (192.168.31.2:9100)...
powershell -NoProfile -Command "$ok = Test-NetConnection -ComputerName '192.168.31.2' -Port 9100 -InformationLevel Quiet -WarningAction SilentlyContinue; if ($ok) { Write-Host '  [OK] TCP 9100 to 192.168.31.2 SUCCEEDED (Wi-Fi Online).' -ForegroundColor Green } else { Write-Host '  [WARN] TCP 9100 to 192.168.31.2 FAILED (B&W jobs held for retry; no silent Epson fallback).' -ForegroundColor Yellow }"

echo.
echo [4] Windows Printers & Spooler Health...
powershell -Command "Get-Printer | Where-Object { $_.Name -like '*Epson*' -or $_.Name -like '*HP*' } | Select-Object Name, PortName, PrinterStatus | Format-Table -AutoSize"

echo.
echo [5] Stuck Spooler Jobs Check (0 is ideal)...
powershell -Command "$jobs = Get-PrintJob -PrinterName * -ErrorAction SilentlyContinue; if ($jobs) { $jobs | Select-Object PrinterName, ID, DocumentName, JobStatus } else { Write-Host '  [OK] No stuck print jobs in spooler queue.' -ForegroundColor Green }"

echo.
echo ===============================================================
pause
