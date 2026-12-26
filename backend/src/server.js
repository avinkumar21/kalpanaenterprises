const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const corsOptions = require('../../configs/cors.config.js');
const printConfig = require('../../configs/print.config.js');

const db = require('../../data/local_db/index.js');
const PrinterManager = require('../../services/print/drivers/printer_manager.js');
const PrintQueue = require('../../services/print/queue/print_queue.js');
const FolderWatcher = require('../../services/watchers/folder_watcher.js');
const EmailWatcher = require('../../services/watchers/email_watcher.js');
const { autoCropDocument } = require('../../services/image_processor/auto_crop.js');
const ChannelHealthService = require('../../services/watchers/channel_health_service.js');
const apiRouter = require('./routes/print.routes.js');

const app = express();

// Private Network Access & CORS Headers (enforced via corsOptions allowlist)
app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
    next();
});
app.use(cors(corsOptions));
app.options('*', cors(corsOptions));

app.use(express.json({ limit: `${printConfig.MAX_UPLOAD_SIZE_MB}mb` }));
app.use(express.urlencoded({ extended: true, limit: `${printConfig.MAX_UPLOAD_SIZE_MB}mb` }));

const incomingDir = printConfig.INCOMING_DIR;
const processedDir = printConfig.PROCESSED_DIR;
[incomingDir, processedDir, printConfig.ARCHIVE_DIR, printConfig.FAILED_DIR, printConfig.LOGS_DIR].forEach(dir => {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
});

const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, incomingDir),
    filename: (req, file, cb) => {
        const ext = path.extname(file.originalname || '').toLowerCase() || '.pdf';
        const cleanName = path.basename(file.originalname || 'document', ext).replace(/[^a-zA-Z0-9_-]/g, '_');
        cb(null, `${Date.now()}_${cleanName}${ext}`);
    }
});

const upload = multer({
    storage,
    limits: { fileSize: printConfig.MAX_UPLOAD_SIZE_MB * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        const ext = path.extname(file.originalname || '').toLowerCase();
        if (!ext || printConfig.ALLOWED_EXTS.includes(ext)) {
            return cb(null, true);
        }
        return cb(new Error(`Unsupported file type: ${ext}. Allowed: ${printConfig.ALLOWED_EXTS.join(', ')}`));
    }
});

// Health & Ping Endpoints for Desktop Daemon & Watchdog Detection
app.get(['/health', '/ping'], async (req, res) => {
    const hpTcpReachable = await PrinterManager.checkHpWifiConnectivity().catch(() => false);
    res.json({
        status: 'ONLINE',
        service: 'ARKA Local Print Service Daemon',
        version: '2.6.0',
        port: printConfig.PRIMARY_PORT,
        secondaryPort: printConfig.SECONDARY_PORT,
        desktopIp: printConfig.SHOP_DESKTOP_IP,
        hpPrinterName: printConfig.HP_PRINTER_NAME,
        hpWifiIp: printConfig.HP_WIFI_IP,
        hpWifiPort: printConfig.HP_WIFI_PORT,
        hpTcpReachable,
        epsonPrinterName: printConfig.EPSON_PRINTER_NAME,
        dropFolder: FolderWatcher.getDropFolder(),
        allowBwToColorFallback: printConfig.ALLOW_BW_TO_COLOR_FALLBACK,
        timestamp: new Date().toISOString()
    });
});

// REST API Endpoint: POST /print
app.post('/print', upload.single('file'), async (req, res) => {
    try {
        let filePath = '';
        let originalName = '';

        if (req.file) {
            filePath = req.file.path;
            originalName = req.file.originalname;
        } else if (req.body.filePath && fs.existsSync(req.body.filePath)) {
            filePath = req.body.filePath;
            originalName = path.basename(filePath);
        } else if (req.body.base64) {
            const cleanBase64 = req.body.base64.replace(/^data:.*?;base64,/, '');
            const buf = Buffer.from(cleanBase64, 'base64');
            if (buf.length > printConfig.MAX_UPLOAD_SIZE_MB * 1024 * 1024) {
                return res.status(413).json({ success: false, error: `File exceeds max upload limit of ${printConfig.MAX_UPLOAD_SIZE_MB}MB.` });
            }
            originalName = (req.body.filename || `job_${Date.now()}.pdf`).replace(/[^a-zA-Z0-9._-]/g, '_');
            filePath = path.join(incomingDir, `${Date.now()}_${originalName}`);
            fs.writeFileSync(filePath, buf);
        } else {
            return res.status(400).json({ success: false, error: 'No print file or data provided. Send a multipart file or base64/filePath JSON.' });
        }

        const copies = Math.min(Math.max(parseInt(req.body.copies, 10) || 1, 1), printConfig.MAX_COPIES);
        const colorMode = String(req.body.colorMode || '').toLowerCase().includes('color') ? 'Color' : 'BlackWhite';
        const paperSize = printConfig.ALLOWED_PAPER_SIZES.includes(req.body.paperSize) ? req.body.paperSize : 'A4';
        const duplex = printConfig.ALLOWED_DUPLEX_MODES.includes(req.body.duplex) ? req.body.duplex : 'Simplex';
        const orientation = printConfig.ALLOWED_ORIENTATIONS.includes(req.body.orientation) ? req.body.orientation : 'Auto';
        const pageRange = typeof req.body.pageRange === 'string' ? req.body.pageRange.trim() : '';
        const requestedPrinter = req.body.printer || null;

        const resolvedPrinter = await PrinterManager.resolveActivePrinter(requestedPrinter, { colorMode });
        const connectionUsed = resolvedPrinter.toLowerCase().includes('(wi-fi)')
            ? `Wi-Fi (${printConfig.HP_WIFI_IP}:${printConfig.HP_WIFI_PORT})`
            : 'USB (Direct Spooler)';

        console.log(`[DAEMON /print] [received] [${originalName}] => [${resolvedPrinter}] (${copies}x, ${colorMode}, ${paperSize}, ${duplex}, ${connectionUsed})`);

        const ext = path.extname(filePath).toLowerCase();
        let printTargetFile = filePath;
        if (['.png', '.jpg', '.jpeg', '.bmp', '.webp'].includes(ext)) {
            try {
                const croppedOut = path.join(processedDir, `autocrop_${Date.now()}_${path.basename(filePath)}`);
                const cropRes = await autoCropDocument(filePath, croppedOut, { colorMode });
                if (cropRes && cropRes.success) {
                    printTargetFile = croppedOut;
                }
            } catch (errCrop) {
                console.warn(`[DAEMON /print] Auto-crop skipped: ${errCrop.message}`);
            }
        }

        const printResult = await PrinterManager.printFile(printTargetFile, resolvedPrinter, copies, {
            colorMode,
            paperSize,
            duplex,
            orientation,
            pageRange
        });

        res.json({
            success: true,
            jobId: `job_${Date.now()}`,
            filename: originalName,
            printer: printResult.printer,
            connection: connectionUsed,
            copies,
            colorMode,
            paperSize,
            duplex,
            orientation,
            pageRange: pageRange || 'all',
            status: 'Printed',
            message: `Document dispatched to [${printResult.printer}] via ${connectionUsed}.`
        });
    } catch (err) {
        console.error(`[DAEMON /print ERROR] ${err.message}`);
        res.status(500).json({ success: false, error: err.message });
    }
});

app.get('/print', async (req, res) => {
    const printers = await PrinterManager.refreshPrintersList();
    res.json({
        service: 'ARKA Local Print Service Daemon',
        status: 'ONLINE',
        endpoint: `POST http://${printConfig.SHOP_DESKTOP_IP}:${printConfig.PRIMARY_PORT}/print`,
        description: 'REST API for Web App direct desktop printing',
        defaultPrinter: printConfig.HP_PRINTER_NAME,
        colorPrinter: printConfig.EPSON_PRINTER_NAME,
        printers
    });
});

// Prints API Router
app.use('/api/prints', apiRouter);

// Serve Frontend SPA Dist Bundle
const distPath = path.join(printConfig.ROOT_DIR, 'frontend', 'dist');
if (fs.existsSync(distPath)) {
    app.use(express.static(distPath));
}

// Health Check Endpoint
app.get('/api/v1/health', (req, res) => {
    res.status(200).json({
        service: 'ARKA Platform V2 – Auto Printing & Document Processing Engine',
        status: 'RUNNING_24_7',
        port: printConfig.PRIMARY_PORT,
        secondaryPort: printConfig.SECONDARY_PORT,
        desktopIp: printConfig.SHOP_DESKTOP_IP,
        timestamp: new Date().toISOString()
    });
});

// Catch-all SPA router
app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api/') || req.path.startsWith('/storage/') || req.path === '/print') {
        return next();
    }
    if (fs.existsSync(path.join(distPath, 'index.html'))) {
        return res.sendFile(path.join(distPath, 'index.html'));
    }
    res.redirect('/api/v1/health');
});

// Centralized Error Handling Middleware
app.use((err, req, res, next) => {
    console.error(`[ERROR] ${new Date().toISOString()} - ${err.message}`);
    res.status(err.code === 'LIMIT_FILE_SIZE' ? 413 : 500).json({
        status: 'error',
        message: err.code === 'LIMIT_FILE_SIZE'
            ? `File exceeds maximum allowed size (${printConfig.MAX_UPLOAD_SIZE_MB}MB).`
            : err.message || 'Internal server error'
    });
});

const PORT = printConfig.PRIMARY_PORT;
const SECONDARY_PORT = printConfig.SECONDARY_PORT;

function monitorCloudflareTunnel() {
    if (printConfig.NAMED_TUNNEL_URL) {
        const currentSettings = db.getSettings();
        if (currentSettings.publicTunnelUrl !== printConfig.NAMED_TUNNEL_URL) {
            db.saveSettings({ ...currentSettings, publicTunnelUrl: printConfig.NAMED_TUNNEL_URL });
        }
        console.log(`[TUNNEL] Using configured Named Cloudflare Tunnel: ${printConfig.NAMED_TUNNEL_URL}`);
        return;
    }

    const check = () => {
        try {
            const tunnelLogPath = path.join(printConfig.LOGS_DIR, 'tunnel.log');
            if (fs.existsSync(tunnelLogPath)) {
                const content = fs.readFileSync(tunnelLogPath, 'utf8');
                const matches = content.match(/https:\/\/[a-zA-Z0-9-]+\.trycloudflare\.com/g);
                if (matches && matches.length > 0) {
                    const latestUrl = matches[matches.length - 1];
                    const currentSettings = db.getSettings();
                    if (currentSettings.publicTunnelUrl !== latestUrl) {
                        db.saveSettings({ ...currentSettings, publicTunnelUrl: latestUrl });
                        console.log(`[TUNNEL] Detected active Cloudflare HTTPS Tunnel: ${latestUrl}`);
                    }
                }
            }
        } catch (e) {
            console.error('[TUNNEL WATCHER ERROR]', e.message);
        }
    };
    check();
    setInterval(check, 4000);
}

function ensureCloudflareTunnel() {
    const tunnelScript = path.join(printConfig.ROOT_DIR, 'tools', 'tunnel_manager.js');
    if (!fs.existsSync(tunnelScript)) return;

    const { exec } = require('child_process');
    exec('tasklist /FI "IMAGENAME eq cloudflared.exe"', (err, stdout) => {
        if (!stdout || !stdout.includes('cloudflared.exe')) {
            console.log('[SERVER] Booting integrated Cloudflare 4G/5G Tunnel Manager...');
            try {
                const child = require('child_process').spawn('node.exe', [tunnelScript], {
                    detached: false,
                    stdio: 'inherit'
                });
                child.unref();
            } catch (e) {
                console.error('[SERVER] Failed to spawn tunnel manager:', e.message);
            }
        } else {
            console.log('[SERVER] Cloudflare Tunnel is already running in background.');
        }
    });
}

let secondaryServer = null;
const server = app.listen(PORT, '0.0.0.0', async () => {
    console.log(`=== ARKA Local Print Service Daemon Booted on Port ${PORT} (Desktop Target: ${printConfig.SHOP_DESKTOP_IP}) ===`);

    try {
        secondaryServer = app.listen(SECONDARY_PORT, '0.0.0.0', () => {
            console.log(`=== ARKA Secondary Port ${SECONDARY_PORT} Active ===`);
        });
    } catch (e) {
        console.warn(`Could not bind secondary port ${SECONDARY_PORT}: ${e.message}`);
    }

    await PrinterManager.validateStartupHealth();
    await PrinterManager.refreshPrintersList(false);
    PrinterManager.startLiveMonitor(12000);
    PrintQueue.start(2500);
    FolderWatcher.start();
    EmailWatcher.start();
    ChannelHealthService.start(20000);
    monitorCloudflareTunnel();
    ensureCloudflareTunnel();
});

function handleShutdown(signal) {
    console.log(`Received shutdown signal (${signal}). Shutting down gracefully...`);
    FolderWatcher.stop();
    EmailWatcher.stop();
    PrintQueue.stop();
    ChannelHealthService.stop();
    PrinterManager.stopLiveMonitor();
    if (secondaryServer) secondaryServer.close();
    server.close(() => {
        console.log('ARKA Print Engine Server terminated safely.');
        process.exit(0);
    });
}

process.on('SIGINT', () => handleShutdown('SIGINT'));
process.on('SIGTERM', () => handleShutdown('SIGTERM'));
process.on('uncaughtException', (err) => {
    console.error(`[CRITICAL] Uncaught Exception: ${err.message}\n${err.stack}`);
});
process.on('unhandledRejection', (reason) => {
    console.error(`[CRITICAL] Unhandled Promise Rejection: ${reason}`);
});
