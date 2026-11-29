import os from 'os';
import { IDLE_TIMEOUT, VALIDATION_SCHEMA } from '../utils/config';
import { logDebug, reportLogStatus, checkBinaries, getFreeDiskSpace, getConnectionInfo, CoAppError } from '../utils/utils';
import { handleDownload } from '../handlers/downloader';
import { handleFileSystem } from '../handlers/filesystem';
import { handleRunTool } from '../handlers/tools';
import { Protocol } from './protocol';
import { clearProcessing, getActiveProcessCount, setProcessCountCallback } from './processes';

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
    'quit': async () => { 
        if (messagingProtocol) messagingProtocol.send({ command: 'shutdown', reason: 'quit_command' }); // notify extension
        setTimeout(() => process.exit(0), 100); 
    }
};

let commandCounter = 0;
let activeHandlers = 0;
let idleTimer = null;
let isPipeClosed = false;
let messagingProtocol = null; // Store protocol for shutdown notifications

function startIdleTimer() {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
        if (activeHandlers === 0 && getActiveProcessCount() === 0) {
            logDebug('[Router] Idle timeout reached - exiting');
            if (messagingProtocol) messagingProtocol.send({ command: 'shutdown', reason: 'idle_timeout' }); // notify extension
            setTimeout(() => process.exit(0), 100);
        }
    }, IDLE_TIMEOUT);
}

function checkGracefulExit() {
    if (isPipeClosed && activeHandlers === 0 && getActiveProcessCount() === 0) {
        logDebug('[Router] Pipe closed and no active operations - exiting');
        if (messagingProtocol) messagingProtocol.send({ command: 'shutdown', reason: 'pipe_closed' }); // notify extension
        setTimeout(() => process.exit(0), 100);
    }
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
    if (!request || typeof request.command !== 'string') return;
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

        const { id, command } = request;
        logDebug(`[Router] Routing: ${command} (id: ${id || 'fire-and-forget'})`);
        
        // Report log size every 10 commands to keep UI fresh without overhead
        if (++commandCounter % 10 === 0) {
            reportLogStatus({ send: (msg) => protocol.send(msg) });
        }

        const result = await handler(request, { send: (msg) => protocol.send(msg) });
        if (result) protocol.send(result, request.id);
    } catch (err) {
        const key = err.key || err.code || 'internalError';
        logDebug(`[Router] Error executing ${request.command}:`, key);
        protocol.send({ 
            success: false, 
            error: err.message, 
            key,
            substitutions: err.substitutions || []
        }, request.id);
    } finally {
        activeHandlers--;
        if (activeHandlers === 0) {
            startIdleTimer();
            checkGracefulExit();
        }
    }
}

export function initializeMessaging() {
    const protocol = new Protocol(
        (message) => routeRequest(message, protocol),
        () => {
            isPipeClosed = true;
            checkGracefulExit();
        }
    );

    messagingProtocol = protocol; // Store for shutdown notifications

    // Trigger exit check whenever a child process finishes
    setProcessCountCallback(() => {
        if (activeHandlers === 0) checkGracefulExit();
    });

    startIdleTimer();

    // Initial handshake info
    protocol.send(getConnectionInfo());

    // Non-blocking binary check
    const status = checkBinaries();
    if (!status.success) protocol.send({ command: 'binary-status', ...status });
}
