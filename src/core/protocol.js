import { logDebug } from '../utils/utils';
import { MAX_NATIVE_RESPONSE_BYTES } from '../utils/config';

/**
 * Protocol – Raw frame reading and writing for Native Messaging
 */
export class Protocol {
    constructor(onMessage, onPipeClosed) {
        this.buffer = Buffer.alloc(0);
        this.onMessage = onMessage;
        this.onPipeClosed = onPipeClosed;
        this.pipeClosed = false;

        process.stdin.on('data', this.handleData.bind(this));
        process.stdin.on('error', (err) => {
            logDebug(`[Protocol] STDIN ERROR: ${err.code} - ${err.message}`);
            process.exit(1);
        });
        
        process.stdout.on('error', (err) => {
            if (this.pipeClosed) return;
            this.pipeClosed = true;
            logDebug('[Protocol] stdout closed:', err.code);
            this.onPipeClosed?.();
        });

        process.stdin.on('end', () => {
            if (this.pipeClosed) return;
            this.pipeClosed = true;
            logDebug('[Protocol] STDIN ended - entering silent mode');
            if (this.onPipeClosed) this.onPipeClosed();
        });
    }

    handleData(chunk) {
        this.buffer = Buffer.concat([this.buffer, chunk]);
        this.parse();
    }

    parse() {
        while (this.buffer.length >= 4) {
            const length = this.buffer.readUInt32LE(0);
            if (this.buffer.length < length + 4) break;

            const payload = this.buffer.subarray(4, length + 4);
            this.buffer = this.buffer.subarray(length + 4);

            try {
                const message = JSON.parse(payload.toString('utf8'));
                if (this.onMessage) this.onMessage(message);
            } catch (error) {
                logDebug('[Protocol] Invalid JSON frame:', error.message);
            }
        }
    }

    send(message, requestId = null, onWritten) {
        if (this.pipeClosed) {
            onWritten?.();
            return;
        }

        try {
            let payload = requestId ? { ...message, id: requestId } : message;
            if (payload.command !== 'download-progress') {
                const logPayload = { ...payload };
                for (const field of ['stdout', 'stderr', 'chunk']) {
                    const value = logPayload[field];
                    if (typeof value === 'string' && value.length > 8192) {
                        logPayload[field] = value.slice(0, 4096) + '\n…[log excerpt]…\n' + value.slice(-4096);
                    }
                }
                if (typeof logPayload.data?.previewUrl === 'string' && logPayload.data.previewUrl.startsWith('data:')) {
                    logPayload.data = { ...logPayload.data, previewUrl: `[embedded preview, ${logPayload.data.previewUrl.length} characters]` };
                }
                logDebug('[Protocol] Sending:', logPayload);
            }
            let body = Buffer.from(JSON.stringify(payload), 'utf8');
            if (body.length > MAX_NATIVE_RESPONSE_BYTES && (payload.stdout || payload.stderr)) {
                payload = { ...payload };
                for (const stream of ['stdout', 'stderr']) {
                    if (!payload[stream]) continue;
                    payload[stream] = '[Omitted to fit native messaging response limit]';
                    payload[stream + 'Truncated'] = true;
                }
                body = Buffer.from(JSON.stringify(payload), 'utf8');
            }
            if (body.length > MAX_NATIVE_RESPONSE_BYTES) {
                logDebug('[Protocol] Response exceeds native messaging limit:', body.length);
                const { command, downloadId, id, operation } = payload;
                payload = { command, downloadId, id, operation, success: false, key: 'EOVERFLOW',
                    error: 'Response exceeds the native messaging size limit' };
                body = Buffer.from(JSON.stringify(payload), 'utf8');
            }
            if (body.length > MAX_NATIVE_RESPONSE_BYTES) {
                logDebug('[Protocol] Correlation fields exceed response limit');
                onWritten?.();
                return;
            }

            const header = Buffer.alloc(4);
            header.writeUInt32LE(body.length, 0);

            process.stdout.write(Buffer.concat([header, body]), onWritten);
        } catch (err) {
            logDebug('[Protocol] Send Error:', err.message);
            onWritten?.();
        }
    }
}
