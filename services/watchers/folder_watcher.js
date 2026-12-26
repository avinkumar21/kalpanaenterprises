const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const db = require('../database/index.js');
const Logger = require('../logs/logger');
const printConfig = require('../../configs/print.config.js');
const { processDocument } = require('../image_processor/index.js');
const PrintQueue = require('../print/queue/print_queue.js');

let watcherInstance = null;
let pollInterval = null;
const seenHashes = new Set();
const processedFiles = new Set();
const inFlightFiles = new Set();

const IGNORE_EXTS = ['.tmp', '.crontab', '.crontmp', '.part', '.download', '.swp', '.temp'];

function calculateFileHash(filePath) {
    try {
        const buffer = fs.readFileSync(filePath);
        return crypto.createHash('sha256').update(buffer).digest('hex');
    } catch {
        return null;
    }
}

function isFileReady(filePath) {
    try {
        const stat1 = fs.statSync(filePath);
        if (stat1.size === 0) return false;
        const fd = fs.openSync(filePath, 'r');
        fs.closeSync(fd);
        return true;
    } catch {
        return false;
    }
}

// Single centralized drop folder (default: D:\Arka\kalpana-enterprises\prints, overridable via PRINT_DROP_FOLDER or admin setting)
function getUniversalPrintsFolder() {
    const settings = db.getSettings();
    const custom = (settings.whatsAppFolder || '').trim();
    if (custom && !/d:\\whatsa?pp/i.test(custom)) {
        try {
            if (!fs.existsSync(custom)) fs.mkdirSync(custom, { recursive: true });
            return custom;
        } catch {}
    }

    const configuredDir = printConfig.DROP_FOLDER;
    try {
        if (!fs.existsSync(configuredDir)) fs.mkdirSync(configuredDir, { recursive: true });
        return configuredDir;
    } catch {}

    const storageFallback = path.join(printConfig.STORAGE_DIR, 'prints');
    if (!fs.existsSync(storageFallback)) fs.mkdirSync(storageFallback, { recursive: true });
    return storageFallback;
}

const FolderWatcher = {
    getDropFolder() {
        return getUniversalPrintsFolder();
    },

    start() {
        this.stop();
        const targetFolder = getUniversalPrintsFolder();

        if (!fs.existsSync(targetFolder)) {
            try {
                fs.mkdirSync(targetFolder, { recursive: true });
                Logger.logFolderEvent(`Created automated print drop folder: ${targetFolder}`);
            } catch (e) {
                Logger.warn('WATCHER', `Could not create folder [${targetFolder}]: ${e.message}`);
            }
        }

        // Seed existing files so they aren't reprinted on daemon restart
        try {
            if (fs.existsSync(targetFolder)) {
                fs.readdirSync(targetFolder).forEach(file => {
                    const fp = path.join(targetFolder, file);
                    if (fs.existsSync(fp) && fs.statSync(fp).isFile()) {
                        processedFiles.add(fp);
                    }
                });
            }
        } catch {}

        const settings = db.getSettings();
        const intervalMs = settings.pollingIntervalMs || 2000;
        Logger.info('WATCHER', `Starting Dual-Layer Folder Watcher on [${targetFolder}] (fs.watch + ${intervalMs}ms polling)`);

        try {
            watcherInstance = fs.watch(targetFolder, { persistent: true }, (eventType, filename) => {
                if (filename) {
                    const fullPath = path.join(targetFolder, filename);
                    if (fs.existsSync(fullPath)) {
                        this.handleDetectedFile(fullPath);
                    }
                }
            });
            watcherInstance.on('error', (err) => Logger.error('WATCHER', `fs.watch warning: ${err.message}`));
        } catch (watchErr) {
            Logger.warn('WATCHER', `fs.watch initialization error (${watchErr.message}), relying on polling loop.`);
        }

        pollInterval = setInterval(() => {
            try {
                if (fs.existsSync(targetFolder)) {
                    fs.readdirSync(targetFolder).forEach(file => {
                        const fp = path.join(targetFolder, file);
                        if (fs.existsSync(fp) && fs.statSync(fp).isFile()) {
                            this.handleDetectedFile(fp);
                        }
                    });
                }
            } catch {}
        }, intervalMs);
    },

    stop() {
        if (watcherInstance) {
            watcherInstance.close();
            watcherInstance = null;
        }
        if (pollInterval) {
            clearInterval(pollInterval);
            pollInterval = null;
        }
        Logger.info('WATCHER', 'Folder Watcher shut down gracefully.');
    },

    async handleDetectedFile(filePath, jobMetadata = {}) {
        const fileName = path.basename(filePath);
        if (processedFiles.has(filePath) || inFlightFiles.has(filePath)) return;

        const ext = path.extname(filePath).toLowerCase();
        if (IGNORE_EXTS.includes(ext)) return;

        if (!isFileReady(filePath)) return;

        inFlightFiles.add(filePath);

        try {
            const hash = calculateFileHash(filePath);
            if (hash && seenHashes.has(hash)) {
                return;
            }
            if (hash) {
                seenHashes.add(hash);
                setTimeout(() => seenHashes.delete(hash), 30000);
            }
            processedFiles.add(filePath);

            Logger.logFileDetection(`[received] New print file detected: [${fileName}]`);
            db.incrementStatistic('totalReceived');

            if (!fs.existsSync(printConfig.INCOMING_DIR)) fs.mkdirSync(printConfig.INCOMING_DIR, { recursive: true });
            if (!fs.existsSync(printConfig.PROCESSED_DIR)) fs.mkdirSync(printConfig.PROCESSED_DIR, { recursive: true });

            const stagedPath = path.join(printConfig.INCOMING_DIR, `${Date.now()}_${fileName}`);
            fs.copyFileSync(filePath, stagedPath);

            const isExplicitColor = Boolean(
                String(jobMetadata.colorMode || '').toLowerCase().includes('color') ||
                fileName.toLowerCase().includes('_color_') ||
                fileName.toLowerCase().includes('_colour_')
            );
            const colorMode = isExplicitColor ? 'Color' : 'BlackWhite';

            // Parse copies from metadata or filename pattern `_Xc_`
            const copiesFromName = (() => {
                const m = fileName.match(/_(\d+)c_/i);
                return m ? parseInt(m[1], 10) : null;
            })();
            const settings = db.getSettings();
            const copies = Math.min(Math.max(Number(jobMetadata.copies) || copiesFromName || Number(settings.copies) || 1, 1), printConfig.MAX_COPIES);

            const processRes = await processDocument(stagedPath, printConfig.PROCESSED_DIR, {
                enhancementLevel: settings.imageEnhancementLevel || 'Moderate',
                autoCrop: settings.enableEnhancement !== false,
                enableOCR: settings.enableOCR === true,
                colorMode
            });

            db.incrementStatistic('totalProcessed');
            Logger.info('WATCHER', `Processed [${fileName}] -> [${processRes.outputFileName}]`);

            const isAutoPrint = settings.enableAutoPrint !== false;
            const targetPrinter = jobMetadata.printer || (isExplicitColor ? printConfig.EPSON_PRINTER_NAME : printConfig.HP_PRINTER_NAME);

            await PrintQueue.addJob({
                fileId: `doc_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
                customerName: jobMetadata.customerName || 'Customer Print',
                fileName,
                processedPath: processRes.outputPath,
                originalPath: stagedPath,
                printer: targetPrinter,
                copies,
                colorMode,
                paperSize: jobMetadata.paperSize || settings.paperSize || 'A4',
                duplex: jobMetadata.duplex || settings.duplex || 'Simplex',
                orientation: jobMetadata.orientation || settings.orientation || 'Auto',
                pageRange: jobMetadata.pageRange || '',
                priority: 1,
                autoStart: isAutoPrint
            });

            if (isAutoPrint) {
                setTimeout(() => PrintQueue.processNext(), 2000);
                setTimeout(() => PrintQueue.processNext(), 5000);
            }
        } catch (error) {
            Logger.error('WATCHER', `Error processing detected file [${fileName}]: ${error.message}`);
            db.incrementStatistic('totalFailed');
            processedFiles.delete(filePath);
        } finally {
            inFlightFiles.delete(filePath);
        }
    },

    getStatus() {
        const settings = db.getSettings();
        const targetFolder = getUniversalPrintsFolder();
        return {
            active: watcherInstance !== null || pollInterval !== null,
            targetFolder,
            folderExists: fs.existsSync(targetFolder),
            pollingIntervalMs: settings.pollingIntervalMs || 2000,
            filesReceivedSession: seenHashes.size
        };
    }
};

module.exports = FolderWatcher;
module.exports.getUniversalPrintsFolder = getUniversalPrintsFolder;
