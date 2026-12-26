# Kalpana Enterprise V2 - Shop Wi-Fi Firewall Rule Setup (Run on SHOP DESKTOP 192.168.31.242)
# Allows smartphones on the PRIVATE `ARKA` shop Wi-Fi LAN to reach the local print daemon & web portal.

if (-Not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Host "Elevating permissions to configure Windows Defender Firewall..." -ForegroundColor Yellow
    Start-Process powershell.exe "-NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`"" -Verb RunAs
    exit
}

Write-Host "=================================================================" -ForegroundColor Cyan
Write-Host "  Kalpana Enterprise: Opening Shop LAN Ports (80, 5000, 8082)    " -ForegroundColor Cyan
Write-Host "  Profile: Private (ARKA Shop Wi-Fi) only                        " -ForegroundColor Cyan
Write-Host "=================================================================" -ForegroundColor Cyan

netsh advfirewall firewall delete rule name="Kalpana Print Shop Ports" 2>$null | Out-Null
netsh advfirewall firewall add rule name="Kalpana Print Shop Ports" dir=in action=allow protocol=TCP localport=80,5000,8082,3000,5173 profile=private | Out-Null

Write-Host "`n[OK] Windows Defender Firewall rule added for PRIVATE network profile." -ForegroundColor Green
Write-Host "Ensure your shop Wi-Fi profile ('ARKA') is set to Private in Windows Settings." -ForegroundColor Yellow
Read-Host -Prompt "Press Enter to exit..."
