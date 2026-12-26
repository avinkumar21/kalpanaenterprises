const db = require('../../../data/local_db/index.js');
const Logger = require('../../logs/logger.js');
const PrinterManager = require('../drivers/printer_manager.js');
const printConfig = require('../../../configs/print.config.js');
const path = require('path');
const fs = require('fs');

let isProcessing = false;
let queueInterval = null;

function ensureDir(dir) {
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
    }
}

const PrintQueue = {
    start(intervalMs = 2500) {
        if (queueInterval) clearInterval(queueInterval);
        Logger.info('QUEUE', `Starting Print Queue worker loop (${intervalMs}ms interval). Policy: B&W->${printConfig.HP_PRINTER_NAME}, Color->${printConfig.EPSON_PRINTER_NAME}, AllowBWToColorFallback=${printConfig.ALLOW_BW_TO_COLOR_FALLBACK}`);
        queueInterval = setInterval(() => this.processNext(), intervalMs);
    },

    stop() {
        if (queueInterval) {
            clearInterval(queueInterval);
            queueInterval = null;
        }
        Logger.info('QUEUE', 'Print Queue worker stopped.');
    },

    async addJob({
        id,
        fileId,
        customerName,
        fileName,
        processedPath,
        originalPath,
        printer,
        copies = 1,
        colorMode = 'BlackWhite',
        paperSize = 'A4',
        duplex = 'Simplex',
        orientation = 'Auto',
        pageRange = '',
        priority = 1,
        autoStart = true
    }) {
        const lowerName = (fileName || '').toLowerCase();
        const isColor = Boolean(
            String(colorMode || '').toLowerCase().includes('color') ||
            String(colorMode || '').toLowerCase().includes('colour') ||
            lowerName.includes('_color_') ||
            lowerName.includes('_colour_')
        );

        const defaultTargetPrinter = isColor ? printConfig.EPSON_PRINTER_NAME : printConfig.HP_PRINTER_NAME;
        const safeCopies = Math.min(Math.max(parseInt(copies, 10) || 1, 1), printConfig.MAX_COPIES);
        const safePaperSize = printConfig.ALLOWED_PAPER_SIZES.includes(paperSize) ? paperSize : 'A4';
        const safeDuplex = printConfig.ALLOWED_DUPLEX_MODES.includes(duplex) ? duplex : 'Simplex';
        const safeOrientation = printConfig.ALLOWED_ORIENTATIONS.includes(orientation) ? orientation : 'Auto';

        const item = {
            id: id || `job_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
            fileId: fileId || `file_${Date.now()}`,
            customerName: customerName || 'Customer Document',
            fileName: fileName || path.basename(processedPath),
            processedPath,
            originalPath: originalPath || processedPath,
            printer: printer || defaultTargetPrinter,
            copies: safeCopies,
            colorMode: isColor ? 'Color' : 'BlackWhite',
            paperSize: safePaperSize,
            duplex: safeDuplex,
            orientation: safeOrientation,
            pageRange: typeof pageRange === 'string' ? pageRange.trim() : '',
            lifecycle: 'queued',
            status: 'Pending',
            priority: Number(priority) || 1,
            attempts: 0,
            lastError: '',
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
        };

        db.addQueueItem(item);
        Logger.info('QUEUE', `[received -> queued] Job [${item.id}] [${item.fileName}] -> [${item.printer}] (${item.copies}x, ${item.colorMode}, ${item.paperSize}, ${item.duplex}${item.pageRange ? `, pages:${item.pageRange}` : ''})`);

        if (autoStart) {
            setTimeout(() => this.processNext(), 100);
        }
        return item;
    },

    async processNext() {
        if (isProcessing) return;

        try {
            const allJobs = db.getQueue();
            const pendingJobs = allJobs.filter(j => j.status === 'Pending' || j.status === 'Retry');
            if (pendingJobs.length === 0) return;

            isProcessing = true;
            const job = pendingJobs[0];
            const maxAttempts = printConfig.MAX_PRINT_ATTEMPTS || 3;
            const attemptNumber = (job.attempts || 0) + 1;

            Logger.info('QUEUE', `[queued -> sent_to_spooler] Job [${job.id}] (${job.fileName}) Attempt ${attemptNumber}/${maxAttempts} -> [${job.printer}]`);
            job.lifecycle = 'sent_to_spooler';
            db.updateQueueStatus(job.id, 'Printing', attemptNumber);

            try {
                let targetPrinter = await PrinterManager.resolveActivePrinter(job.printer, { colorMode: job.colorMode });
                const statusCheck = await PrinterManager.testPrinter(targetPrinter);

                if (!statusCheck.success) {
                    // Strict policy: DO NOT silently redirect B&W HP laser jobs onto Epson color inkjet
                    if (printConfig.ALLOW_BW_TO_COLOR_FALLBACK && job.colorMode !== 'Color') {
                        const altPrinter = printConfig.EPSON_PRINTER_NAME;
                        const altCheck = await PrinterManager.testPrinter(altPrinter);
                        if (altCheck.success) {
                            Logger.warn('QUEUE', `HP offline; ALLOW_BW_TO_COLOR_FALLBACK=true -> routing [${job.id}] to [${altPrinter}].`);
                            targetPrinter = altPrinter;
                        } else {
                            throw new Error(`Target [${targetPrinter}] offline (${statusCheck.message}) and fallback [${altPrinter}] offline.`);
                        }
                    } else {
                        throw new Error(`Target printer [${targetPrinter}] is ${statusCheck.status}: ${statusCheck.message}. Job held for retry (no silent fallback to Epson).`);
                    }
                }

                const res = await PrinterManager.printFile(job.processedPath, targetPrinter, job.copies, {
                    colorMode: job.colorMode,
                    paperSize: job.paperSize || 'A4',
                    duplex: job.duplex || 'Simplex',
                    orientation: job.orientation || 'Auto',
                    pageRange: job.pageRange || ''
                });

                db.updateQueueStatus(job.id, 'Completed', attemptNumber);
                db.incrementStatistic('totalPrinted');
                Logger.info('QUEUE', `[sent_to_spooler -> completed] Job [${job.id}] printed on [${res.printer}] (${job.copies}x, ${res.colorMode}, ${res.paperSize}, ${res.duplex}).`);

                // Archive original file to project root /storage/archive/
                ensureDir(printConfig.ARCHIVE_DIR);
                if (job.originalPath && fs.existsSync(job.originalPath) && job.originalPath !== job.processedPath) {
                    const archPath = path.join(printConfig.ARCHIVE_DIR, path.basename(job.originalPath));
                    try {
                        fs.renameSync(job.originalPath, archPath);
                        job.originalPath = archPath;
                    } catch {
                        try { fs.copyFileSync(job.originalPath, archPath); } catch {}
                    }
                }

                db.addHistoryItem({
                    id: `hist_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
                    fileId: job.fileId,
                    customerFile: job.fileName,
                    originalPath: job.originalPath,
                    processedPath: job.processedPath,
                    pages: 1,
                    printerName: res.printer,
                    colorMode: job.colorMode || 'BlackWhite',
                    paperSize: res.paperSize,
                    duplex: res.duplex,
                    printTime: new Date().toISOString(),
                    status: 'Success',
                    copies: job.copies,
                    retryCount: attemptNumber
                });
            } catch (printErr) {
                Logger.error('QUEUE', `[sent_to_spooler -> error] Job [${job.id}] failed: ${printErr.message}`);

                if (attemptNumber < maxAttempts) {
                    Logger.logRetry(`Holding job [${job.id}] for Retry (${attemptNumber}/${maxAttempts}).`);
                    db.updateQueueStatus(job.id, 'Retry', attemptNumber);
                } else {
                    Logger.error('QUEUE', `[retry -> failed] Job [${job.id}] exceeded ${maxAttempts} attempts. Moving copy to ${printConfig.FAILED_DIR}.`);
                    db.updateQueueStatus(job.id, 'Failed', attemptNumber);
                    db.incrementStatistic('totalFailed');

                    ensureDir(printConfig.FAILED_DIR);
                    if (job.processedPath && fs.existsSync(job.processedPath)) {
                        const failedPath = path.join(printConfig.FAILED_DIR, path.basename(job.processedPath));
                        try { fs.copyFileSync(job.processedPath, failedPath); } catch {}
                    }

                    db.addHistoryItem({
                        id: `hist_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
                        fileId: job.fileId,
                        customerFile: job.fileName,
                        originalPath: job.originalPath,
                        processedPath: job.processedPath,
                        pages: 1,
                        printerName: job.printer || 'Unknown',
                        colorMode: job.colorMode || 'BlackWhite',
                        printTime: new Date().toISOString(),
                        status: 'Failed',
                        error: printErr.message,
                        copies: job.copies,
                        retryCount: attemptNumber
                    });
                }
            }
        } catch (e) {
            Logger.error('QUEUE', `Unexpected error in queue loop: ${e.message}`);
        } finally {
            isProcessing = false;
        }
    },

    retryJob(jobId) {
        Logger.info('QUEUE', `Manual retry triggered for job [${jobId}]`);
        db.updateQueueStatus(jobId, 'Pending', 0);
        setTimeout(() => this.processNext(), 100);
    },

    cancelJob(jobId) {
        Logger.info('QUEUE', `Job [${jobId}] cancelled by operator.`);
        db.updateQueueStatus(jobId, 'Cancelled');
    },

    updatePriority(jobId, newPriority) {
        const queue = db.getQueue();
        const item = queue.find(j => j.id === jobId);
        if (item) {
            item.priority = Number(newPriority);
            db.addQueueItem(item);
            Logger.info('QUEUE', `Updated priority of job [${jobId}] to ${newPriority}.`);
        }
    },

    clearCompleted() {
        db.clearCompletedQueue();
        Logger.info('QUEUE', 'Cleared completed, cancelled, and failed jobs from queue.');
    }
};

module.exports = PrintQueue;
