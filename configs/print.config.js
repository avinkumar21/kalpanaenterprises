/**
 * Single Source of Truth for ARKA / Kalpana Enterprises Print & Network Configuration.
 *
 * Targets the SHOP DESKTOP Windows machine (NOT any developer laptop).
 * Override any setting via environment variables or a local `.env` file
 * at the project root (`d:\Arka\kalpana-enterprises\.env`).
 * NEVER commit Wi-Fi passwords, tunnel tokens, or app passwords here.
 */

const fs = require('fs');
const path = require('path');

const ROOT_DIR = path.resolve(__dirname, '..');

// Minimal zero-dependency .env loader (does not overwrite existing process.env values)
function loadDotEnv(envPath) {
    try {
        if (!fs.existsSync(envPath)) return;
        const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
        for (const rawLine of lines) {
            const line = rawLine.trim();
            if (!line || line.startsWith('#')) continue;
            const eqIdx = line.indexOf('=');
            if (eqIdx === -1) continue;
            const key = line.slice(0, eqIdx).trim();
            let val = line.slice(eqIdx + 1).trim();
            if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
                val = val.slice(1, -1);
            }
            if (key && !(key in process.env)) {
                process.env[key] = val;
            }
        }
    } catch {
        // Ignore unreadable .env files and fall back to process.env / defaults
    }
}

loadDotEnv(path.join(ROOT_DIR, '.env'));

function parseBool(value, defaultValue) {
    if (value === undefined || value === null || value === '') return defaultValue;
    return ['1', 'true', 'yes', 'on'].includes(String(value).trim().toLowerCase());
}

function parseIntSafe(value, defaultValue) {
    const n = parseInt(value, 10);
    return Number.isFinite(n) ? n : defaultValue;
}

const PRINT_CONFIG = Object.freeze({
    ROOT_DIR,

    // Shop Desktop Host (do NOT set to a developer laptop IP)
    SHOP_DESKTOP_IP: (process.env.SHOP_DESKTOP_IP || '192.168.31.242').trim(),
    PRIMARY_PORT: parseIntSafe(process.env.PRINT_PRIMARY_PORT, 5000),
    SECONDARY_PORT: parseIntSafe(process.env.PRINT_SECONDARY_PORT, 8082),

    // Printers (exact Windows queue names on the shop desktop)
    HP_PRINTER_NAME: (process.env.HP_PRINTER_NAME || 'HP Laser MFP 131 133 135-138 (Wi-Fi)').trim(),
    HP_WIFI_IP: (process.env.HP_WIFI_IP || '192.168.31.2').trim(),
    HP_WIFI_PORT: parseIntSafe(process.env.HP_WIFI_PORT, 9100),
    HP_FALLBACK_USB_NAME: (process.env.HP_FALLBACK_USB_NAME || '').trim(),
    EPSON_PRINTER_NAME: (process.env.EPSON_PRINTER_NAME || 'EPSON L3110 Series').trim(),

    // Routing & Automation Rules
    AUTO_PRINT_DEFAULT: parseBool(process.env.ENABLE_AUTO_PRINT, true),
    // Strict policy: hold & retry B&W jobs when HP Wi-Fi is offline; never drain Epson color ink silently
    ALLOW_BW_TO_COLOR_FALLBACK: parseBool(process.env.ALLOW_BW_TO_COLOR_FALLBACK, false),
    MAX_PRINT_ATTEMPTS: parseIntSafe(process.env.MAX_PRINT_ATTEMPTS, 3),

    // Watched Drop Folder & Storage Directories
    DROP_FOLDER: path.resolve(process.env.PRINT_DROP_FOLDER || path.join(ROOT_DIR, 'prints')),
    STORAGE_DIR: path.join(ROOT_DIR, 'storage'),
    INCOMING_DIR: path.join(ROOT_DIR, 'storage', 'incoming'),
    PROCESSED_DIR: path.join(ROOT_DIR, 'storage', 'processed'),
    ARCHIVE_DIR: path.join(ROOT_DIR, 'storage', 'archive'),
    FAILED_DIR: path.join(ROOT_DIR, 'storage', 'failed'),
    LOGS_DIR: path.join(ROOT_DIR, 'logs'),

    // Upload Validation & Limits
    MAX_UPLOAD_SIZE_MB: parseIntSafe(process.env.MAX_UPLOAD_SIZE_MB, 50),
    MAX_COPIES: parseIntSafe(process.env.MAX_COPIES, 50),
    ALLOWED_EXTS: Object.freeze(['.pdf', '.png', '.jpg', '.jpeg', '.docx', '.doc', '.bmp', '.webp']),
    ALLOWED_PAPER_SIZES: Object.freeze(['A4', 'Letter', 'Legal']),
    ALLOWED_DUPLEX_MODES: Object.freeze(['Simplex', 'Vertical', 'Horizontal']),
    ALLOWED_ORIENTATIONS: Object.freeze(['Auto', 'Portrait', 'Landscape']),

    // WinRT PDF rasterization resolution (DPI) for crisp output
    PDF_RENDER_DPI: parseIntSafe(process.env.PDF_RENDER_DPI, 300),

    // Cloudflare Tunnel (set CLOUDFLARE_TUNNEL_URL + CLOUDFLARE_TUNNEL_TOKEN for a Named Tunnel)
    NAMED_TUNNEL_URL: (process.env.CLOUDFLARE_TUNNEL_URL || '').trim().replace(/\/+$/, ''),
    TUNNEL_TOKEN_CONFIGURED: Boolean((process.env.CLOUDFLARE_TUNNEL_TOKEN || '').trim()),
    RELAY_TOPIC: (process.env.TUNNEL_RELAY_TOPIC || 'kalpana_enterprises_tunnel_v2').trim(),
    DISABLE_NTFY_RELAY: parseBool(process.env.DISABLE_NTFY_RELAY, false),

    // Shop Email
    SHOP_EMAIL: (process.env.SHOP_EMAIL || 'print@kalpanaenterprise.com').trim(),

    // Public frontend origin used when generating 4G/5G QR links from desktop
    PUBLIC_APP_ORIGIN: (process.env.PUBLIC_APP_ORIGIN || 'https://kalpanaenterprises.vercel.app').trim().replace(/\/+$/, '')
});

module.exports = PRINT_CONFIG;
