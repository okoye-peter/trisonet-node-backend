import { Request, Response, NextFunction } from 'express';
import path from 'path';
import fs from 'fs';
import zlib from 'zlib';
import { fileURLToPath } from 'url';
import { asyncHandler } from '../middlewares/asyncHandler';
import { sendSuccess } from '../utils/responseWrapper';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const logDir = path.join(__dirname, '../../logs');

const readLogs = (req: Request, res: Response, prefix: string) => {
    if (!fs.existsSync(logDir)) {
        return sendSuccess(res, 200, 'Log directory not found', { logs: [], availableFiles: [] });
    }

    const files = fs.readdirSync(logDir);
    // Older days are rotated into gzip archives (zippedArchive: true) — list those too.
    const archivedFiles = files.filter((f: string) => f.startsWith(prefix) && f.endsWith('.log.gz')).sort().reverse();
    const logFiles = files.filter((f: string) => f.startsWith(prefix) && f.endsWith('.log')).sort().reverse();

    // ?date=YYYY-MM-DD reads that day's log (plain or archived), optionally filtered by ?search=.
    const date = typeof req.query.date === 'string' ? req.query.date : '';
    if (date) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
            return sendSuccess(res, 400, 'date must be YYYY-MM-DD', null);
        }
        const search = typeof req.query.search === 'string' ? req.query.search.toLowerCase() : '';
        const plain = `${prefix}${date}.log`;
        const matches = [plain, ...archivedFiles.filter((f) => f.startsWith(`${prefix}${date}`))].filter((f) => files.includes(f));
        if (matches.length === 0) {
            return sendSuccess(res, 200, 'No log file for that date', { logs: [], availableFiles: logFiles, archivedFiles });
        }
        const content = matches.flatMap((f) => {
            const raw = fs.readFileSync(path.join(logDir, f));
            const text = f.endsWith('.gz') ? zlib.gunzipSync(raw).toString('utf-8') : raw.toString('utf-8');
            return text.split('\n').filter((line: string) => line.trim() !== '');
        }).filter((line) => !search || line.toLowerCase().includes(search));
        return sendSuccess(res, 200, 'Logs retrieved successfully', { filename: matches.join(', '), availableFiles: logFiles, archivedFiles, content });
    }

    if (logFiles.length === 0) {
        return sendSuccess(res, 200, 'No log files found', { logs: [], availableFiles: [] });
    }

    // Pick the most recent log file
    const latestLog = logFiles[0] as string;
    const logContent = fs.readFileSync(path.join(logDir, latestLog), 'utf-8');
    const lines = logContent.split('\n').filter((line: string) => line.trim() !== '');

    // If the latest log is empty, try to find the last non-empty one
    let currentLog = latestLog;
    let currentLines = lines;

    if (currentLines.length === 0 && logFiles.length > 1) {
        for (let i = 1; i < logFiles.length; i++) {
            const content = fs.readFileSync(path.join(logDir, logFiles[i] as string), 'utf-8');
            const l = content.split('\n').filter((line: string) => line.trim() !== '');
            if (l.length > 0) {
                currentLog = logFiles[i] as string;
                currentLines = l;
                break;
            }
        }
    }

    sendSuccess(res, 200, 'Logs retrieved successfully', {
        filename: currentLog,
        latestFilename: latestLog,
        availableFiles: logFiles,
        archivedFiles,
        content: currentLines
    });
};

export const getLogs = asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
    readLogs(req, res, 'application-');
});

export const getPagaLogs = asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
    readLogs(req, res, 'paga-');
});

export const getKycLogs = asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
    readLogs(req, res, 'kyc-');
});

export const clearLogs = asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
    if (!fs.existsSync(logDir)) {
        return sendSuccess(res, 200, 'No logs to clear', null);
    }

    const files = fs.readdirSync(logDir);
    files.forEach((file: string) => {
        fs.unlinkSync(path.join(logDir, file));
    });

    sendSuccess(res, 200, 'All logs cleared successfully', null);
});
