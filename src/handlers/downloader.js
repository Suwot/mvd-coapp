import fs from 'fs';
import path from 'path';
import os from 'os';
import http from 'http';
import https from 'https';
import { pipeline, Readable } from 'stream';
import { promisify } from 'util';
import { CoAppError, logDebug, getFreeDiskSpace, normalizeForFsWindows, sanitizeFilename, ensureUniqueFilename } from '../utils/utils';
import { IS_WINDOWS } from '../utils/config';
import { handleRunTool } from './tools';

const activeDownloads = new Map();
const pipeToFile = promisify(pipeline);

export function cancelDirectDownloads() {
    for (const entry of activeDownloads.values()) entry.cancel?.();
}

// --- Helpers ---
function resolveSaveDir(raw) {
    if (!raw || typeof raw !== 'string') return null;
    let expanded = raw;
    if (expanded === '~') {
        expanded = os.homedir();
    } else if (expanded.startsWith('~/') || expanded.startsWith('~\\')) {
        expanded = path.join(os.homedir(), expanded.slice(2));
    }
    return path.resolve(expanded);
}

function statIfPresent(fullPath) {
    try {
        return fs.statSync(normalizeForFsWindows(fullPath), { bigint: true });
    } catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
        return null;
    }
}

function fileIdentity(fullPath) {
    const stat = statIfPresent(fullPath);
    return stat && `${stat.dev}:${stat.ino}`;
}

export function isDownloadPathInUse(fullPath) {
    if (activeDownloads.size === 0) return false;
    const directory = path.dirname(fullPath);
    const directoryId = fileIdentity(directory);
    const filename = path.basename(fullPath);
    const identity = fileIdentity(fullPath);
    for (const entry of activeDownloads.values()) {
        if (identity && (identity === entry.identity || identity === fileIdentity(entry.finalPath))) return true;
        if (directoryId !== entry.directoryId) continue;
        const reserved = path.basename(entry.finalPath);
        if (reserved === filename) return true;
        if (reserved.normalize('NFC').toLowerCase() === filename.normalize('NFC').toLowerCase()) {
            // Check the destination filesystem only when the spellings could collide.
            const probe = fs.mkdtempSync(path.join(normalizeForFsWindows(directory), '.mvd-'));
            try {
                fs.mkdirSync(path.join(probe, reserved));
                if (fs.existsSync(path.join(probe, filename))) return true;
            } finally {
                fs.rmdirSync(path.join(probe, reserved));
                fs.rmdirSync(probe);
            }
        }
    }
    return false;
}

function buildUiPath(fullPath) {
    const home = os.homedir();
    const relative = path.relative(home, fullPath);
    if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) {
        return path.join('~', relative);
    }
    return fullPath;
}

function normalizeDownloadHeaders(headers) {
    if (!headers || typeof headers !== 'object') return null;

    const normalized = Object.create(null);
    for (const [name, value] of Object.entries(headers)) {
        if (['timestamp', 'range', 'if-range'].includes(name.toLowerCase()) || value == null) continue;
        normalized[name] = String(value);
    }
    return Object.keys(normalized).length > 0 ? normalized : null;
}

function isRedirectStatus(statusCode) {
    return statusCode === 301 || statusCode === 302 || statusCode === 303 || statusCode === 307 || statusCode === 308;
}

async function startDirectDownload(request, responder, { finalPath, finalFilename, replaceExisting, entry }) {
    const { downloadId, url } = request;
    let headers = normalizeDownloadHeaders(request.headers);
    const writePath = normalizeForFsWindows(finalPath);
    let requestHandle;
    let response;
    let createdIdentity;
    let downloadedBytes = 0;
    let canceled = false;
    const startedAt = Date.now();

    entry.cancel = () => {
        canceled = true;
        requestHandle?.destroy();
        response?.destroy();
    };

    try {
        let currentUrl = new URL(url);
        for (let redirects = 0; ; redirects++) {
            if (currentUrl.protocol !== 'http:' && currentUrl.protocol !== 'https:') {
                throw new Error('Direct downloads require an HTTP or HTTPS URL');
            }
            logDebug('[Downloader] HTTP request', { downloadId, url: currentUrl.href, headers });
            const transport = currentUrl.protocol === 'https:' ? https : http;
            response = await new Promise((resolve, reject) => {
                requestHandle = transport.get(currentUrl, { headers }, resolve);
                requestHandle.once('error', reject);
            });

            logDebug('[Downloader] HTTP response', { downloadId, status: response.statusCode, headers: response.headers });
            if (!isRedirectStatus(response.statusCode) || !response.headers.location) break;
            response.destroy();
            if (redirects >= 5) throw new Error('Direct download redirect limit exceeded');

            const nextUrl = new URL(response.headers.location, currentUrl);
            if (headers && nextUrl.origin !== currentUrl.origin) {
                headers = Object.fromEntries(Object.entries(headers).filter(([name]) =>
                    !['authorization', 'proxy-authorization', 'cookie', 'cookie2', 'host'].includes(name.toLowerCase())
                ));
            }
            currentUrl = nextUrl;
        }

        if (response.statusCode < 200 || response.statusCode >= 300) {
            const error = new Error(`Direct download failed with HTTP ${response.statusCode}`);
            error.httpStatus = response.statusCode;
            error.responseHeaders = response.headers;
            throw error;
        }

        let totalBytes = Number(response.headers['content-length']) || 0;
        if (response.statusCode === 206) {
            const range = /^bytes 0-(\d+)\/(\d+)$/i.exec(response.headers['content-range'] || '');
            const length = range && Number(range[2]);
            if (!Number.isSafeInteger(length) || length <= 0 || Number(range[1]) !== length - 1
                || (response.headers['content-length'] !== undefined && totalBytes !== length)) {
                throw Object.assign(new Error('Server returned an incomplete byte range for a full download'), { httpStatus: 206 });
            }
            totalBytes = length;
        }
        const body = response[Symbol.asyncIterator]();
        const first = await body.next();
        if (canceled) throw new Error('Download canceled');
        if (first.done) throw new Error('Server returned an empty download');

        let fd;
        try {
            fd = fs.openSync(writePath, 'wx');
            const stat = fs.fstatSync(fd, { bigint: true });
            createdIdentity = `${stat.dev}:${stat.ino}`;
        } catch (error) {
            if (!replaceExisting || error.code !== 'EEXIST') throw error;
            fd = fs.openSync(writePath, 'w');
        }
        logDebug('[Downloader] Opened HTTP destination', { downloadId, path: finalPath, created: Boolean(createdIdentity) });
        const output = fs.createWriteStream(writePath, { fd });
        output.once('error', () => response.destroy());
        let lastProgressAt = startedAt;
        const chunks = Readable.from((async function* () {
            let next = first;
            while (!next.done) {
                downloadedBytes += next.value.length;
                const now = Date.now();
                if (totalBytes > 0 && now - lastProgressAt >= 500) {
                    lastProgressAt = now;
                    responder.send({
                        command: 'download-progress', downloadId, downloadedBytes, totalBytes,
                        progress: Math.min(99.999, Math.round((downloadedBytes / totalBytes) * 100000) / 1000),
                        elapsedTime: Math.round((now - startedAt) / 1000)
                    });
                }
                yield next.value;
                next = await body.next();
            }
        })(), { objectMode: false });
        await pipeToFile(chunks, output);
        if (canceled) throw new Error('Download canceled');
        if (!response.complete) throw new Error('Server closed the connection before completing the download');
        if (response.statusCode === 206 && downloadedBytes !== totalBytes) {
            throw Object.assign(new Error('Partial response body did not match its byte range'), { httpStatus: 206 });
        }
        return {
            command: 'download-finished',
            downloadId,
            success: true,
            path: finalPath,
            fileExists: true,
            filename: finalFilename,
            totalBytes: downloadedBytes || totalBytes
        };
    } catch (error) {
        response?.destroy();
        logDebug('[Downloader] Direct download failed', { downloadId, url, finalPath, canceled, httpStatus: error.httpStatus, code: error.code, error: error.message });
        try {
            if (createdIdentity && fileIdentity(writePath) === createdIdentity) {
                fs.unlinkSync(writePath);
                logDebug('[Downloader] Removed incomplete HTTP destination', { downloadId, path: finalPath });
            }
        } catch (cleanupError) {
            logDebug('[Downloader] Partial output cleanup failed:', cleanupError.message);
        }
        return {
            command: 'download-finished',
            downloadId,
            success: false,
            fileExists: false,
            totalBytes: 0,
            ...(canceled ? { canceled: true } : {}),
            ...(Number.isFinite(error.httpStatus) ? { httpStatus: error.httpStatus } : {}),
            ...(error.responseHeaders ? { responseHeaders: error.responseHeaders } : {}),
            error: canceled ? 'Download canceled' : error.message
        };
    }
}

function stopFfmpeg(child, gracefulStopWaitMs) {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
    if (child.stdin?.writable) {
        child.stdin.once('error', err => logDebug('[Downloader] Could not send FFmpeg quit:', err.code));
        child.stdin.write('q\n');
    }
    const terminate = setTimeout(() => child.kill('SIGTERM'), gracefulStopWaitMs);
    const forceKill = setTimeout(() => child.kill('SIGKILL'), 35000);
    child.once('exit', () => {
        clearTimeout(terminate);
        clearTimeout(forceKill);
    });
}

// --- Main Handler ---
export async function handleDownload(request, responder) {
    const { command, downloadId } = request;

    if (command === 'cancel-download-v2') {
        const entry = activeDownloads.get(downloadId);
        if (!entry) return { success: false, from: command, downloadId, error: 'Not found', key: 'ENOENT' };

        if (entry.cancel) {
            entry.cancel();
        } else if (entry.stopWaitMs === undefined) {
            const wait = request.gracefulStopWaitMs;
            entry.stopWaitMs = Number.isFinite(wait) ? Math.max(0, Math.min(wait, 35000)) : 15000;
            if (entry.child) stopFfmpeg(entry.child, entry.stopWaitMs);
        }
        return { success: true, from: command, downloadId };
    }

    if (activeDownloads.has(downloadId)) {
        throw new CoAppError('Download ID already active', 'EEXIST');
    }
    return startDownload(request, responder);
}

async function startDownload(params, responder) {
    const { command, downloadId, argsBeforeOutput, inlineInputs, saveDir, filename, container } = params;
    const allowOverwrite = params.allowOverwrite === true;
    logDebug(`[Downloader] Starting download ${downloadId} (name: ${filename}, dir: ${saveDir})`);
    
    const resolvedDir = resolveSaveDir(saveDir);
    if (!resolvedDir) {
        logDebug(`[Downloader] Failed to resolve saveDir: ${saveDir}`);
        return { success: false, command: 'download-finished', downloadId, key: 'ENOENT', error: 'Invalid saveDir' };
    }

    try {
        if (!fs.existsSync(resolvedDir)) {
            logDebug(`[Downloader] Creating directory: ${resolvedDir}`);
            fs.mkdirSync(resolvedDir, { recursive: true });
        }
        fs.accessSync(normalizeForFsWindows(resolvedDir), fs.constants.W_OK);
    } catch (err) {
        const key = err.key || err.code || 'internalError';
        logDebug(`[Downloader] FS setup failed for ${resolvedDir}:`, err.message);
        return {
            success: false,
            command: 'download-finished',
            downloadId,
            key,
            error: err.message,
            ...(Array.isArray(err.substitutions) && err.substitutions.length ? { substitutions: err.substitutions } : {})
        };
    }

    // Disk space report (once at start as per original)
    getFreeDiskSpace(resolvedDir).then(free => {
        responder.send({ command: 'download-disk-space', downloadId, targetDir: resolvedDir, freeBytes: free });
    });

    if (allowOverwrite && (typeof filename !== 'string' || !filename || filename === '.' || filename === '..'
        || path.basename(filename) !== filename || filename.includes('\0') || (IS_WINDOWS && filename.includes(':')))) {
        return { command: 'download-finished', downloadId, success: false, key: 'EINVAL', error: 'Invalid overwrite filename' };
    }
    const physicalDir = fs.realpathSync.native(normalizeForFsWindows(resolvedDir));
    const fallback = /^[a-z0-9_-]+$/i.test(downloadId) ? `download-${downloadId}` : 'download';
    const sanitized = sanitizeFilename(filename, fallback, container);
    const replaceExisting = allowOverwrite && !isDownloadPathInUse(path.join(physicalDir, filename));
    const finalFilename = replaceExisting
        ? filename
        : ensureUniqueFilename(physicalDir, sanitized, isDownloadPathInUse);
    
    const finalPath = path.resolve(resolvedDir, finalFilename);
    const reservation = path.join(physicalDir, finalFilename);
    const spawnPath = normalizeForFsWindows(finalPath);
    const uiPath = buildUiPath(finalPath);
    const entry = { finalPath: reservation, directoryId: fileIdentity(physicalDir), identity: fileIdentity(reservation) };
    activeDownloads.set(downloadId, entry);

    try {
        logDebug(`[Downloader] Path resolved: ${finalPath}`);
        responder.send({ command: 'filename-resolved', downloadId, resolvedFilename: finalFilename, path: uiPath });

        if (command === 'direct-download') {
            return await startDirectDownload(params, responder, { finalPath, finalFilename, replaceExisting, entry });
        }

        const before = replaceExisting ? statIfPresent(spawnPath) : null;
        const spawnResult = await handleRunTool({
            tool: 'ffmpeg',
            args: [...argsBeforeOutput.filter(arg => arg !== '-y' && arg !== '-n'), replaceExisting ? '-y' : '-n', spawnPath],
            inlineInputs,
            timeoutMs: 0,
            job: { kind: 'download', id: downloadId },
            progressCommand: 'download-progress'
        }, responder, {
            onSpawn: (child) => {
                entry.child = child;
                if (entry.stopWaitMs !== undefined) stopFfmpeg(child, entry.stopWaitMs);
            }
        });

        const toolStderr = String(spawnResult.stderr || '');
        // The bundled FFmpeg can exit 0 after declining to open an existing destination.
        const refused = !replaceExisting && spawnResult.success && toolStderr.includes(`File '${spawnPath}' already exists. Exiting.`);
        const after = refused ? null : statIfPresent(spawnPath);
        const untouched = before && after && before.dev === after.dev && before.ino === after.ino
            && before.size === after.size && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs;
        const fileExists = Boolean(after && !untouched);
        const totalBytes = fileExists ? Number(after.size) : 0;
        const canceled = entry.stopWaitMs !== undefined;
        const key = canceled && spawnResult.key === 'EIO' ? 'USER_CANCELLED' : spawnResult.key;
        const stderr = toolStderr.split(/\r?\n|\r(?!\n)/).filter(Boolean).slice(-20).join('\n');

        const finalResult = {
            command: 'download-finished',
            downloadId,
            success: spawnResult.success && !refused,
            ...(spawnResult.code !== undefined ? { code: spawnResult.code } : {}),
            ...(spawnResult.signal ? { signal: spawnResult.signal } : {}),
            ...(fileExists ? { path: finalPath, filename: finalFilename } : {}),
            fileExists,
            totalBytes,
            ...(canceled ? { canceled: true } : {}),
            timeout: !!spawnResult.timeout,
            ...(refused ? { key: 'EEXIST', error: 'FFmpeg refused to overwrite the destination' }
                : { ...(key ? { key } : {}), ...(spawnResult.error ? { error: spawnResult.error } : {}) }),
            ...(spawnResult.stdout ? { stdout: spawnResult.stdout } : {}),
            ...(stderr ? { stderr } : {}),
            ...(Array.isArray(spawnResult.substitutions) && spawnResult.substitutions.length ? { substitutions: spawnResult.substitutions } : {})
        };

        return finalResult;
    } finally {
        activeDownloads.delete(downloadId);
    }
}
