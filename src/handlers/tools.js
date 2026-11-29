import { spawn } from 'child_process';
import http from 'http';
import fs, { promises as fsp } from 'fs';
import path from 'path';
import { logDebug, getFullEnv, CoAppError, checkBinaries } from '../utils/utils';
import { TEMP_DIR, DEFAULT_TOOL_TIMEOUT, PREVIEW_TOOL_TIMEOUT, MAX_NATIVE_RESPONSE_BYTES } from '../utils/config';
import { register, terminate } from '../core/processes';

const MAX_HEAD_TAIL = 128 * 1024; // 128KB
const STDERR_PROGRESS_FLUSH_MS = 500;
const SIGTERM_STDERR_MARKER = 'received signal 15';
const NO_VIDEO_MARKER = 'Output file does not contain any stream';
const MAX_PREVIEW_BYTES = Math.floor((MAX_NATIVE_RESPONSE_BYTES - 4096) / 4) * 3;
const LOOPBACK_HOST = '127.0.0.1';

function createOutputCapture(prefix, limit = MAX_HEAD_TAIL) {
    let head;
    let tail;
    let tailOffset = 0;
    let totalBytes = 0;

    return {
        append(bytes) {
            if (!Buffer.isBuffer(bytes)) bytes = Buffer.from(bytes, 'utf8');
            const chunkBytes = bytes.length;
            if (totalBytes < limit && chunkBytes) {
                head ||= Buffer.allocUnsafe(limit);
                bytes = bytes.subarray(bytes.copy(head, totalBytes));
            }
            totalBytes += chunkBytes;
            if (!bytes.length) return;

            tail ||= Buffer.allocUnsafe(limit);
            if (bytes.length >= limit) {
                bytes.copy(tail, 0, bytes.length - limit);
                tailOffset = 0;
                return;
            }
            const written = bytes.copy(tail, tailOffset);
            bytes.copy(tail, 0, written);
            tailOffset = (tailOffset + bytes.length) % limit;
        },
        read() {
            const first = head ? head.subarray(0, totalBytes) : Buffer.alloc(0);
            const truncated = totalBytes > 2 * limit;
            let text;
            if (truncated) {
                const last = Buffer.concat([tail.subarray(tailOffset), tail.subarray(0, tailOffset)]);
                text = first.toString('utf8') + `\n...[truncated ${totalBytes - 2 * limit} bytes]...\n` + last.toString('utf8');
            } else {
                text = (tail ? Buffer.concat([first, tail.subarray(0, totalBytes - limit)]) : first).toString('utf8');
            }
            return { [prefix]: text, [prefix + 'Truncated']: truncated, [prefix + 'TotalSize']: totalBytes };
        }
    };
}

async function closeServer(server) {
    if (!server) return;
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(() => resolve()));
}

async function startManifestLoopbackServer(manifestEntries) {
    return new Promise((resolve, reject) => {
        const entryByPath = new Map(manifestEntries.map(entry => [entry.routePath, entry]));
        const server = http.createServer((req, res) => {
            res.setHeader('Connection', 'close');
            let requestPath = '/';
            try {
                requestPath = new URL(req.url || '/', `http://${LOOPBACK_HOST}`).pathname;
            } catch {
                res.writeHead(400);
                res.end();
                return;
            }
            const entry = entryByPath.get(requestPath);

            if (!entry || (req.method !== 'GET' && req.method !== 'HEAD')) {
                res.writeHead(404);
                res.end();
                return;
            }

            res.writeHead(200, {
                'Content-Type': entry.mimeType,
                'Content-Length': entry.byteLength,
                'Cache-Control': 'no-store'
            });

            if (req.method === 'HEAD') {
                res.end();
                return;
            }

            res.end(entry.content);
        });
        server.headersTimeout = 5000;

        server.once('error', reject);
        server.listen(0, LOOPBACK_HOST, () => {
            server.removeListener('error', reject);
            const address = server.address();
            if (!address || typeof address === 'string') {
                server.close(() => reject(new Error('Failed to resolve manifest loopback port')));
                return;
            }
            resolve({ server, port: address.port });
        });
    });
}

async function stageInlineManifestInputs(args, inlineInputs = []) {
    const stagedArgs = [...args];

    if (!Array.isArray(inlineInputs) || inlineInputs.length === 0) {
        return {
            args: stagedArgs,
            async cleanup() {}
        };
    }

    const manifestEntries = [];
    let manifestServer = null;

    try {
        for (const inlineInput of inlineInputs) {
            const argIndexes = [];
            for (let index = 0; index < stagedArgs.length; index += 1) {
                if (stagedArgs[index] === inlineInput?.token) {
                    argIndexes.push(index);
                }
            }

            if (argIndexes.length === 0) continue;
            if (typeof inlineInput?.content !== 'string') {
                throw new Error(`Inline input ${inlineInput?.token || 'unknown'} is missing text content`);
            }

            let extension = null;
            let mimeType = inlineInput?.mimeType || null;
            if (inlineInput?.format === 'dash') {
                extension = 'mpd';
                mimeType ||= 'application/dash+xml';
            } else if (inlineInput?.format === 'hls') {
                extension = 'm3u8';
                mimeType ||= 'application/vnd.apple.mpegurl';
            } else {
                throw new Error(`Unsupported inline input format: ${inlineInput?.format || 'unknown'}`);
            }

            const inlineId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
            manifestEntries.push({
                argIndexes,
                routePath: `/manifest-${inlineId}.${extension}`,
                mimeType,
                format: inlineInput.format,
                content: inlineInput.content,
                byteLength: Buffer.byteLength(inlineInput.content, 'utf8')
            });
        }

        if (manifestEntries.length > 0) {
            manifestServer = await startManifestLoopbackServer(manifestEntries);
            for (const entry of manifestEntries) {
                const servedUrl = `http://${LOOPBACK_HOST}:${manifestServer.port}${entry.routePath}`;
                for (const argIndex of entry.argIndexes) {
                    stagedArgs[argIndex] = servedUrl;
                }
                logDebug(`[Tools] Serving inline ${entry.format} manifest`, { url: servedUrl, argIndexes: entry.argIndexes, bytes: entry.byteLength });
            }
        }
    } catch (error) {
        await closeServer(manifestServer?.server).catch(() => {});
        throw error;
    }

    return {
        args: stagedArgs,
        async cleanup() {
            await closeServer(manifestServer?.server).catch(() => {});
        }
    };
}

/**
 * Universal Tool Handler
 */
export async function handleRunTool(params, responder, hooks = {}) {
    const { tool, args, timeoutMs, job, progressCommand, inlineInputs } = params;
    const { onSpawn, onStderr } = hooks;
    
    let previewDir;
    let outputPath;
    let stagedInputs;
    let keepPreview = false;
    try {
        if (tool !== 'ffmpeg') throw new CoAppError(`Invalid tool: ${tool}`, 'EINVAL');
        const toolPath = checkBinaries('ffmpeg');
        const finalArgs = [...args];
        const format = job?.output?.format || 'jpg';
        if (job?.kind === 'preview' && job.output) {
            if (typeof format !== 'string' || /[/\\]/.test(format) || format.includes('\0')) {
                throw new CoAppError('Invalid preview file extension', 'EINVAL');
            }
            previewDir = await fsp.mkdtemp(path.join(TEMP_DIR, 'preview-'));
            outputPath = path.join(previewDir, `preview.${format}`);
            finalArgs.push('-y', outputPath);
        }

        stagedInputs = await stageInlineManifestInputs(finalArgs, inlineInputs);
        const fallbackTimeout = job?.kind === 'preview' ? PREVIEW_TOOL_TIMEOUT : DEFAULT_TOOL_TIMEOUT;
        const effectiveTimeout = typeof timeoutMs === 'number' ? timeoutMs : (job?.kind === 'download' ? 0 : fallbackTimeout);
        const stdout = createOutputCapture('stdout');
        const stderr = createOutputCapture('stderr');
        let progress;
        let progressTimer;
        let stderrSuffix = '';
        let receivedSigterm = false;
        let noVideoStream = false;
        const flushProgress = () => {
            clearTimeout(progressTimer);
            progressTimer = null;
            if (progress) responder.send({ command: progressCommand, downloadId: job?.id, chunk: progress.read().chunk });
            progress = null;
        };

        logDebug('[Tools] Executing:', { command: toolPath, args: stagedInputs.args, job });
        const child = spawn(toolPath, stagedInputs.args, { env: getFullEnv() });
        const result = await new Promise(resolve => {
            let timedOut = false;
            let spawnError;
            child.on('error', err => {
                if (!child.pid) spawnError = err;
                logDebug('[Tools] Process error:', err.code, err.message);
            });
            child.stdout.on('data', bytes => stdout.append(bytes));
            child.stderr.on('data', bytes => {
                stderr.append(bytes);
                const text = stderrSuffix + bytes.toString('utf8');
                receivedSigterm ||= text.includes(SIGTERM_STDERR_MARKER);
                noVideoStream ||= text.includes(NO_VIDEO_MARKER);
                stderrSuffix = text.slice(1 - NO_VIDEO_MARKER.length);
                if (onStderr) onStderr(bytes);
                if (progressCommand) {
                    progress ||= createOutputCapture('chunk', 32 * 1024);
                    progress.append(bytes);
                    if (!progressTimer) progressTimer = setTimeout(flushProgress, STDERR_PROGRESS_FLUSH_MS);
                }
            });

            const timer = effectiveTimeout > 0 ? setTimeout(() => {
                if (child.exitCode !== null || child.signalCode !== null) return;
                timedOut = true;
                logDebug('[Tools] Execution timed out:', { tool, job, timeoutMs: effectiveTimeout });
                terminate(child);
            }, effectiveTimeout) : null;

            child.once('close', (code, signal) => {
                clearTimeout(timer);
                flushProgress();
                logDebug('[Tools] Process closed:', { tool, job, code, signal });
                const output = { ...stdout.read(), ...stderr.read() };
                if (timedOut) {
                    resolve({ success: false, timeout: true, ...output, code: null, signal: signal || 'SIGTERM', key: 'ETIMEDOUT' });
                } else if (spawnError) {
                    resolve({ success: false, error: spawnError.message, key: spawnError.code === 'ENOENT' ? 'ENOENT' : 'EIO', ...output });
                } else {
                    const key = signal || child.killed || receivedSigterm ? 'USER_CANCELLED' : code !== 0 ? 'EIO' : null;
                    resolve({ success: code === 0, code, signal, ...output, ...(key ? { key } : {}) });
                }
            });
            register(child, job?.kind !== 'download' ? { type: 'processing' } : {});
            if (onSpawn) onSpawn(child);
        });

        if (outputPath && !result.timeout && fs.existsSync(outputPath)) {
            if ((await fsp.stat(outputPath)).size > MAX_PREVIEW_BYTES) {
                return { ...result, success: false, error: 'Preview exceeds the native messaging size limit', key: 'EOVERFLOW' };
            }
            const buffer = await fsp.readFile(outputPath);
            const mime = format === 'png' ? 'image/png' : 'image/jpeg';
            result.data = { previewUrl: `data:${mime};base64,${buffer.toString('base64')}`, noVideoStream };
            keepPreview = job.output.temp === false;
        }
        return result;
    } catch (err) {
        return {
            success: false,
            error: err.message,
            key: err.key || 'internalError',
            substitutions: err.substitutions || []
        };
    } finally {
        if (stagedInputs) await stagedInputs.cleanup();
        if (previewDir && !keepPreview) {
            if (outputPath) await fsp.unlink(outputPath).catch(() => {});
            await fsp.rmdir(previewDir).catch(() => {});
        }
    }
}
