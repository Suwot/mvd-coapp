import fs, { promises as fsp } from 'fs';
import path from 'path';
import os from 'os';
import http from 'http';
import https from 'https';
import { pipeline } from 'stream';
import { promisify } from 'util';
import { logDebug, getFreeDiskSpace, normalizeForFsWindows, sanitizeFilename, ensureUniqueFilename } from '../utils/utils';
import { IS_WINDOWS } from '../utils/config';
import { handleRunTool } from './tools';

const activeDownloads = new Map();
const pipeToFile = promisify(pipeline);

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

function isPathInUse(fullPath) {
    for (const entry of activeDownloads.values()) {
        if (entry?.finalPath === fullPath) return true;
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
        if (name === 'timestamp' || value == null) continue;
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
    let stagingDir;
    let outputPath;
    let ownsOutput = false;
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
            const transport = currentUrl.protocol === 'https:' ? https : http;
            response = await new Promise((resolve, reject) => {
                requestHandle = transport.get(currentUrl, { headers }, resolve);
                requestHandle.once('error', reject);
            });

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

        // Stage only replacements. A new filename can be opened exclusively on any supported filesystem.
        if (replaceExisting) {
            stagingDir = fs.mkdtempSync(path.join(path.dirname(writePath), '.mvd-'));
        }
        outputPath = stagingDir ? path.join(stagingDir, 'download') : writePath;
        const fd = fs.openSync(outputPath, 'wx');
        ownsOutput = true;
        const output = fs.createWriteStream(outputPath, { fd });

        const totalBytes = Number(response.headers['content-length']) || 0;
        let lastProgressAt = startedAt;
        response.on('data', (chunk) => {
            downloadedBytes += chunk.length;
            const now = Date.now();
            if (totalBytes <= 0 || now - lastProgressAt < 500) return;
            lastProgressAt = now;
            responder.send({
                command: 'download-progress',
                downloadId,
                downloadedBytes,
                totalBytes,
                progress: Math.min(99.999, Math.round((downloadedBytes / totalBytes) * 100000) / 1000),
                elapsedTime: Math.round((now - startedAt) / 1000)
            });
        });

        await pipeToFile(response, output);
        if (canceled) throw new Error('Download canceled');
        // No async gap between checking cancellation and publishing the replacement.
        if (stagingDir) fs.renameSync(outputPath, writePath);
        ownsOutput = false;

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
        logDebug('[Downloader] Direct download failed', { downloadId, canceled, httpStatus: error.httpStatus, code: error.code });
        return {
            command: 'download-finished',
            downloadId,
            success: false,
            fileExists: false,
            ...(canceled ? { canceled: true } : {}),
            ...(Number.isFinite(error.httpStatus) ? { httpStatus: error.httpStatus } : {}),
            ...(error.responseHeaders ? { responseHeaders: error.responseHeaders } : {}),
            error: canceled ? 'Download canceled' : error.message
        };
    } finally {
        if (ownsOutput) await fsp.unlink(outputPath).catch(err => logDebug('[Downloader] Partial output cleanup failed:', err.code));
        if (stagingDir) await fsp.rmdir(stagingDir).catch(err => logDebug('[Downloader] Staging directory cleanup failed:', err.code));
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
        return { command: 'download-finished', downloadId, success: false, key: 'EEXIST', error: 'Download ID already active' };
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
    const fallback = /^[a-z0-9_-]+$/i.test(downloadId) ? `download-${downloadId}` : 'download';
    const sanitized = sanitizeFilename(filename, fallback, container);
    const replaceExisting = allowOverwrite && !isPathInUse(path.join(resolvedDir, filename));
    const finalFilename = replaceExisting
        ? filename
        : ensureUniqueFilename(resolvedDir, sanitized, isPathInUse);
    
    const finalPath = path.resolve(resolvedDir, finalFilename);
    const spawnPath = normalizeForFsWindows(finalPath);
    const uiPath = buildUiPath(finalPath);
    const entry = { finalPath };
    activeDownloads.set(downloadId, entry);

    try {
        logDebug(`[Downloader] Path resolved: ${finalPath}`);
        responder.send({ command: 'filename-resolved', downloadId, resolvedFilename: finalFilename, path: uiPath });

        if (command === 'direct-download') {
            return await startDirectDownload(params, responder, { finalPath, finalFilename, replaceExisting, entry });
        }

        const spawnResult = await handleRunTool({
            tool: 'ffmpeg',
            args: [...(allowOverwrite && !replaceExisting ? argsBeforeOutput.filter(arg => arg !== '-y') : argsBeforeOutput), spawnPath],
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

        const fileExists = fs.existsSync(spawnPath);
        const stderr = String(spawnResult.stderr || '').split(/\r?\n|\r(?!\n)/).filter(Boolean).slice(-20).join('\n');

        const finalResult = {
            command: 'download-finished',
            downloadId,
            success: spawnResult.success,
            ...(spawnResult.code !== undefined ? { code: spawnResult.code } : {}),
            ...(spawnResult.signal ? { signal: spawnResult.signal } : {}),
            ...(fileExists ? { path: finalPath } : {}),
            fileExists,
            timeout: !!spawnResult.timeout,
            ...(spawnResult.key ? { key: spawnResult.key } : {}),
            ...(spawnResult.error ? { error: spawnResult.error } : {}),
            ...(spawnResult.stdout ? { stdout: spawnResult.stdout } : {}),
            ...(stderr ? { stderr } : {}),
            ...(Array.isArray(spawnResult.substitutions) && spawnResult.substitutions.length ? { substitutions: spawnResult.substitutions } : {})
        };

        return finalResult;
    } finally {
        activeDownloads.delete(downloadId);
    }
}
