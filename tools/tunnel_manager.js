const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const https = require('https');
const db = require('../data/local_db/index.js');
const printConfig = require('../configs/print.config.js');

const root = printConfig.ROOT_DIR;
const logsDir = printConfig.LOGS_DIR;
if (!fs.existsSync(logsDir)) fs.mkdirSync(logsDir, { recursive: true });
const logFile = path.join(logsDir, 'tunnel.log');

const cloudflaredPath = fs.existsSync('C:\\Program Files (x86)\\cloudflared\\cloudflared.exe')
    ? 'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe'
    : 'cloudflared';

const RELAY_TOPIC = printConfig.RELAY_TOPIC;
const NAMED_TUNNEL_URL = printConfig.NAMED_TUNNEL_URL;
const NAMED_TUNNEL_TOKEN = (process.env.CLOUDFLARE_TUNNEL_TOKEN || '').trim();
const TARGET_URL = `http://127.0.0.1:${printConfig.SECONDARY_PORT}`;

let isShuttingDown = false;
let currentTunnelUrl = null;
let broadcastInterval = null;
let restartAttempts = 0;

function persistActiveTunnel(url) {
    try {
        const payload = JSON.stringify({ tunnelUrl: url.trim(), updatedAt: new Date().toISOString() }, null, 2);
        fs.writeFileSync(path.join(root, 'active_tunnel.json'), payload, 'utf8');
        const pubDir = path.join(root, 'frontend', 'public');
        if (fs.existsSync(pubDir)) {
            fs.writeFileSync(path.join(pubDir, 'active_tunnel.json'), payload, 'utf8');
        }
    } catch (e) {
        console.warn(`[TUNNEL_RELAY] Failed to write active_tunnel.json: ${e.message}`);
    }
}

function broadcastTunnelUrl(url) {
    if (!url || !url.startsWith('https://')) return;
    persistActiveTunnel(url);

    if (printConfig.DISABLE_NTFY_RELAY) {
        return;
    }

    try {
        const req = https.request(`https://ntfy.sh/${RELAY_TOPIC}`, {
            method: 'POST',
            headers: { 'Title': 'ARKA_ACTIVE_TUNNEL' }
        }, (res) => {
            if (res.statusCode === 200) {
                console.log(`[TUNNEL_RELAY] Broadcast live tunnel to ntfy.sh/${RELAY_TOPIC}`);
            }
        });
        req.on('error', (err) => {
            console.warn(`[TUNNEL_RELAY] Broadcast warning: ${err.message}`);
        });
        req.write(url.trim());
        req.end();
    } catch (e) {
        console.warn(`[TUNNEL_RELAY] Broadcast exception: ${e.message}`);
    }
}

function startTunnel() {
    if (isShuttingDown) return;

    fs.writeFileSync(logFile, '');
    const stream = fs.createWriteStream(logFile, { flags: 'a' });

    const useNamedTunnel = Boolean(NAMED_TUNNEL_URL && NAMED_TUNNEL_TOKEN);
    const args = useNamedTunnel
        ? ['tunnel', '--no-autoupdate', 'run', '--token', NAMED_TUNNEL_TOKEN]
        : ['tunnel', '--edge-ip-version', '4', '--protocol', 'http2', '--url', TARGET_URL];

    console.log(
        useNamedTunnel
            ? `[TUNNEL] Launching Named Cloudflare Tunnel -> ${NAMED_TUNNEL_URL}`
            : `[TUNNEL] Launching Cloudflare Quick Tunnel (IPv4 HTTP/2) -> ${TARGET_URL}`
    );

    const child = spawn(cloudflaredPath, args, {
        detached: false,
        stdio: ['ignore', 'pipe', 'pipe']
    });

    if (useNamedTunnel) {
        currentTunnelUrl = NAMED_TUNNEL_URL;
        try {
            db.saveSettings({ publicTunnelUrl: NAMED_TUNNEL_URL });
        } catch {}
        persistActiveTunnel(NAMED_TUNNEL_URL);
        if (!printConfig.DISABLE_NTFY_RELAY) {
            broadcastTunnelUrl(NAMED_TUNNEL_URL);
        }
    }

    function handleOutput(chunk) {
        const text = chunk.toString();
        process.stdout.write(text);
        stream.write(text);

        if (useNamedTunnel) return;

        const match = text.match(/https:\/\/[a-zA-Z0-9-]+\.trycloudflare\.com/);
        if (match) {
            restartAttempts = 0;
            const tunnelUrl = match[0];
            if (tunnelUrl !== currentTunnelUrl) {
                currentTunnelUrl = tunnelUrl;
                console.log(`\n==========================================================`);
                console.log(`[TUNNEL] Active Public Relay URL: ${tunnelUrl}`);
                console.log(`==========================================================\n`);
                try {
                    db.saveSettings({ publicTunnelUrl: tunnelUrl });
                } catch (e) {
                    console.error(`[TUNNEL] Failed to save tunnel URL:`, e.message);
                }
                broadcastTunnelUrl(tunnelUrl);

                if (broadcastInterval) clearInterval(broadcastInterval);
                broadcastInterval = setInterval(() => {
                    if (currentTunnelUrl) broadcastTunnelUrl(currentTunnelUrl);
                }, 180000);
            }
        }
    }

    child.stdout.on('data', handleOutput);
    child.stderr.on('data', handleOutput);

    child.on('exit', (code) => {
        if (isShuttingDown) return;
        restartAttempts = Math.min(restartAttempts + 1, 6);
        const delayMs = Math.min(3000 * Math.pow(2, restartAttempts - 1), 60000);
        console.log(`[TUNNEL] Exited (code ${code}). Restarting in ${delayMs / 1000}s...`);
        setTimeout(startTunnel, delayMs);
    });

    child.on('error', (err) => {
        if (isShuttingDown) return;
        restartAttempts = Math.min(restartAttempts + 1, 6);
        const delayMs = Math.min(3000 * Math.pow(2, restartAttempts - 1), 60000);
        console.error(`[TUNNEL] Spawn error: ${err.message}. Retrying in ${delayMs / 1000}s...`);
        setTimeout(startTunnel, delayMs);
    });
}

process.on('SIGINT', () => { isShuttingDown = true; if (broadcastInterval) clearInterval(broadcastInterval); process.exit(0); });
process.on('SIGTERM', () => { isShuttingDown = true; if (broadcastInterval) clearInterval(broadcastInterval); process.exit(0); });

startTunnel();
