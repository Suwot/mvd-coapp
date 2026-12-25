/* global COAPP_BINARY_METADATA */
import fs from 'fs';
import path from 'path';
import os from 'os';
import { execFile } from 'child_process';
import { 
	TEMP_DIR, LOG_FILE, BINARIES, IS_WINDOWS, LOG_MAX_SIZE, LOG_KEEP_SIZE,
	INVALID_FILENAME_CHARS, WINDOWS_RESERVED_NAMES, APP_VERSION, isSnap, tempDirError
} from './config';

export { TEMP_DIR, LOG_FILE };

let logCounter = 0;

/**
 * Simplified Logger - Persistent append-only diagnostics
 */
export function logDebug(...args) {
	let fd;
	try {
		const { O_CREAT, O_APPEND, O_RDWR, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
		fd = fs.openSync(LOG_FILE, O_CREAT | O_APPEND | O_RDWR | (IS_WINDOWS ? 0 : O_NOFOLLOW | O_NONBLOCK), 0o600);
		const stats = fs.fstatSync(fd);
		if (!stats.isFile()) return { code: 'LOG_NOT_FILE' };
		if (!IS_WINDOWS) {
			if (stats.uid !== process.getuid() || stats.nlink !== 1) return { code: 'LOG_UNSAFE_OWNER_OR_LINKS' };
			if ((stats.mode & 0o777) !== 0o600) fs.fchmodSync(fd, 0o600);
		}

		if (++logCounter % 100 === 0 && stats.size > LOG_MAX_SIZE) {
			const buffer = Buffer.alloc(LOG_KEEP_SIZE);
			const bytes = fs.readSync(fd, buffer, 0, LOG_KEEP_SIZE, stats.size - LOG_KEEP_SIZE);
			const newline = buffer.indexOf(10);
			fs.ftruncateSync(fd, 0);
			if (newline >= 0 && newline < bytes) fs.appendFileSync(fd, buffer.subarray(newline + 1, bytes));
		}

		const message = args.map(arg => {
			if (typeof arg !== 'object' || arg === null) return String(arg);
			try {
				const seen = new WeakSet();
				return JSON.stringify(arg, (k, v) => {
					if (typeof v === 'object' && v !== null) {
						if (seen.has(v)) return '[Circular]';
						seen.add(v);
					}
					return v;
				});
			} catch { return '[Object]'; }
		}).join(' ');

		fs.appendFileSync(fd, `${new Date().toISOString()} - ${message}\n`);
	} catch (error) { return systemError(error); } finally {
		try { if (fd !== undefined) fs.closeSync(fd); } catch { /* ignore */ }
	}
}

/**
 * Reports current log statistics to the extension
 */
export function reportLogStatus(responder) {
	try {
		const stats = fs.statSync(LOG_FILE);
		responder.send({
			command: 'log-status',
			logFileSize: stats.size,
			logFile: LOG_FILE,
			logsFolder: TEMP_DIR
		});
	} catch { /* ignore */ }
}

// Keep OS error properties that Error serialization omits. Messages can include request data.
export function systemError(error) {
	return { code: error.code || error.key, errno: error.errno, syscall: error.syscall };
}

export function checkBinaries(name) {
	const binaryPath = BINARIES[name];
	try {
		fs.statSync(binaryPath);
		return binaryPath;
	} catch (error) {
		throw Object.assign(new CoAppError(`${name} not found, please reinstall`, 'binaryNotFound', [name]),
			systemError(error), { nativeCode: error.code });
	}
}

export function getConnectionInfo(startupLogError) {
	let logFileSize = 0;
	try {
		logFileSize = fs.statSync(LOG_FILE).size;
	} catch { /* startup logging already records an error when available */ }

	// The package inventory describes shipped files. The stat describes the configured path today.
	const packaged = typeof COAPP_BINARY_METADATA === 'undefined' ? {} : COAPP_BINARY_METADATA;
	const binaries = {};
	for (const [component, binaryPath] of Object.entries(BINARIES)) {
		if (!binaryPath) continue;
		const binary = binaries[component] = { path: binaryPath, packaged: packaged[component] };
		try {
			const stat = fs.statSync(binaryPath);
			binary.present = true;
			binary.isFile = stat.isFile();
			binary.size = stat.size;
			if (!IS_WINDOWS) binary.hasExecuteBits = Boolean(stat.mode & 0o111);
		} catch (error) {
			binary.present = error.code === 'ENOENT' || error.code === 'ENOTDIR' ? false : undefined;
			binary.error = systemError(error);
		}
	}

	return {
		command: 'validateConnection',
		alive: true,
		success: true,
		version: APP_VERSION,
		buildTarget: process.env.MVD_COAPP_BUILD_TARGET,
		location: process.execPath,
		ffmpegVersion: packaged.ffmpeg?.version,
		nodeVersion: process.version,
		arch: process.arch,
		platform: process.platform,
		osRelease: os.release(),
		osVersion: typeof os.version === 'function' ? os.version() : os.release(),
		pid: process.pid,
		lastValidation: Date.now(),
		logsFolder: TEMP_DIR,
		logFile: LOG_FILE,
		logFileSize,
		capabilities: ['download-v2', 'direct-download', 'cancel-download-v2', 'fileSystem', 'kill-processing', 'runTool', 'get-disk-space'],
		diagnostics: {
			binaries,
			tempDirectory: tempDirError ? systemError(tempDirError) : undefined,
			startupLog: startupLogError,
			environment: {
				snap: isSnap,
				flatpak: Boolean(process.env.FLATPAK_ID),
				...(process.platform === 'linux' ? {
					x11: Boolean(process.env.DISPLAY),
					wayland: Boolean(process.env.WAYLAND_DISPLAY),
					sessionBus: Boolean(process.env.DBUS_SESSION_BUS_ADDRESS)
				} : {}),
				customTrust: Boolean(process.env.SSL_CERT_FILE || process.env.SSL_CERT_DIR || process.env.NODE_EXTRA_CA_CERTS)
			}
		}
	};
}

/**
 * High-priority startup event - records entry arguments
 */
export function logStartup() {
	return logDebug(`[BOOT] PID: ${process.pid} | platform: ${process.platform} | argv: ${JSON.stringify(process.argv)}`);
}

/**
 * Get enhanced environment with common system paths
 */
export function getFullEnv() {
	const extraPaths = IS_WINDOWS 
		? [] 
		: ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];
    
	const pathDelimiter = IS_WINDOWS ? ';' : ':';
	const pathValue = extraPaths.join(pathDelimiter);
    
	return {
		...process.env,
		PATH: `${pathValue}${pathDelimiter}${process.env.PATH || ''}`
	};
}

/**
 * Normalize path for Windows FS operations (long path support)
 */
export function normalizeForFsWindows(filePath) {
	if (!IS_WINDOWS) return filePath;
	const abs = path.resolve(filePath);
	if (abs.startsWith('\\\\?\\')) return abs;
	if (abs.length <= 240) return abs;

	if (abs.startsWith('\\\\')) {
		return '\\\\?\\UNC\\' + abs.slice(2);
	} else {
		return '\\\\?\\' + abs;
	}
}

/**
 * Get free disk space for a specific path using native helper
 */
export async function getFreeDiskSpace(targetPath, operation) {
	const diagnostic = { component: 'diskspace', operation, executable: BINARIES.diskspace, stage: 'binary' };
	let freeDiskSpace = null;
	try {
		const diskspacePath = checkBinaries('diskspace');
		diagnostic.stage = 'resolve-directory';
		let directory = path.resolve(targetPath);
		for (;;) {
			try {
				if ((await fs.promises.stat(normalizeForFsWindows(directory))).isDirectory()) break;
			} catch (error) {
				if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
				if (path.dirname(directory) === directory) throw error;
			}
			const parent = path.dirname(directory);
			if (parent === directory) throw new CoAppError('No existing directory', 'ENOTDIR');
			directory = parent;
		}
		diagnostic.stage = 'process';
		freeDiskSpace = await new Promise(resolve => {
			execFile(diskspacePath, [normalizeForFsWindows(directory)], { timeout: 5000 }, (err, stdout, stderr) => {
				const match = !err && stdout?.match(/FREE_BYTES=(\d+)/);
				if (!match) {
					const timedOut = err?.killed && err.code == null;
					logDebug('[Disk space] Helper failed:', { directory, error: err?.message, stderr });
					Object.assign(diagnostic, err ? {
						...systemError(err),
						code: timedOut ? 'ETIMEDOUT' : typeof err.code === 'string' ? err.code : undefined,
						stage: err.syscall ? 'spawn' : 'process',
						exitCode: typeof err.code === 'number' ? err.code : undefined,
						signal: err.signal,
						outcome: timedOut ? 'timeout' : 'failure',
						stderr: stderr?.slice(-2048)
					} : { stage: 'read-result', code: 'INVALID_RESPONSE' });
				}
				resolve(match ? Number(match[1]) : null);
			});
		});
	} catch (error) {
		logDebug('[Disk space] Query failed:', error.message);
		Object.assign(diagnostic, systemError(error));
	}
	diagnostic.outcome ||= freeDiskSpace === null ? 'failure' : 'success';
	diagnostic.timestamp = Date.now();
	return { freeDiskSpace, diagnostic };
}

/**
 * CoApp Error Class
 */
export class CoAppError extends Error {
	constructor(message, key, substitutions = []) {
		super(message);
		this.key = key;
		this.substitutions = substitutions;
	}
}

/**
 * Sanitize filename for cross-platform compatibility
 */
export function sanitizeFilename(filename, fallback, container) {
	const raw = filename?.trim() || fallback || 'output';
	let base = path.basename(raw);
    
	// If container is provided, ensure base doesn't already end with it
	const ext = container ? `.${container.trim().replace(INVALID_FILENAME_CHARS, '')}` : '';
	if (ext) {
		const dotExt = ext.toLowerCase();
		// Strip the extension if it's already there (case-insensitive)
		while (base.toLowerCase().endsWith(dotExt)) {
			base = base.slice(0, -dotExt.length);
		}
	}

	// Remove invalid chars and trim dots/spaces
	base = base.replace(INVALID_FILENAME_CHARS, '').replace(/^[.\s]+|[.\s]+$/g, '');
	if (!base) base = fallback || 'output';
	if (WINDOWS_RESERVED_NAMES.has(base.toUpperCase())) base += '_';
    
	return `${base}${ext}`;
}

export function resolveExistingDirectory(directory) {
	if (!directory) return null;
	try {
		const absolute = path.resolve(directory);
		return fs.statSync(normalizeForFsWindows(absolute)).isDirectory() ? absolute : null;
	} catch {
		return null;
	}
}

/**
 * Ensure filename is unique in directory
 */
export function ensureUniqueFilename(dir, candidate, isPathInUseCallback) {
	const lastDot = candidate.lastIndexOf('.');
	let base, ext;
    
	if (lastDot > 0 && !candidate.slice(lastDot).includes(' ')) {
		base = candidate.slice(0, lastDot);
		ext = candidate.slice(lastDot);
	} else {
		base = candidate;
		ext = '';
	}

	let attempt = 0;
	let candidateName = candidate;
	let fullPath = path.join(dir, candidateName);

	while (fs.existsSync(fullPath) || (isPathInUseCallback && isPathInUseCallback(fullPath))) {
		attempt += 1;
		candidateName = `${base} (${attempt})${ext}`;
		fullPath = path.join(dir, candidateName);
	}
	return candidateName;
}
