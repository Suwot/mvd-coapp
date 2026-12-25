import fs, { promises as fsp } from 'fs';
import path from 'path';
import os from 'os';
import { spawn } from 'child_process';
import { logDebug, normalizeForFsWindows, CoAppError, checkBinaries, sanitizeFilename, ensureUniqueFilename, resolveExistingDirectory, systemError } from '../utils/utils';
import { BINARIES } from '../utils/config';
import { getLinuxDialog } from '../core/linux-dialog';
import { register } from '../core/processes';
import { isDownloadPathInUse } from './downloader';

const getPath = (p) => normalizeForFsWindows(p.path || p.filePath);

const FS_HANDLERS = {
	'exists': async (params) => ({ success: true, exists: fs.existsSync(getPath(params)) }),
    
	'mkdir': async (params) => {
		await fsp.mkdir(getPath(params), { recursive: true });
		return { success: true };
	},

	'readFile': async (params) => {
		const target = getPath(params);
		if (!fs.existsSync(target)) throw new CoAppError('File not found', 'ENOENT');
		const data = await fsp.readFile(target, params.options?.encoding || 'utf8');
		return { success: true, data };
	},

	'writeFile': async (params) => {
		await fsp.writeFile(getPath(params), params.content, params.options?.encoding || 'utf8');
		return { success: true };
	},

	'unlink': async (params) => {
		const target = getPath(params);
		if (fs.existsSync(target)) await fsp.unlink(target);
		return { success: true };
	},

	'openFile': openFile,
	'showInFolder': showInFolder,
	'chooseDirectory': params => chooseDestination(params, 'chooseDirectory'),
	'chooseSaveLocation': params => chooseDestination(params, 'chooseSaveLocation'),
	'deleteFile': deleteFile
};

export async function handleFileSystem(request, responder) {
	const { operation, params = {} } = request;
	const handler = typeof operation === 'string' && Object.prototype.hasOwnProperty.call(FS_HANDLERS, operation) && FS_HANDLERS[operation];
	if (!handler) throw new CoAppError(`Unknown filesystem operation: ${operation}`, 'ENOSYS');
		
	return handler(params, responder);
}

async function openFile(params) {
	const { filePath } = params;
	if (!filePath) throw new CoAppError('File path required', 'EINVAL');
	logDebug(`[FS] Request to open file: ${filePath}`);

	if (!fs.existsSync(normalizeForFsWindows(filePath))) {
		logDebug(`[FS] openFile failed: File not found at ${filePath}`);
		throw new CoAppError('File not found', 'fileNotFound');
	}

	const command = getOpenFileCommand(filePath);
	const diagnostic = await executeFileAction(command, 'openFile');
	return { success: true, operation: 'openFile', filePath, diagnostic };
}

async function showInFolder(params) {
	const { filePath, openFolderOnly = false } = params;
	if (!filePath) throw new CoAppError('File path required', 'EINVAL');
	logDebug(`[FS] Request to reveal: ${filePath} (openFolderOnly=${openFolderOnly})`);

	let command;
	if (openFolderOnly) {
		const folderPath = path.dirname(filePath);
		if (!fs.existsSync(normalizeForFsWindows(folderPath))) {
			logDebug(`[FS] showInFolder fallback failed: Folder not found at ${folderPath}`);
			throw new CoAppError('Folder not found', 'folderNotFound');
		}
		command = getOpenFolderCommand(folderPath);
	} else {
		if (!fs.existsSync(normalizeForFsWindows(filePath))) {
			logDebug(`[FS] showInFolder failed: File not found at ${filePath}`);
			throw new CoAppError('File not found', 'fileNotFound');
		}
		command = getShowInFolderCommand(filePath);
	}

	const diagnostic = await executeFileAction(command, 'showInFolder');
	return { success: true, operation: 'showInFolder', filePath, diagnostic };
}

async function chooseDestination(params, operation) {
	const isDirectory = operation === 'chooseDirectory';
	const { title = isDirectory ? 'Choose Directory' : 'Save As', defaultPath, defaultName = 'untitled', allowFallback } = params;
	logDebug(`[FS] Request to ${operation}: ${title}`);

	let stage = 'picker';
	const diagnostic = { component: 'fileui', operation, executable: BINARIES.fileui };
	let preferredFallback;
	try {
		const command = isDirectory
			? await getChooseDirectoryCommand(title, defaultPath)
			: await getChooseSaveLocationCommand(defaultName, title, defaultPath);
		diagnostic.executable = command.cmd || command.backend || diagnostic.executable;
		diagnostic.portalFailure = command.portalFailure;
		preferredFallback = command.fallbackDirectory;
		if (preferredFallback) throw new CoAppError('No Linux file chooser is available', 'ENOSYS');
		const selectedPath = command.selectedPath
            ?? (await executeSimple(command.cmd, command.args, true)).replace(/^\uFEFF|\r?\n$/g, '');
		if (!selectedPath) {
			throw new CoAppError('No path selected', isDirectory ? 'noDirectorySelected' : 'noSaveLocationSelected');
		}

		logDebug(`[FS] User selected path: ${selectedPath}`);
		const directory = isDirectory ? selectedPath : path.dirname(selectedPath);
		stage = 'directory-write';
		await testWritePermissions(directory);
		return {
			success: true,
			operation,
			isAutoFallback: false,
			diagnostic: { ...diagnostic, stage, outcome: 'success', timestamp: Date.now() },
			...(isDirectory ? { selectedPath } : {
				path: selectedPath,
				directory,
				filename: path.basename(selectedPath),
				willOverwrite: fs.existsSync(normalizeForFsWindows(selectedPath))
			})
		};
	} catch (err) {
		const key = err.key || err.code || 'internalError';
		Object.assign(diagnostic, {
			...systemError(err),
			code: err.nativeCode || key,
			executable: err.backend || diagnostic.executable,
			stage: err.stage || (key === 'binaryNotFound' ? 'binary' : stage),
			outcome: err.nativeCode === 'HOST_SHUTDOWN' ? 'failure' : key === 'USER_CANCELLED' ? 'cancelled' : key === 'ETIMEDOUT' ? 'timeout' : 'failure',
			exitCode: err.exitCode, signal: err.signal, stderr: err.stderr, portalResponse: err.portalResponse,
			timestamp: Date.now()
		});
		if (key === 'USER_CANCELLED') {
			return { success: true, operation, cancelled: true, key, diagnostic };
		}

		const pickerFailure = { stage, code: err.nativeCode || key, exitCode: err.exitCode, signal: err.signal };
		logDebug(`[FS] ${operation} failed:`, pickerFailure, err.message);
		const directory = allowFallback === false ? null : await findWritableFallbackFolder(preferredFallback);
		if (!directory) {
			return { success: false, operation, key, error: err.message, substitutions: err.substitutions, pickerFailure, diagnostic };
		}

		const filename = isDirectory ? null : ensureUniqueFilename(directory, sanitizeFilename(defaultName, 'video'));
		logDebug(`[FS] Using fallback directory: ${directory}`);
		return {
			success: true,
			operation,
			...(isDirectory ? { selectedPath: directory } : { path: path.join(directory, filename), directory, filename }),
			isAutoFallback: true,
			originalError: err.message,
			pickerFailure, diagnostic,
			key: 'directoryAccessFallback'
		};
	}
}

async function deleteFile(params) {
	const { filePath } = params;
	const normalized = normalizeForFsWindows(filePath);

	if (!fs.existsSync(normalized)) {
		logDebug(`[FS] deleteFile failed: File not found at ${normalized}`);
		throw new CoAppError('File not found', 'fileNotFound');
	}

	await fsp.unlink(normalized);
	return {
		success: true,
		operation: 'deleteFile',
		filePath,
		key: 'fileDeleted'
	};
}

// --- Platform Command Generators ---

function getOpenFileCommand(filePath) {
	if (os.platform() === 'darwin') return { cmd: 'open', args: [filePath] };
	if (os.platform() === 'win32') {
		try {
			const fileuiPath = checkBinaries('fileui');
			return { cmd: fileuiPath, args: ['--mode', 'open-file', '--path', filePath] };
		} catch {
			return { cmd: 'explorer', args: [filePath] };
		}
	}
	return { cmd: 'xdg-open', args: [filePath] };
}

function getOpenFolderCommand(folderPath) {
	if (os.platform() === 'darwin') return { cmd: 'open', args: [folderPath] };
	if (os.platform() === 'win32') {
		try {
			const fileuiPath = checkBinaries('fileui');
			return { cmd: fileuiPath, args: ['--mode', 'open-folder', '--path', folderPath] };
		} catch {
			return { cmd: 'explorer', args: [folderPath] };
		}
	}
	return { cmd: 'xdg-open', args: [folderPath] };
}

function getShowInFolderCommand(filePath) {
	if (os.platform() === 'darwin') return { cmd: 'open', args: ['-R', filePath] };
	if (os.platform() === 'win32') {
		try {
			const fileuiPath = checkBinaries('fileui');
			return { cmd: fileuiPath, args: ['--mode', 'reveal', '--path', filePath] };
		} catch {
			return { cmd: 'explorer', args: ['/select,', filePath] };
		}
	}
	return { cmd: 'xdg-open', args: [path.dirname(filePath)] };
}

async function getChooseDirectoryCommand(title, defaultPath) {
	if (os.platform() === 'darwin' || os.platform() === 'win32') {
		const fileuiPath = checkBinaries('fileui');
		const args = ['--mode', 'pick-folder', '--title', title];
		if (defaultPath) args.push('--initial', defaultPath);
		return { cmd: fileuiPath, args };
	}
	return await getLinuxDialog('directory', title, defaultPath);
}

async function getChooseSaveLocationCommand(defaultName, title, defaultPath) {
	const suggestName = directory => defaultName && ensureUniqueFilename(directory, defaultName, isDownloadPathInUse);
	if (os.platform() === 'darwin' || os.platform() === 'win32') {
		const fileuiPath = checkBinaries('fileui');
		const initial = resolveExistingDirectory(defaultPath)
            || resolveExistingDirectory(path.join(os.homedir(), 'Downloads'))
            || os.homedir();
		const args = ['--mode', 'save-file', '--title', title, '--initial', initial, '--name', suggestName(initial)];
		return { cmd: fileuiPath, args };
	}
	return await getLinuxDialog('save', title, defaultPath, suggestName);
}

// --- Internal Helpers ---

async function executeFileAction(command, operation) {
	const diagnostic = { component: 'fileui', operation, executable: command.cmd };
	try {
		await executeSimple(command.cmd, command.args);
		return { ...diagnostic, stage: 'process', outcome: 'success', timestamp: Date.now() };
	} catch (error) {
		error.diagnostic = { ...diagnostic, ...systemError(error),
			stage: error.stage || 'spawn', exitCode: error.exitCode, signal: error.signal, stderr: error.stderr,
			outcome: 'failure', timestamp: Date.now() };
		throw error;
	}
}

async function executeSimple(cmd, args, capture = false) {
	return new Promise((resolve, reject) => {
		logDebug(`[FS] Executing: ${cmd} ${args.join(' ')}`);
		const child = spawn(cmd, args, { stdio: ['pipe', capture ? 'pipe' : 'ignore', 'pipe'] });
		register(child);

		let out = '';
		let err = '';
		if (capture) {
			child.stdout?.setEncoding('utf8').on('data', d => out += d);
		}
		child.stderr.setEncoding('utf8').on('data', d => err += d);

		child.on('close', (code, signal) => {
			if (code === 0) resolve(out);
			else {
				const cancelled = code === 1 && capture && !out && !err.trim();
				const error = new CoAppError(cancelled ? 'Cancelled' : err || (signal ? `Signal ${signal}` : `Exit ${code}`),
					cancelled ? 'USER_CANCELLED' : 'EIO');
				reject(Object.assign(error, { stage: 'process', exitCode: code, signal, stderr: err.slice(-2048) }));
			}
		});
		child.on('error', (e) => {
			reject(Object.assign(new CoAppError(e.message, e.code === 'ENOENT' ? 'ENOENT' : 'EIO'), { ...systemError(e), nativeCode: e.code, stage: 'spawn' }));
		});
	});
}

async function testWritePermissions(dir) {
	const testFile = path.join(dir, `maxvd_test_${Math.random().toString(36).slice(7)}.tmp`);
	const norm = normalizeForFsWindows(testFile);
	try {
		await fsp.writeFile(norm, 'test', { flag: 'wx' });
		await fsp.unlink(norm);
	} catch (e) {
		logDebug(`[FS] testWritePermissions failed for ${dir}: ${e.message}`);
		throw Object.assign(new CoAppError(`Write failed: ${e.code}`, e.code || 'EACCES'), systemError(e));
	}
}

async function findWritableFallbackFolder(preferred) {
	const candidates = [
		...(preferred ? [preferred] : []),
		path.join(os.homedir(), 'Downloads', 'MAX Video Downloader'),
		path.join(os.tmpdir(), 'MAX Video Downloader')
	];
	for (const c of candidates) {
		try {
			await fsp.mkdir(c, { recursive: true });
			await testWritePermissions(c);
			return c;
		} catch { /* ignore */ }
	}
	return null;
}
