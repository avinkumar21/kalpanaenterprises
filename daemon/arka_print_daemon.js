/**
 * ARKA Local Print Service Daemon (Port 5000)
 * Permanent Production Agent (QZ Tray Model) for Shop Desktop
 * 
 * Features:
 * 1. Runs 24/7 background Windows daemon on Port 5000 (REST API: http://localhost:5000/print)
 * 2. Secondary Port 8082 for existing dashboard & legacy compatibility
 * 3. Intelligent Dual-Printer Routing (configured via configs/print.config.js):
 *    - Default (B&W): HP Wi-Fi printer queue on reserved IP via Standard TCP/IP (Port 9100)
 *    - Color: Epson L3110 USB printer queue
 *    - Strict fallback policy: Holds & retries B&W jobs when HP Wi-Fi is unreachable (no silent Epson ink drain)
 * 4. Read-only WMI/CIM + PnP printer status polling (never auto-deletes operator jobs)
 * 5. Private Network Access CORS support for Vercel HTTPS app -> Desktop print station
 */

const path = require('path');
const fs = require('fs');

// Set working directory to project root
const rootDir = path.resolve(__dirname, '..');
process.chdir(rootDir);

console.log('===============================================================');
console.log('      ARKA LOCAL PRINT SERVICE DAEMON - VERSION 2.5.0          ');
console.log('          Permanent Production Agent for Shop Desktop          ');
console.log('===============================================================');
console.log(`[DAEMON] Root Directory: ${rootDir}`);
console.log(`[DAEMON] Initializing hardware printer drivers and spooler bridge...`);

// Delegate to backend server which has full route table, services, and queue
require('../backend/src/server.js');
