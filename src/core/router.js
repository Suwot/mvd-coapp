import os from 'os';
import { IDLE_TIMEOUT, VALIDATION_SCHEMA } from '../utils/config';
import { logDebug, reportLogStatus, checkBinaries, getFreeDiskSpace, getConnectionInfo, CoAppError } from '../utils/utils';
import { cancelDirectDownloads, handleDownload } from '../handlers/downloader';
import { handleFileSystem } from '../handlers/filesystem';
import { handleRunTool } from '../handlers/tools';
import { Protocol } from './protocol';
import { cancelLinuxDialogs } from './linux-dialog';
import { clearProcessing, getActiveProcessCount, killAll, setProcessCountCallback } from './processes';

const HANDLERS = {
    'download-v2': handleDownload,
    'direct-download': handleDownload,
    'cancel-download-v2': handleDownload,
    'fileSystem': handleFileSystem,
    'runTool': handleRunTool,
    'get-disk-space': async (req) => {
        const free = await getFreeDiskSpace(req.path || os.homedir());
        return { success: true, freeDiskSpace: free };
    },
    'kill-processing': async () => { 
        const killedCount = clearProcessing('manual');
        return { success: true, from: 'kill-processing', killedCount }; 
    },
    'quit': () => requestShutdown('quit_command')
};

let commandCounter = 0;
let activeHandlers = 0;
let idleTimer = null;
let shutdownReason = null;
let shutdownSent = false;
let messagingProtocol;

function settleWhenIdle() {
    if (activeHandlers || getActiveProcessCount() || idleTimer) return;
    if (shutdownReason) {
        if (shutdownSent) return;
        shutdownSent = true;
        logDebug(`[Router] Shutdown: ${shutdownReason}`);
        messagingProtocol.send({ command: 'shutdown', reason: shutdownReason }, null, () => process.exit(0));
        return;
    }
    idleTimer = setTimeout(() => {
        idleTimer = null;
        requestShutdown('idle_timeout');
    }, IDLE_TIMEOUT);
}

function requestShutdown(reason) {
    shutdownReason ||= reason;
    clearTimeout(idleTimer);
    idleTimer = null;
    if (reason !== 'pipe_closed') {
        cancelDirectDownloads();
        cancelLinuxDialogs();
        killAll(reason);
    }
    settleWhenIdle();
}

function validateRequest(request) {
    const fields = VALIDATION_SCHEMA[request.command];
    if (!fields) return;

    for (const field of fields) {
        const value = request[field] ?? request.params?.[field];
        if (value === undefined) {
            throw new CoAppError(`Missing required field: ${field}`, 'EINVAL');
        }
    }
}

async function routeRequest(request, protocol) {
    if (shutdownReason || !request || typeof request.command !== 'string') return;
    const { id, command } = request;
    logDebug(`[Router] Routing: ${command} (id: ${id || 'fire-and-forget'})`, request);
    const handler = Object.prototype.hasOwnProperty.call(HANDLERS, request.command) && HANDLERS[request.command];
    if (!handler) {
        logDebug(`[Router] Unknown command received: ${request.command}`);
        protocol.send({ error: `Unknown command: ${request.command}`, key: 'ENOSYS' }, request.id);
        return;
    }

    activeHandlers++;
    if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
    }

    try {
        validateRequest(request);

        
        // Report log size every 10 commands to keep UI fresh without overhead
        if (++commandCounter % 10 === 0) {
            reportLogStatus({ send: (msg) => protocol.send(msg) });
        }

        const result = await handler(request, { send: (msg) => protocol.send(msg) });
        if (result) protocol.send(result, request.id);
    } catch (err) {
        const key = err.key || err.code || 'internalError';
        logDebug(`[Router] Error executing ${request.command}:`, key, err.message);
        protocol.send({ 
            success: false, 
            error: err.message, 
            key,
            substitutions: err.substitutions || []
        }, request.id);
    } finally {
        activeHandlers--;
        settleWhenIdle();
    }
}

export function initializeMessaging() {
    const protocol = new Protocol(
        (message) => routeRequest(message, protocol),
        () => requestShutdown('pipe_closed')
    );

    messagingProtocol = protocol;
    process.on('SIGINT', () => requestShutdown('SIGINT'));
    process.on('SIGTERM', () => requestShutdown('SIGTERM'));
    setProcessCountCallback(settleWhenIdle);
    settleWhenIdle();

    // Initial handshake info
    protocol.send(getConnectionInfo());

    // Non-blocking binary check
    const status = checkBinaries();
    if (!status.success) protocol.send({ command: 'binary-status', ...status });
}
