const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const db = require('../database/index.js');
const Logger = require('../logs/logger.js');
const printConfig = require('../../configs/print.config.js');
const PrinterManager = require('../print/drivers/printer_manager.js');

const logsDir = printConfig.LOGS_DIR;
if (!fs.existsSync(logsDir)) {
    fs.mkdirSync(logsDir, { recursive: true });
}

let healthInterval = null;
let currentDiagnostics = {
    timestamp: new Date().toISOString(),
    status: 'INITIALIZING',
    channels: {
        wifi: {
            name: 'Shop Wi-Fi / Local LAN',
            status: 'CHECKING',
            url: `http://${printConfig.SHOP_DESKTOP_IP}:${printConfig.SECONDARY_PORT}/prints?kiosk=true#upload`,
            ip: printConfig.SHOP_DESKTOP_IP,
            port: printConfig.SECONDARY_PORT,
            latencyMs: 0,
            lastVerified: null,
            message: 'Initializing local listener check...'
        },
        mobile_tunnel: {
            name: '4G/5G Cellular Web Tunnel',
            status: 'CHECKING',
            url: '',
            latencyMs: 0,
            lastVerified: null,
            verified: false,
            message: 'Initializing Cloudflare relay probe...'
        },
        email: {
            name: '4G/5G Email Intake Drop',
            status: 'READY',
            email: printConfig.SHOP_EMAIL,
            lastVerified: new Date().toISOString(),
            message: 'Direct mailto QR code operational.'
        }
    },
    printers: {
        hpWifiIp: printConfig.HP_WIFI_IP,
        hpWifiPort: printConfig.HP_WIFI_PORT,
        hpTcpReachable: false,
        hpQueue: printConfig.HP_PRINTER_NAME,
        epsonQueue: printConfig.EPSON_PRINTER_NAME
    },
    system: {
        serverPort8082: 'ONLINE',
        databaseEngine: 'ONLINE',
        uptimeSeconds: 0
    }
};

const startTime = Date.now();

function getDailyLogPath() {
    const today = new Date().toISOString().split('T')[0];
    return path.join(logsDir, `daily_health_${today}.log`);
}

function writeDailyHealthLog(entry) {
    try {
        const logFile = getDailyLogPath();
        const line = `[${new Date().toISOString()}] ${JSON.stringify(entry)}\n`;
        fs.appendFileSync(logFile, line, 'utf8');
    } catch (e) {
        console.error('[HEALTH SERVICE] Failed to write daily log:', e.message);
    }
}

function probeLocalHttp(port, endpoint = '/api/v1/health') {
    return new Promise((resolve) => {
        const start = Date.now();
        const req = http.get(`http://127.0.0.1:${port}${endpoint}`, { timeout: 3000 }, (res) => {
            res.resume();
            res.on('end', () => {
                resolve({
                    success: res.statusCode === 200,
                    statusCode: res.statusCode,
                    latencyMs: Date.now() - start
                });
            });
        });
        req.on('error', (err) => resolve({ success: false, error: err.message, latencyMs: Date.now() - start }));
        req.on('timeout', () => { req.destroy(); resolve({ success: false, error: 'TIMEOUT', latencyMs: 3000 }); });
    });
}

function probeHttpsTunnel(tunnelUrl, endpoint = '/api/v1/health') {
    return new Promise((resolve) => {
        if (!tunnelUrl || !tunnelUrl.startsWith('https://')) {
            return resolve({ success: false, error: 'NO_VALID_TUNNEL_URL', latencyMs: 0 });
        }
        const target = `${tunnelUrl.replace(/\/+$/, '')}${endpoint}`;
        const start = Date.now();
        try {
            const req = https.get(target, { timeout: 6000 }, (res) => {
                res.resume();
                res.on('end', () => {
                    resolve({
                        success: res.statusCode === 200,
                        statusCode: res.statusCode,
                        latencyMs: Date.now() - start
                    });
                });
            });
            req.on('error', (err) => resolve({ success: false, error: err.message, latencyMs: Date.now() - start }));
            req.on('timeout', () => { req.destroy(); resolve({ success: false, error: 'TUNNEL_TIMEOUT', latencyMs: 6000 }); });
        } catch (e) {
            resolve({ success: false, error: e.message, latencyMs: 0 });
        }
    });
}

async function verifyAllChannels() {
    const timestamp = new Date().toISOString();
    const settings = db.getSettings();
    const shopIp = printConfig.SHOP_DESKTOP_IP;
    const currentTunnel = printConfig.NAMED_TUNNEL_URL || settings.publicTunnelUrl || '';
    const emailAddress = settings.shopEmail || printConfig.SHOP_EMAIL;

    const [localCheck, hpTcpReachable] = await Promise.all([
        probeLocalHttp(printConfig.SECONDARY_PORT, '/api/v1/health'),
        PrinterManager.checkHpWifiConnectivity()
    ]);

    const wifiStatus = localCheck.success ? 'ONLINE' : 'DEGRADED';
    const wifiUrl = `http://${shopIp}:${printConfig.SECONDARY_PORT}/prints?kiosk=true#upload`;

    let tunnelStatus = 'OFFLINE';
    let tunnelLatency = 0;
    let tunnelVerified = false;
    let tunnelMessage = 'Tunnel not active or unreachable.';

    if (currentTunnel && currentTunnel.startsWith('https://')) {
        const tunnelCheck = await probeHttpsTunnel(currentTunnel, '/api/v1/health');
        if (tunnelCheck.success) {
            tunnelStatus = 'ONLINE';
            tunnelLatency = tunnelCheck.latencyMs;
            tunnelVerified = true;
            tunnelMessage = `Live Cloudflare relay verified over HTTPS (${tunnelLatency}ms latency).`;
        } else {
            tunnelStatus = 'DEGRADED';
            tunnelMessage = `Tunnel URL probed but failed: ${tunnelCheck.error || tunnelCheck.statusCode}`;
        }
    } else {
        tunnelMessage = 'No active Cloudflare tunnel registered in configuration.';
    }

    const tunnelPortalUrl = (tunnelVerified && currentTunnel)
        ? `${currentTunnel.replace(/\/+$/, '')}/prints?kiosk=true#upload`
        : wifiUrl;

    const emailUrl = `mailto:${emailAddress}?subject=Customer%20Print%20Order&body=Please%20attach%20your%20document%20(PDF,%20Photos)%20and%20tap%20Send.%20Our%20shop%20engine%20will%20print%20it%20automatically.`;

    const overallStatus = (localCheck.success && tunnelVerified)
        ? 'ALL_CHANNELS_ONLINE'
        : localCheck.success
        ? 'WIFI_ONLINE_TUNNEL_PENDING'
        : 'CRITICAL';

    currentDiagnostics = {
        timestamp,
        status: overallStatus,
        channels: {
            wifi: {
                name: 'Shop Wi-Fi / Local Network',
                status: wifiStatus,
                url: wifiUrl,
                ip: shopIp,
                port: printConfig.SECONDARY_PORT,
                latencyMs: localCheck.latencyMs,
                lastVerified: localCheck.success ? timestamp : currentDiagnostics.channels.wifi.lastVerified,
                message: localCheck.success ? `Direct LAN configured for ${shopIp}:${printConfig.SECONDARY_PORT}` : `Local server check failed: ${localCheck.error}`
            },
            mobile_tunnel: {
                name: '4G/5G Cellular Web Tunnel',
                status: tunnelStatus,
                url: tunnelPortalUrl,
                rawTunnelUrl: currentTunnel,
                latencyMs: tunnelLatency,
                lastVerified: tunnelVerified ? timestamp : currentDiagnostics.channels.mobile_tunnel.lastVerified,
                verified: tunnelVerified,
                message: tunnelMessage
            },
            email: {
                name: '4G/5G Email Intake Drop',
                status: 'READY',
                email: emailAddress,
                url: emailUrl,
                lastVerified: timestamp,
                message: `Active mailbox ready to receive customer document drops at ${emailAddress}.`
            }
        },
        printers: {
            hpWifiIp: printConfig.HP_WIFI_IP,
            hpWifiPort: printConfig.HP_WIFI_PORT,
            hpTcpReachable,
            hpQueue: printConfig.HP_PRINTER_NAME,
            epsonQueue: printConfig.EPSON_PRINTER_NAME
        },
        system: {
            serverPort8082: localCheck.success ? 'ONLINE' : 'OFFLINE',
            databaseEngine: 'ONLINE',
            uptimeSeconds: Math.floor((Date.now() - startTime) / 1000)
        }
    };

    writeDailyHealthLog({
        type: 'CHANNEL_HEALTH_SNAPSHOT',
        status: overallStatus,
        wifi: { status: wifiStatus, latency: localCheck.latencyMs },
        mobile_tunnel: { status: tunnelStatus, verified: tunnelVerified, url: currentTunnel, latency: tunnelLatency },
        hpTcpReachable,
        email: { status: 'READY', address: emailAddress }
    });
}

const ChannelHealthService = {
    start(intervalMs = 20000) {
        this.stop();
        Logger.info('HEALTH_SERVICE', 'Starting 24/7 Multi-Channel Verification & Diagnostic Engine...');
        verifyAllChannels();
        healthInterval = setInterval(() => {
            verifyAllChannels().catch(err => {
                Logger.error('HEALTH_SERVICE', `Channel verification error: ${err.message}`);
            });
        }, intervalMs);
    },

    stop() {
        if (healthInterval) {
            clearInterval(healthInterval);
            healthInterval = null;
            Logger.info('HEALTH_SERVICE', 'Multi-Channel Verification Engine stopped.');
        }
    },

    getDiagnostics() {
        return currentDiagnostics;
    },

    async runImmediateCheck() {
        await verifyAllChannels();
        return currentDiagnostics;
    }
};

module.exports = ChannelHealthService;
