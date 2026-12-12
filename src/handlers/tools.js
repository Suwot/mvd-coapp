import { StringDecoder } from 'string_decoder';
import { spawn } from 'child_process';
import http from 'http';
import fs, { promises as fsp } from 'fs';
import path from 'path';
import { logDebug, getFullEnv, CoAppError, checkBinaries } from '../utils/utils';
import { TEMP_DIR, DEFAULT_TOOL_TIMEOUT, PREVIEW_TOOL_TIMEOUT, MAX_NATIVE_RESPONSE_BYTES } from '../utils/config';
import { register, terminate } from '../core/processes';

const LINE_LIMIT = 8 * 1024;
const MAX_HEAD_TAIL = 128 * 1024; // 128KB
const STDERR_PROGRESS_FLUSH_MS = 500;
const NO_VIDEO_MARKER = 'Output file does not contain any stream';
const MAX_PREVIEW_BYTES = Math.floor((MAX_NATIVE_RESPONSE_BYTES - 4096) / 4) * 3;
const LOOPBACK_HOST = '127.0.0.1';

function createOutputCapture(prefix) {
    const headLimit = prefix === 'stdout' ? MAX_HEAD_TAIL : 0;
    const limit = headLimit || 32 * 1024;
    let head;
    let tail;
    let tailOffset = 0;
    let totalBytes = 0;

    return {
        append(bytes) {
            const chunkBytes = bytes.length;
            if (totalBytes < headLimit && chunkBytes) {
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
            const truncated = totalBytes > headLimit + limit;
            let text;
            if (truncated) {
                const last = Buffer.concat([tail.subarray(tailOffset), tail.subarray(0, tailOffset)]);
                let start = 0;
                while (start < last.length && (last[start] & 0xc0) === 0x80) start++;
                text = last.toString('utf8', start);
                if (head) text = first.toString('utf8') + `\n...[truncated ${totalBytes - 2 * limit} bytes]...\n` + text;
            } else {
                text = (tail ? Buffer.concat([first, tail.subarray(0, totalBytes - headLimit)]) : first).toString('utf8');
            }
            return { [prefix]: text, [prefix + 'Truncated']: truncated, [prefix + 'TotalSize']: totalBytes };
        }
    };
}

function createStderrReader(job, onProgress, refusalMarker) {
    const decoder = new StringDecoder('utf8');
    const tail = createOutputCapture('stderr');
    const progress = onProgress ? { currentTime: 0, downloadedBytes: 0, currentSegment: 0 } : null;
    const stats = {};
    let hasDuration = false;
    let input = job?.enrich ? '' : null;
    let inputDescription;
    let partial = '';
    let markerSuffix = '';
    let markerFound = false;
    let timer;

    function observe(line) {
        let changed = false;
        const time = line.match(/out_time_us=(\d+)/);
        if (time) {
            progress.currentTime = Number(time[1]) / 1e6;
            changed = true;
        }
        const total = line.match(/total_size=(\d+)/);
        if (total) {
            progress.downloadedBytes = Math.max(progress.downloadedBytes, Number(total[1]));
            changed = true;
        }
        if (/^(?:frame|L?size)\s*=/.test(line)) {
            const clock = line.match(/\btime=(\d+):(\d\d):(\d\d(?:\.\d+)?)/);
            if (clock) {
                progress.currentTime = Number(clock[1]) * 3600 + Number(clock[2]) * 60 + Number(clock[3]);
                if (line.includes('Lsize') && !hasDuration) stats.finalDuration = progress.currentTime;
                changed = true;
            }
            const size = line.match(/size=\s*([\d.]+)\s*([kmg]?)(i?)b?/i);
            if (size && Number.isFinite(Number(size[1]))) {
                const scale = (size[3] ? 1024 : 1000) ** ' kmg'.indexOf(size[2].toLowerCase());
                progress.downloadedBytes = Math.max(progress.downloadedBytes, Math.round(Number(size[1]) * scale));
                changed = true;
            }
        }
        if (/Opening\s+['"][^'"]+['"] for reading/.test(line)) {
            progress.currentSegment++;
            changed = true;
        }
        const duration = line.match(/\bduration_us:(\d+)/);
        if (duration) {
            stats.finalDuration = Number(duration[1]) / 1e6;
            hasDuration = true;
        }
        const bitrate = line.match(/bitrate=\s*([\d.]+)kbits\/s/i);
        if (bitrate) stats.bitrateKbps = Math.round(Number(bitrate[1]));
        const sizes = line.match(/video:(\d+)ki?b\s+audio:(\d+)ki?b\s+subtitle:(\d+)ki?b\s+other streams:(\d+)ki?b/i);
        if (sizes) {
            stats.videoSize = Number(sizes[1]) * 1024;
            stats.audioSize = Number(sizes[2]) * 1024;
            stats.subtitleSize = Number(sizes[3]) * 1024;
            stats.otherSize = Number(sizes[4]) * 1024;
        }
        return changed;
    }

    function flush() {
        clearTimeout(timer);
        timer = null;
        onProgress({ ffmpeg: { ...progress }, ...(inputDescription ? { inputDescription } : {}) });
        inputDescription = undefined;
    }

    function finishInput() {
        if (input) inputDescription = input;
        input = null;
    }

    function accept(line) {
        if (!line) return;
        if (input !== null) {
            if (/^(?:Stream mapping:|Output #\d+,)/.test(line)) finishInput();
            else if (/^Input #\d+,/.test(line) || (input && /^(?:Duration:|Stream #)/.test(line))) {
                if (input.length + line.length < 64 * 1024) input += line + '\n';
                else finishInput();
            }
        }
        if (progress && (observe(line) || inputDescription) && !timer) timer = setTimeout(flush, STDERR_PROGRESS_FLUSH_MS);
    }

    // Long URLs can span child writes. Keep both the opening and closing markers.
    function appendFragment(fragment) {
        partial += fragment;
        if (partial.length > LINE_LIMIT) partial = partial.slice(0, LINE_LIMIT / 2) + '…' + partial.slice(1 - LINE_LIMIT / 2);
    }

    return {
        append(bytes) {
            tail.append(bytes);
            const text = decoder.write(bytes);
            if (!markerFound) {
                const marker = refusalMarker || NO_VIDEO_MARKER;
                const combined = markerSuffix + text;
                markerFound = combined.includes(marker);
                markerSuffix = combined.slice(1 - marker.length);
            }
            if (input === null && !progress) return;
            let start = 0;
            for (const match of text.matchAll(/[\r\n]/g)) {
                appendFragment(text.slice(start, match.index));
                accept(partial.trim());
                partial = '';
                start = match.index + 1;
            }
            appendFragment(text.slice(start));
        },
        finish() {
            accept((partial + decoder.end()).trim());
            finishInput();
            if (progress && (timer || inputDescription)) flush();
            return {
                ...tail.read(),
                ...(refusalMarker ? { refused: markerFound } : { noVideoStream: markerFound }),
                ...(progress ? { ffmpeg: { ...progress, stats } } : { inputDescription })
            };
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
export async function handleRunTool(params, hooks = {}) {
    const { tool, args, timeoutMs, job, inlineInputs } = params;
    const { onSpawn, onProgress, refusalMarker } = hooks;
    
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
        const stdout = onProgress ? null : createOutputCapture('stdout');
        const stderr = createStderrReader(job, onProgress, refusalMarker);

        logDebug('[Tools] Executing:', { command: toolPath, args: stagedInputs.args, job });
        const child = spawn(toolPath, stagedInputs.args, {
            env: getFullEnv(), stdio: ['pipe', stdout ? 'pipe' : 'ignore', 'pipe']
        });
        const result = await new Promise(resolve => {
            let timedOut = false;
            let processingCanceled = false;
            let spawnError;
            child.on('error', err => {
                if (!child.pid) spawnError = err;
                logDebug('[Tools] Process error:', err.code, err.message);
            });
            if (stdout) child.stdout.on('data', stdout.append);
            child.stderr.on('data', stderr.append);

            const timer = effectiveTimeout > 0 ? setTimeout(() => {
                if (child.exitCode !== null || child.signalCode !== null) return;
                timedOut = true;
                logDebug('[Tools] Execution timed out:', { tool, job, timeoutMs: effectiveTimeout });
                terminate(child);
            }, effectiveTimeout) : null;

            child.once('close', (code, signal) => {
                clearTimeout(timer);
                logDebug('[Tools] Process closed:', { tool, job, code, signal });
                const output = { ...stdout?.read(), ...stderr.finish() };
                if (timedOut) {
                    resolve({ success: false, timeout: true, ...output, code: null, signal: signal || 'SIGTERM', key: 'ETIMEDOUT' });
                } else if (spawnError) {
                    resolve({ success: false, error: spawnError.message, key: spawnError.code === 'ENOENT' ? 'ENOENT' : 'EIO', ...output });
                } else {
                    const success = code === 0 && !processingCanceled;
                    const key = processingCanceled ? 'USER_CANCELLED' : success ? null : 'EIO';
                    resolve({ success, code, signal, ...output, ...(key ? { key } : {}) });
                }
            });
            register(child, job?.kind !== 'download' ? () => { processingCanceled = true; } : undefined);
            if (onSpawn) onSpawn(child);
        });

        if (outputPath && !result.timeout && fs.existsSync(outputPath)) {
            if ((await fsp.stat(outputPath)).size > MAX_PREVIEW_BYTES) {
                return { ...result, success: false, error: 'Preview exceeds the native messaging size limit', key: 'EOVERFLOW' };
            }
            const buffer = await fsp.readFile(outputPath);
            const mime = format === 'png' ? 'image/png' : 'image/jpeg';
            result.data = { previewUrl: `data:${mime};base64,${buffer.toString('base64')}`, noVideoStream: result.noVideoStream };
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
