import { logDebug } from '../utils/utils';
import { IS_WINDOWS } from '../utils/config';

const allProcesses = new Set();
const processingTasks = new Map();
let isShuttingDown = false;
let onProcessCountChange = null;
const terminating = new Set();

export function terminate(child) {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null || terminating.has(child)) return false;
    terminating.add(child);
    const force = setTimeout(() => child.kill('SIGKILL'), 2000);
    child.once('exit', () => {
        clearTimeout(force);
        terminating.delete(child);
    });
    return child.kill(IS_WINDOWS ? 'SIGKILL' : 'SIGTERM');
}

export function setProcessCountCallback(cb) {
    onProcessCountChange = cb;
}

export function getActiveProcessCount() {
    return allProcesses.size;
}

export function register(child, onProcessingCancel) {
    if (!child || !child.pid) return;
    
    allProcesses.add(child);
    if (onProcessCountChange) onProcessCountChange(allProcesses.size);

    if (onProcessingCancel) processingTasks.set(child, onProcessingCancel);
    
    const cleanup = () => {
        if (!allProcesses.has(child)) return;
        allProcesses.delete(child);
        processingTasks.delete(child);
        if (onProcessCountChange) onProcessCountChange(allProcesses.size);
    };
    child.once('close', cleanup);
    if (isShuttingDown) terminate(child);
}

export function killAll(reason = 'shutdown') {
    if (isShuttingDown) return;
    isShuttingDown = true;

    logDebug(`[Processes] Stopping ${allProcesses.size} processes. Reason: ${reason}`);
    allProcesses.forEach(terminate);
}

/**
 * Kill only processing tasks such as media analysis and preview generation.
 * preserved from original clearProcessing
 */
export function clearProcessing(reason = 'cache clear') {
    const count = processingTasks.size;
    if (count === 0) return 0;

    logDebug(`[Processes] Clearing ${count} processing tasks. Reason: ${reason}`);
    for (const [child, onCancel] of processingTasks) {
        if (terminate(child)) onCancel();
    }
    processingTasks.clear();
    return count;
}

// At process exit there is no event loop left to wait for graceful termination.
process.on('exit', () => {
    for (const child of allProcesses) {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
});
process.on('uncaughtException', (err) => {
    logDebug('[Processes] Uncaught Exception:', err?.message || err);
    process.exit(1);
});
