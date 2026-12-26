const { execFile } = require('child_process');
const path = require('path');
const fs = require('fs');
const net = require('net');
const db = require('../../../data/local_db/index.js');
const Logger = require('../../logs/logger.js');
const printConfig = require('../../../configs/print.config.js');

const HP_WIFI_STATIC_IP = printConfig.HP_WIFI_IP;
const HP_WIFI_PORT = printConfig.HP_WIFI_PORT;
const HP_PRINTER_NAME = printConfig.HP_PRINTER_NAME;
const EPSON_PRINTER_NAME = printConfig.EPSON_PRINTER_NAME;

function tcpProbe(ip, port, timeoutMs = 1200) {
    return new Promise((resolve) => {
        const sock = new net.Socket();
        let settled = false;
        const done = (ok) => {
            if (settled) return;
            settled = true;
            try { sock.destroy(); } catch {}
            resolve(ok);
        };
        sock.setTimeout(timeoutMs);
        sock.connect(port, ip, () => done(true));
        sock.on('error', () => done(false));
        sock.on('timeout', () => done(false));
    });
}

async function checkHpWifiConnectivity(ip = HP_WIFI_STATIC_IP, timeoutMs = 1200) {
    if (!ip) return false;
    if (await tcpProbe(ip, HP_WIFI_PORT, timeoutMs)) return true;
    if (HP_WIFI_PORT !== 631 && await tcpProbe(ip, 631, timeoutMs)) return true;
    return await tcpProbe(ip, 80, timeoutMs);
}

function execPowerShell(script, timeoutMs = 25000, extraEnv = {}) {
    return new Promise((resolve, reject) => {
        execFile(
            'powershell.exe',
            ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script],
            {
                timeout: timeoutMs,
                env: { ...process.env, ...extraEnv },
                maxBuffer: 10 * 1024 * 1024
            },
            (err, stdout, stderr) => {
                if (err) {
                    const detail = (stderr || stdout || err.message || '').trim();
                    return reject(new Error(detail));
                }
                resolve(stdout.trim());
            }
        );
    });
}

// Parse human page range like "1-3,5" into unique sorted 1-based page numbers bounded by totalPages
function parsePageRange(pageRange, totalPages) {
    if (!pageRange || typeof pageRange !== 'string') return null;
    const cleaned = pageRange.trim().toLowerCase();
    if (!cleaned || cleaned === 'all') return null;
    const pages = new Set();
    for (const part of cleaned.split(',')) {
        const seg = part.trim();
        if (!seg) continue;
        const rangeMatch = seg.match(/^(\d+)\s*-\s*(\d+)$/);
        if (rangeMatch) {
            const start = Math.max(1, parseInt(rangeMatch[1], 10));
            const end = Math.min(totalPages, parseInt(rangeMatch[2], 10));
            for (let p = start; p <= end; p++) pages.add(p);
        } else if (/^\d+$/.test(seg)) {
            const p = parseInt(seg, 10);
            if (p >= 1 && p <= totalPages) pages.add(p);
        }
    }
    return pages.size > 0 ? Array.from(pages).sort((a, b) => a - b) : null;
}

function isPrinterReady(printerObj) {
    if (!printerObj) return false;
    if (printerObj.isOnline === true) return true;
    const st = String(printerObj.status || '');
    return st === 'Ready' || st.startsWith('Ready ');
}

function isHpQueueName(name = '') {
    const l = name.toLowerCase();
    return l.includes('hp') || l.includes('131') || l.includes('133') || l.includes('135') || l.includes('136') || l.includes('137') || l.includes('138');
}

function isEpsonQueueName(name = '') {
    const l = name.toLowerCase();
    return l.includes('epson') || l.includes('l3110');
}

let cachedStatus = null;
let lastStatusFetchTime = 0;
let inFlightStatusPromise = null;
let consecutiveStatusFailures = 0;
let monitorTimer = null;
const CACHE_TTL_MS = 10000;
const MAX_STALE_MS = 35000;

const PrinterManager = {
    HP_WIFI_IP: HP_WIFI_STATIC_IP,
    HP_WIFI_PORT,
    HP_PRINTER_NAME,
    EPSON_PRINTER_NAME,
    checkHpWifiConnectivity,
    parsePageRange,

    async getAllPrintersLiveStatus(forceRefresh = false) {
        const now = Date.now();
        if (!forceRefresh && cachedStatus && (now - lastStatusFetchTime < CACHE_TTL_MS)) {
            return cachedStatus;
        }

        // Single-flight lock: NEVER spawn multiple concurrent powershell.exe scans on low-RAM desktops
        if (inFlightStatusPromise) {
            return inFlightStatusPromise;
        }

        // Read-only hardware & spooler audit — NEVER deletes operator print jobs during polling
        const script = `
            try {
                $printerMap = @{}
                $gp = Get-Printer -ErrorAction SilentlyContinue
                if ($gp) {
                    foreach ($p in $gp) {
                        $printerMap[$p.Name] = [PSCustomObject]@{
                            Status = $p.PrinterStatus.ToString()
                            Port = $p.PortName
                            Driver = $p.DriverName
                            Location = $p.Location
                            Shared = [bool]$p.Shared
                        }
                    }
                }

                # Check Printer/PrintQueue/USB PnP classes once (fast on low-RAM desktops)
                $pnpAll = @(Get-PnpDevice -Class 'Printer','PrintQueue','USBDevice','USB' -ErrorAction SilentlyContinue | Where-Object { $_.Present -eq $true -and $_.Status -eq 'OK' })
                $cimPrinters = Get-CimInstance -ClassName Win32_Printer -ErrorAction SilentlyContinue

                $results = @{}
                foreach ($w in $cimPrinters) {
                    $name = $w.Name
                    $gpInfo = if ($printerMap.ContainsKey($name)) { $printerMap[$name] } else { $null }
                    $gpStatus = if ($gpInfo) { $gpInfo.Status } else { 'Unknown' }
                    $location = if ($gpInfo) { $gpInfo.Location } else { $w.Location }
                    $workOffline = [bool]$w.WorkOffline
                    $printerStatus = [int]$w.PrinterStatus
                    $extendedStatus = [int]$w.ExtendedPrinterStatus
                    $portName = [string]$w.PortName

                    $isUsb = $portName -like 'USB*'
                    $pnpPresent = $false
                    if ($isUsb) {
                        $vendorToken = if ($name -match 'EPSON|L3110') { 'EPSON' } elseif ($name -match 'HP|Laser') { 'HP' } else { '' }
                        $matchedPnp = $pnpAll | Where-Object {
                            $_.FriendlyName -eq $name -or
                            $_.FriendlyName -like "*$name*" -or
                            $_.InstanceId -like "*$portName*" -or
                            ($vendorToken -and $_.Class -in @('Printer','USBDevice') -and $_.FriendlyName -like "*$vendorToken*")
                        } | Select-Object -First 1
                        $pnpPresent = [bool]$matchedPnp
                    }

                    $isOnline = $false
                    if ($isUsb) {
                        $isOnline = $pnpPresent -and (-not $workOffline) -and ($gpStatus -ne 'Offline')
                    } elseif ($portName -like 'IP_*' -or $portName -match '\\d+\\.\\d+\\.\\d+\\.\\d+' -or $name -like '*(Wi-Fi)*') {
                        $isOnline = (-not $workOffline) -and ($gpStatus -ne 'Offline')
                    } elseif ($workOffline -or $gpStatus -eq 'Offline' -or $extendedStatus -in @(7, 9, 11) -or $printerStatus -in @(2, 4, 7)) {
                        $isOnline = $false
                    } else {
                        $isOnline = $true
                    }

                    $results[$name] = [PSCustomObject]@{
                        name = $name
                        driverName = $w.DriverName
                        portName = $portName
                        location = $location
                        status = if ($isOnline) { "Ready" } else { "Offline" }
                        isOnline = $isOnline
                        pnpPresent = $pnpPresent
                        isDefault = [bool]$w.Default
                        workOffline = $workOffline
                        gpStatus = $gpStatus
                    }
                }

                @($results.Values) | ConvertTo-Json -Compress
            } catch {
                Write-Error $_.Exception.Message
                exit 1
            }
        `;

        inFlightStatusPromise = (async () => {
            try {
                const [out, isHpWifiAlive] = await Promise.all([
                    execPowerShell(script, 30000),
                    checkHpWifiConnectivity()
                ]);

                const statusMap = {};
                if (out) {
                    const parsed = JSON.parse(out);
                    const list = (Array.isArray(parsed) ? parsed : [parsed]).filter(Boolean);

                    for (const item of list) {
                        const lName = (item.name || '').toLowerCase();
                        const portName = item.portName || '';
                        const isHpWifi = lName.includes('(wi-fi)') || portName === `IP_${HP_WIFI_STATIC_IP}` || portName.includes(HP_WIFI_STATIC_IP);
                        const isHpUsb = isHpQueueName(lName) && !isHpWifi && portName.toUpperCase().startsWith('USB');
                        const isEpson = isEpsonQueueName(lName);

                        if (isHpWifi) {
                            item.connection = `Wi-Fi (${HP_WIFI_STATIC_IP}:${HP_WIFI_PORT})`;
                            item.isOnline = Boolean(isHpWifiAlive && !item.workOffline && item.gpStatus !== 'Offline');
                            item.status = item.isOnline ? 'Ready (Wi-Fi)' : 'Offline (Wi-Fi Unreachable)';
                        } else if (isHpUsb) {
                            item.connection = `USB (${portName})`;
                            item.isOnline = Boolean(item.pnpPresent && !item.workOffline);
                            item.status = item.isOnline ? 'Ready (USB Cable)' : 'Offline (USB Disconnected)';
                        } else if (isEpson) {
                            item.connection = `USB (${portName || 'Spooler'})`;
                            item.isOnline = Boolean(item.pnpPresent && !item.workOffline);
                            item.status = item.isOnline ? 'Ready (USB Spooler)' : 'Offline (USB Disconnected)';
                        }
                        statusMap[item.name] = item;
                    }
                }
                cachedStatus = statusMap;
                lastStatusFetchTime = Date.now();
                consecutiveStatusFailures = 0;
                return statusMap;
            } catch (err) {
                consecutiveStatusFailures += 1;
                const ageMs = Date.now() - lastStatusFetchTime;
                Logger.warn('PRINTER_MANAGER', `Live printer status fetch failed (#${consecutiveStatusFailures}, age=${Math.round(ageMs / 1000)}s): ${err.message}`);
                // Only keep last verified snapshot briefly during a single transient timeout;
                // if failures persist or snapshot is older than MAX_STALE_MS, honestly return empty/offline.
                if (cachedStatus && consecutiveStatusFailures < 3 && ageMs < MAX_STALE_MS) {
                    return cachedStatus;
                }
                cachedStatus = {};
                return {};
            } finally {
                inFlightStatusPromise = null;
            }
        })();

        return inFlightStatusPromise;
    },

    // Gentle single-flight background monitor so HTTP endpoints respond in <2ms with zero PowerShell stampede
    startLiveMonitor(intervalMs = 12000) {
        this.stopLiveMonitor();
        this.getAllPrintersLiveStatus(true).catch(() => {});
        monitorTimer = setInterval(() => {
            this.getAllPrintersLiveStatus(true).catch(() => {});
        }, Math.max(8000, intervalMs));
    },

    stopLiveMonitor() {
        if (monitorTimer) {
            clearInterval(monitorTimer);
            monitorTimer = null;
        }
    },

    getStatusSnapshotMeta() {
        return {
            checkedAt: lastStatusFetchTime ? new Date(lastStatusFetchTime).toISOString() : null,
            ageMs: lastStatusFetchTime ? Date.now() - lastStatusFetchTime : null,
            consecutiveFailures: consecutiveStatusFailures
        };
    },

    async validateStartupHealth() {
        const statusMap = await this.getAllPrintersLiveStatus(true);
        const installedNames = Object.keys(statusMap);
        const hpInstalled = installedNames.includes(HP_PRINTER_NAME);
        const epsonInstalled = installedNames.includes(EPSON_PRINTER_NAME);
        const hpTcpReachable = await checkHpWifiConnectivity();
        const hpEntry = statusMap[HP_PRINTER_NAME];
        const epsonEntry = statusMap[EPSON_PRINTER_NAME];

        const report = {
            configuredDefault: HP_PRINTER_NAME,
            hpInstalled,
            hpIsWindowsDefault: Boolean(hpEntry && hpEntry.isDefault),
            hpTcpReachable,
            hpIp: HP_WIFI_STATIC_IP,
            hpPort: HP_WIFI_PORT,
            hpStatus: hpEntry ? hpEntry.status : 'Not Installed',
            epsonQueue: EPSON_PRINTER_NAME,
            epsonInstalled,
            epsonStatus: epsonEntry ? epsonEntry.status : 'Not Installed',
            installedQueues: installedNames
        };

        Logger.info('PRINTER_HEALTH', `HP Queue [${HP_PRINTER_NAME}]: installed=${hpInstalled}, default=${report.hpIsWindowsDefault}, tcp9100=${hpTcpReachable} (${report.hpStatus})`);
        Logger.info('PRINTER_HEALTH', `Epson Queue [${EPSON_PRINTER_NAME}]: installed=${epsonInstalled} (${report.epsonStatus})`);
        if (!hpInstalled) {
            Logger.warn('PRINTER_HEALTH', `Configured HP Wi-Fi queue [${HP_PRINTER_NAME}] is NOT installed on this Windows host.`);
        }
        if (!epsonInstalled) {
            Logger.warn('PRINTER_HEALTH', `Configured Epson USB queue [${EPSON_PRINTER_NAME}] is NOT installed on this Windows host.`);
        }
        if (!hpTcpReachable) {
            Logger.warn('PRINTER_HEALTH', `HP Wi-Fi printer at ${HP_WIFI_STATIC_IP}:${HP_WIFI_PORT} is currently unreachable. B&W jobs will be held for retry (no silent Epson fallback).`);
        }
        return report;
    },

    async refreshPrintersList(forceRefresh = false) {
        Logger.logPrinterEvent("Scanning system for installed Windows printers with live hardware status...");
        try {
            const statusMap = await this.getAllPrintersLiveStatus(forceRefresh);
            const rawList = Object.values(statusMap);

            const unwantedKeywords = ['onenote', 'print to pdf', 'generic', 'text only', 'fax', 'xps', 'root print queue', 'virtual'];
            const physicalPrinters = rawList.filter(p => {
                const lName = (p.name || '').toLowerCase();
                const lDriver = (p.driverName || '').toLowerCase();
                return !unwantedKeywords.some(kw => lName.includes(kw) || lDriver.includes(kw));
            });

            // Prefer exact configured Wi-Fi queue for HP and exact queue for Epson (avoid WSD/Copy duplicates)
            const seenFamilies = new Map();
            for (const p of physicalPrinters) {
                const lName = (p.name || '').toLowerCase();
                const isHp = isHpQueueName(lName);
                const isEpson = isEpsonQueueName(lName);
                const familyKey = isHp ? 'HP' : (isEpson ? 'EPSON' : p.name);

                if (!seenFamilies.has(familyKey)) {
                    seenFamilies.set(familyKey, p);
                } else {
                    const existing = seenFamilies.get(familyKey);
                    const pReady = isPrinterReady(p);
                    const eReady = isPrinterReady(existing);
                    const pIsPreferred = p.name.toLowerCase() === HP_PRINTER_NAME.toLowerCase() || p.name.toLowerCase() === EPSON_PRINTER_NAME.toLowerCase();
                    // Always prefer a LIVE/ONLINE queue over an offline one so the UI reflects real hardware connectivity
                    if (pReady && !eReady) {
                        seenFamilies.set(familyKey, p);
                    } else if (pReady === eReady && pIsPreferred) {
                        seenFamilies.set(familyKey, p);
                    }
                }
            }

            const list = Array.from(seenFamilies.values()).map(p => ({
                name: p.name || 'Unknown Printer',
                driverName: p.driverName || 'Standard Driver',
                portName: p.portName || '',
                status: p.isOnline ? (p.status || 'Ready') : 'Offline',
                isOnline: Boolean(p.isOnline),
                connection: p.connection || 'USB',
                isDefault: Boolean(p.isDefault),
                isPrimary: p.name.toLowerCase() === HP_PRINTER_NAME.toLowerCase(),
                isSecondary: p.name.toLowerCase() === EPSON_PRINTER_NAME.toLowerCase(),
                isFallback: false
            }));

            // Do not overwrite store with fake "Ready" printers if none are installed locally
            if (list.length > 0) {
                db.savePrinters(list);
            }
            Logger.logPrinterEvent(`Successfully updated printer list (${list.length} physical queue(s) detected).`);
            return list;
        } catch (error) {
            Logger.warn('PRINTER_MANAGER', `System printer detection query fallback: ${error.message}`);
            return db.getPrinters();
        }
    },

    async resolveActivePrinter(targetPrinter, options = {}) {
        const settings = db.getSettings();
        const isColorRequested = Boolean(
            options.colorMode === 'Color' ||
            options.isColor === true ||
            String(options.colorMode || '').toLowerCase().includes('color')
        );

        const configuredDefault = settings.defaultPrinter && settings.defaultPrinter.includes('(Wi-Fi)')
            ? settings.defaultPrinter
            : HP_PRINTER_NAME;

        if (!targetPrinter || targetPrinter === 'default' || targetPrinter === 'auto') {
            targetPrinter = isColorRequested ? EPSON_PRINTER_NAME : configuredDefault;
        }

        const statusMap = await this.getAllPrintersLiveStatus();
        const installedList = Object.values(statusMap);
        if (!installedList || installedList.length === 0) {
            return targetPrinter;
        }

        // Strict color routing: Color jobs route to Epson L3110 USB unless explicitly overridden to another color-capable queue
        if (isColorRequested && isHpQueueName(targetPrinter)) {
            const epsonPrinter = installedList.find(p => p.name.toLowerCase() === EPSON_PRINTER_NAME.toLowerCase())
                || installedList.find(p => isEpsonQueueName(p.name));
            if (epsonPrinter) {
                Logger.info('PRINTER_MANAGER', `Color print requested: routed to [${epsonPrinter.name}].`);
                return epsonPrinter.name;
            }
        }

        const tLower = (targetPrinter || '').toLowerCase();
        const isHp = isHpQueueName(tLower);
        const isEpson = isEpsonQueueName(tLower);

        if (isHp) {
            const wifiQueue = installedList.find(p => p.name.toLowerCase() === HP_PRINTER_NAME.toLowerCase())
                || installedList.find(p => isHpQueueName(p.name) && (p.name.toLowerCase().includes('(wi-fi)') || (p.portName || '').includes(HP_WIFI_STATIC_IP)));
            if (wifiQueue && isPrinterReady(wifiQueue)) {
                return wifiQueue.name;
            }
            // Only fall back to HP USB if explicitly configured AND physically online (never falls back to Epson for B&W)
            if (printConfig.HP_FALLBACK_USB_NAME) {
                const usbQueue = installedList.find(p => p.name.toLowerCase() === printConfig.HP_FALLBACK_USB_NAME.toLowerCase() && isPrinterReady(p));
                if (usbQueue) {
                    Logger.info('PRINTER_MANAGER', `HP Wi-Fi offline; using configured HP USB fallback queue [${usbQueue.name}].`);
                    return usbQueue.name;
                }
            }
            return wifiQueue ? wifiQueue.name : HP_PRINTER_NAME;
        }

        if (isEpson) {
            const exactEpson = installedList.find(p => p.name.toLowerCase() === EPSON_PRINTER_NAME.toLowerCase())
                || installedList.find(p => isEpsonQueueName(p.name));
            return exactEpson ? exactEpson.name : EPSON_PRINTER_NAME;
        }

        const exactMatch = installedList.find(p => p.name.toLowerCase() === tLower);
        if (exactMatch && isPrinterReady(exactMatch)) {
            return exactMatch.name;
        }
        return exactMatch ? exactMatch.name : targetPrinter;
    },

    async testPrinter(printerName) {
        Logger.logPrinterEvent(`Dispatching real-time printer connectivity check for [${printerName}]...`);
        try {
            const statusMap = await this.getAllPrintersLiveStatus(true);
            const targetPrinter = await this.resolveActivePrinter(printerName);
            const matched = statusMap[targetPrinter] || Object.values(statusMap).find(p => p.name.toLowerCase() === (targetPrinter || '').toLowerCase());
            const isOnline = isPrinterReady(matched);
            const isInstalled = Boolean(matched);

            if (isOnline) {
                return {
                    success: true,
                    status: 'ONLINE',
                    installed: true,
                    printer: targetPrinter,
                    connection: matched.connection || '',
                    message: `Printer [${targetPrinter}] is Online and ready (${matched.connection || 'Spooler'}).`
                };
            }

            if (!isInstalled) {
                return {
                    success: false,
                    status: 'NOT_INSTALLED',
                    installed: false,
                    printer: targetPrinter,
                    message: `Printer queue [${targetPrinter}] is not installed on this Windows host.`
                };
            }

            return {
                success: false,
                status: 'OFFLINE',
                installed: true,
                printer: targetPrinter,
                connection: matched.connection || '',
                message: `Printer [${targetPrinter}] is currently offline/unreachable (${matched.status || 'Offline'}).`
            };
        } catch (error) {
            Logger.warn('PRINTER_MANAGER', `Test check failed for ${printerName}: ${error.message}`);
            return { success: false, status: 'OFFLINE', installed: false, printer: printerName, message: `Printer check failed: ${error.message}` };
        }
    },

    async printFile(filePath, printerName = null, copies = 1, options = {}) {
        if (!fs.existsSync(filePath)) {
            throw new Error(`Target file to print not found: ${filePath}`);
        }

        const safeCopies = Math.min(Math.max(parseInt(copies, 10) || 1, 1), printConfig.MAX_COPIES);
        const isColor = Boolean(
            options.colorMode === 'Color' ||
            options.isColor === true ||
            String(options.colorMode || '').toLowerCase().includes('color')
        );
        const paperSize = printConfig.ALLOWED_PAPER_SIZES.includes(options.paperSize) ? options.paperSize : 'A4';
        const duplexMode = printConfig.ALLOWED_DUPLEX_MODES.includes(options.duplex) ? options.duplex : 'Simplex';
        const orientation = printConfig.ALLOWED_ORIENTATIONS.includes(options.orientation) ? options.orientation : 'Auto';
        const pageRangeRaw = typeof options.pageRange === 'string' ? options.pageRange.trim() : '';
        const targetDpi = printConfig.PDF_RENDER_DPI || 300;

        const targetPrinter = await this.resolveActivePrinter(printerName, { colorMode: isColor ? 'Color' : 'BlackWhite' });

        // Pre-flight check: verify queue exists and HP Wi-Fi is reachable before spooling
        const check = await this.testPrinter(targetPrinter);
        if (!check.success) {
            throw new Error(`Printer [${targetPrinter}] is ${check.status}: ${check.message}`);
        }

        Logger.logPrinting(`Spooling [${path.basename(filePath)}] -> [${targetPrinter}] (${safeCopies}x, ${isColor ? 'Color' : 'B&W'}, ${paperSize}, ${duplexMode}, ${orientation}${pageRangeRaw ? `, pages: ${pageRangeRaw}` : ''})`);

        const absPath = path.resolve(filePath);
        const ext = path.extname(absPath).toLowerCase();

        // Pass all dynamic values via environment variables to avoid PowerShell quoting/injection bugs
        const psEnv = {
            ARKA_FILE_PATH: absPath,
            ARKA_PRINTER_NAME: targetPrinter,
            ARKA_COPIES: String(safeCopies),
            ARKA_COLOR: isColor ? 'true' : 'false',
            ARKA_PAPER_SIZE: paperSize,
            ARKA_DUPLEX: duplexMode,
            ARKA_ORIENTATION: orientation,
            ARKA_PAGE_RANGE: pageRangeRaw,
            ARKA_RENDER_DPI: String(targetDpi)
        };

        let script = '';

        const commonSetupBlock = `
            $ErrorActionPreference = 'Stop'
            $targetPrinter = $env:ARKA_PRINTER_NAME
            $filePath = $env:ARKA_FILE_PATH
            $copies = [int]$env:ARKA_COPIES
            $isColor = ($env:ARKA_COLOR -eq 'true')
            $paperName = $env:ARKA_PAPER_SIZE
            $duplexMode = $env:ARKA_DUPLEX
            $orientPref = $env:ARKA_ORIENTATION
            $pageRangeRaw = $env:ARKA_PAGE_RANGE
            $renderDpi = [int]$env:ARKA_RENDER_DPI

            Add-Type -AssemblyName System.Drawing
            $pd = New-Object System.Drawing.Printing.PrintDocument
            $pd.PrinterSettings.PrinterName = $targetPrinter
            if (-not $pd.PrinterSettings.IsValid) {
                throw "Windows reports printer queue '$targetPrinter' is invalid or not installed."
            }
            $pd.PrinterSettings.Copies = $copies
            $pd.DefaultPageSettings.Color = $isColor
            try { $pd.PrinterSettings.DefaultPageSettings.Color = $isColor } catch {}

            if ($duplexMode -eq 'Vertical' -and $pd.PrinterSettings.CanDuplex) {
                $pd.PrinterSettings.Duplex = [System.Drawing.Printing.Duplex]::Vertical
            } elseif ($duplexMode -eq 'Horizontal' -and $pd.PrinterSettings.CanDuplex) {
                $pd.PrinterSettings.Duplex = [System.Drawing.Printing.Duplex]::Horizontal
            } else {
                try { $pd.PrinterSettings.Duplex = [System.Drawing.Printing.Duplex]::Simplex } catch {}
            }

            $targetKind = switch ($paperName) {
                'Letter' { [System.Drawing.Printing.PaperKind]::Letter }
                'Legal'  { [System.Drawing.Printing.PaperKind]::Legal }
                default  { [System.Drawing.Printing.PaperKind]::A4 }
            }
            $matchedPaper = $pd.PrinterSettings.PaperSizes | Where-Object { $_.Kind -eq $targetKind -or $_.PaperName -like "*$paperName*" } | Select-Object -First 1
            if ($matchedPaper) {
                $pd.DefaultPageSettings.PaperSize = $matchedPaper
            }
            $pd.DefaultPageSettings.Margins = New-Object System.Drawing.Printing.Margins(0, 0, 0, 0)
            $pd.OriginAtMargins = $false
        `;

        if (['.png', '.jpg', '.jpeg', '.bmp', '.gif', '.webp'].includes(ext)) {
            script = `
                try {
                    ${commonSetupBlock}
                    $img = [System.Drawing.Image]::FromFile($filePath)
                    $isLandscape = if ($orientPref -eq 'Landscape') { $true } elseif ($orientPref -eq 'Portrait') { $false } else { $img.Width -gt $img.Height }
                    $pd.DefaultPageSettings.Landscape = $isLandscape
                    try { $pd.PrinterSettings.DefaultPageSettings.Landscape = $isLandscape } catch {}

                    $pd.add_PrintPage({
                        param($sender, $e)
                        $scale = [Math]::Min($e.PageBounds.Width / $img.Width, $e.PageBounds.Height / $img.Height)
                        $destW = [int]($img.Width * $scale)
                        $destH = [int]($img.Height * $scale)
                        $destX = [int]($e.PageBounds.X + ($e.PageBounds.Width - $destW) / 2)
                        $destY = [int]($e.PageBounds.Y + ($e.PageBounds.Height - $destH) / 2)
                        $e.Graphics.DrawImage($img, $destX, $destY, $destW, $destH)
                        $e.HasMorePages = $false
                    })
                    $pd.Print()
                    $img.Dispose()
                    $pd.Dispose()
                    Write-Output "PRINT_SUCCESS"
                } catch {
                    Write-Error $_.Exception.Message
                    exit 1
                }
            `;
        } else if (ext === '.pdf') {
            script = `
                try {
                    ${commonSetupBlock}
                    Add-Type -AssemblyName System.Runtime.WindowsRuntime

                    $asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1' })[0]
                    Function AwaitWinRt($WinRtTask, $ResultType) {
                        $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
                        $netTask = $asTask.Invoke($null, @($WinRtTask))
                        $netTask.Wait(-1) | Out-Null
                        return $netTask.Result
                    }

                    $asActionTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction' })[0]
                    Function AwaitWinRtAction($WinRtTask) {
                        $netTask = $asActionTask.Invoke($null, @($WinRtTask))
                        $netTask.Wait(-1) | Out-Null
                    }

                    [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime] | Out-Null
                    [Windows.Data.Pdf.PdfDocument, Windows.Data.Pdf, ContentType = WindowsRuntime] | Out-Null
                    [Windows.Data.Pdf.PdfPageRenderOptions, Windows.Data.Pdf, ContentType = WindowsRuntime] | Out-Null
                    [Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Storage.Streams, ContentType = WindowsRuntime] | Out-Null

                    $file = AwaitWinRt ([Windows.Storage.StorageFile]::GetFileFromPathAsync($filePath)) ([Windows.Storage.StorageFile])
                    $pdfDoc = AwaitWinRt ([Windows.Data.Pdf.PdfDocument]::LoadFromFileAsync($file)) ([Windows.Data.Pdf.PdfDocument])
                    $totalPages = [int]$pdfDoc.PageCount
                    if ($totalPages -le 0) { throw "PDF has no printable pages." }

                    # Build list of 0-based page indices (respects optional pageRange like "1-3,5")
                    $pageIndices = New-Object System.Collections.Generic.List[int]
                    if (-not [string]::IsNullOrWhiteSpace($pageRangeRaw) -and $pageRangeRaw.ToLower() -ne 'all') {
                        foreach ($part in $pageRangeRaw.Split(',')) {
                            $seg = $part.Trim()
                            if ($seg -match '^(\\d+)\\s*-\\s*(\\d+)$') {
                                $s = [Math]::Max(1, [int]$Matches[1])
                                $end = [Math]::Min($totalPages, [int]$Matches[2])
                                for ($i = $s; $i -le $end; $i++) { if (-not $pageIndices.Contains($i - 1)) { $pageIndices.Add($i - 1) } }
                            } elseif ($seg -match '^\\d+$') {
                                $p = [int]$seg
                                if ($p -ge 1 -and $p -le $totalPages -and (-not $pageIndices.Contains($p - 1))) { $pageIndices.Add($p - 1) }
                            }
                        }
                    }
                    if ($pageIndices.Count -eq 0) {
                        for ($i = 0; $i -lt $totalPages; $i++) { $pageIndices.Add($i) }
                    }

                    $firstPage = $pdfDoc.GetPage($pageIndices[0])
                    $pdfIsLandscape = if ($orientPref -eq 'Landscape') { $true } elseif ($orientPref -eq 'Portrait') { $false } else { $firstPage.Size.Width -gt $firstPage.Size.Height }
                    $pd.DefaultPageSettings.Landscape = $pdfIsLandscape
                    try { $pd.PrinterSettings.DefaultPageSettings.Landscape = $pdfIsLandscape } catch {}
                    $firstPage.Dispose()

                    # Render at target DPI (capped at 3600px max edge to prevent OOM on oversized pages)
                    $scaleFactor = [Math]::Max(1.0, [Math]::Min(4.0, ($renderDpi / 96.0)))
                    $global:cursor = 0

                    $pd.add_PrintPage({
                        param($sender, $e)
                        if ($global:cursor -lt $pageIndices.Count) {
                            $idx = $pageIndices[$global:cursor]
                            $page = $pdfDoc.GetPage($idx)
                            $renderOpts = New-Object Windows.Data.Pdf.PdfPageRenderOptions
                            $targetW = [uint32][Math]::Min(3600, [Math]::Max(1200, [Math]::Round($page.Size.Width * $scaleFactor)))
                            $renderOpts.DestinationWidth = $targetW

                            $memStream = New-Object Windows.Storage.Streams.InMemoryRandomAccessStream
                            AwaitWinRtAction ($page.RenderToStreamAsync($memStream, $renderOpts))

                            $netStream = [System.IO.WindowsRuntimeStreamExtensions]::AsStream($memStream)
                            $img = [System.Drawing.Image]::FromStream($netStream)

                            $scale = [Math]::Min($e.PageBounds.Width / $img.Width, $e.PageBounds.Height / $img.Height)
                            $destW = [int]($img.Width * $scale)
                            $destH = [int]($img.Height * $scale)
                            $destX = [int]($e.PageBounds.X + ($e.PageBounds.Width - $destW) / 2)
                            $destY = [int]($e.PageBounds.Y + ($e.PageBounds.Height - $destH) / 2)
                            $e.Graphics.DrawImage($img, $destX, $destY, $destW, $destH)

                            $img.Dispose()
                            $netStream.Dispose()
                            $memStream.Dispose()
                            $page.Dispose()

                            $global:cursor++
                            $e.HasMorePages = ($global:cursor -lt $pageIndices.Count)
                        } else {
                            $e.HasMorePages = $false
                        }
                    })

                    $pd.Print()
                    $pd.Dispose()
                    Write-Output "PRINT_SUCCESS"
                } catch {
                    Write-Error $_.Exception.Message
                    exit 1
                }
            `;
        } else if (['.doc', '.docx', '.rtf'].includes(ext)) {
            script = `
                try {
                    $ErrorActionPreference = 'Stop'
                    $word = New-Object -ComObject Word.Application -ErrorAction Stop
                    $word.Visible = $false
                    $word.ActivePrinter = $env:ARKA_PRINTER_NAME
                    $doc = $word.Documents.Open($env:ARKA_FILE_PATH)
                    $copies = [int]$env:ARKA_COPIES
                    for ($i = 0; $i -lt $copies; $i++) { $doc.PrintOut() }
                    Start-Sleep -Seconds 3
                    $doc.Close($false)
                    $word.Quit()
                    Write-Output "PRINT_SUCCESS"
                } catch {
                    Write-Error $_.Exception.Message
                    exit 1
                }
            `;
        } else {
            throw new Error(`Unsupported printable file type: ${ext}`);
        }

        const execTimeout = ext === '.pdf' ? 240000 : 45000;
        await execPowerShell(script, execTimeout, psEnv);
        Logger.logPrinting(`Spooled [${path.basename(filePath)}] cleanly to [${targetPrinter}] (${safeCopies}x, ${isColor ? 'Color' : 'B&W'}, ${paperSize}, ${duplexMode}).`);

        return {
            success: true,
            printer: targetPrinter,
            copies: safeCopies,
            colorMode: isColor ? 'Color' : 'BlackWhite',
            paperSize,
            duplex: duplexMode,
            orientation,
            pageRange: pageRangeRaw || 'all',
            dpi: ext === '.pdf' ? targetDpi : null,
            mode: isColor ? 'Color Direct Hardware Spooler' : 'B&W Direct Hardware Spooler'
        };
    }
};

module.exports = PrinterManager;
