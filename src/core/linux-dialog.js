import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { logDebug, CoAppError, resolveExistingDirectory } from '../utils/utils';
import { fileURLToPath } from 'url';
import { randomBytes } from 'crypto';

const pendingDialogs = new Set();

export function cancelLinuxDialogs() {
    for (const cancel of pendingDialogs) cancel();
}

async function tryPortalDialog(type, options) {
    if (!process.env.DBUS_SESSION_BUS_ADDRESS) return null;

    let bus;
    let timer;
    let handle;
    let cancel;
    let owner;
    try {
        const { sessionBus, Variant, Message, MessageType } = require('dbus-next');
        bus = sessionBus();
        const desktop = 'org.freedesktop.portal.Desktop';
        const requestInterface = 'org.freedesktop.portal.Request';
        const received = new Map();
        let receiveResponse;
        let interrupt;
        const interrupted = new Promise((_, reject) => { interrupt = reject; });
        const wait = promise => Promise.race([promise, interrupted]);
        cancel = () => interrupt(new CoAppError('Dialog cancelled', 'USER_CANCELLED'));
        pendingDialogs.add(cancel);
        timer = setTimeout(() => interrupt(new CoAppError('File chooser timed out', 'ETIMEDOUT')), 290000);
        const response = new Promise(resolve => { receiveResponse = resolve; });
        bus.on('error', interrupt);
        bus.on('message', message => {
            if (message.type !== MessageType.SIGNAL || message.sender !== owner
                || message.interface !== requestInterface || message.member !== 'Response') return;
            if (handle === message.path) receiveResponse(message.body);
            else if (!handle) received.set(message.path, message.body);
        });

        const dbusCall = (member, value) => bus.call(new Message({
            destination: 'org.freedesktop.DBus', path: '/org/freedesktop/DBus',
            interface: 'org.freedesktop.DBus', member, signature: 's', body: [value]
        }));
        const portal = await wait(bus.getProxyObject(desktop, '/org/freedesktop/portal/desktop'));
        const fileChooser = portal.getInterface('org.freedesktop.portal.FileChooser');
        [owner] = (await wait(dbusCall('GetNameOwner', desktop))).body;
        const handleToken = `mvd_${randomBytes(12).toString('hex')}`;
        const chooserOptions = {
            handle_token: new Variant('s', handleToken),
            modal: new Variant('b', true)
        };
        if (type === 'directory') chooserOptions.directory = new Variant('b', true);
        else if (options.defaultName) chooserOptions.current_name = new Variant('s', options.defaultName);
        if (options.defaultPath && fs.existsSync(options.defaultPath)) {
            chooserOptions.current_folder = new Variant('ay', Buffer.from(path.resolve(options.defaultPath) + '\0'));
        }

        // Await the match before calling the chooser. A response can precede the method reply.
        await wait(dbusCall('AddMatch', `type='signal',sender='${owner}',interface='${requestInterface}',member='Response'`));
        const method = type === 'directory' ? 'OpenFile' : 'SaveFile';
        handle = await wait(fileChooser[method]('', options.title, chooserOptions));
        const earlyResponse = received.get(handle);
        received.clear();
        if (earlyResponse) receiveResponse(earlyResponse);
        const [code, results] = await wait(response);
        if (code === 1) throw new CoAppError('Dialog cancelled', 'USER_CANCELLED');
        const uri = results.uris?.value?.[0];
        if (code !== 0 || typeof uri !== 'string' || !uri.startsWith('file://')) {
            throw new CoAppError('File chooser did not return a local path', 'EIO');
        }
        return fileURLToPath(uri);
    } catch (error) {
        logDebug('Portal dialog failed:', error.message);
        if (handle || error.key === 'USER_CANCELLED' || error.key === 'ETIMEDOUT') {
            throw new CoAppError('Dialog cancelled', 'USER_CANCELLED');
        }
        return null;
    } finally {
        clearTimeout(timer);
        pendingDialogs.delete(cancel);
        bus?.disconnect();
    }
}

let cachedTool = null;

function pickDirectTool() {
    if (cachedTool !== null) return cachedTool;
    if (process.env.DISPLAY || process.env.WAYLAND_DISPLAY) {
        for (const cmd of ['zenity', 'kdialog', 'yad']) {
            try {
                if (spawnSync('which', [cmd], { stdio: 'ignore' }).status === 0) {
                    cachedTool = cmd;
                    return cmd;
                }
            } catch { /* ignore */ }
        }
    }
    cachedTool = null;
    return null;
}

function resolveDownloads() {
    try {
        const { status, stdout } = spawnSync('xdg-user-dir', ['DOWNLOAD'], { encoding: 'utf8' });
        if (status === 0 && stdout.trim() && fs.existsSync(stdout.trim())) return stdout.trim();
    } catch { /* ignore */ }
    const homeDownloads = path.join(os.homedir(), 'Downloads');
    if (fs.existsSync(homeDownloads)) return homeDownloads;
    if (process.env.SNAP_USER_COMMON) {
        const snapDownloads = path.join(process.env.SNAP_USER_COMMON, 'Downloads');
        try {
            if (!fs.existsSync(snapDownloads)) fs.mkdirSync(snapDownloads, { recursive: true });
            return snapDownloads;
        } catch { /* ignore */ }
    }
    return homeDownloads;
}

function runDirectTool(tool, type, options) {
    const args = [];
    switch (tool) {
        case 'zenity':
            args.push('--file-selection');
            if (type === 'directory') args.push('--directory');
            else args.push('--save', '--confirm-overwrite');
            args.push('--title', options.title || (type === 'directory' ? 'Choose Directory' : 'Save As'));
            break;
        case 'kdialog':
            if (type === 'directory') args.push('--getexistingdirectory');
            else args.push('--getsavefilename', '--title', options.title || 'Save As');
            break;
        case 'yad':
            args.push('--file');
            if (type === 'directory') args.push('--directory');
            else args.push('--save', '--confirm-overwrite');
            args.push('--title', options.title || (type === 'directory' ? 'Choose Directory' : 'Save As'));
            break;
    }

    if (type === 'directory') {
        const seedPath = (options.defaultPath && fs.existsSync(options.defaultPath)) ? options.defaultPath : resolveDownloads();
        if (tool === 'kdialog') args.push(seedPath);
        else args.push('--filename', seedPath.endsWith('/') ? seedPath : seedPath + '/');
    } else {
        const filePath = options.defaultName ? path.join(options.defaultPath, options.defaultName) : options.defaultPath;
        if (tool === 'kdialog') args.push(filePath);
        else args.push('--filename', filePath);
    }
    return { cmd: tool, args };
}

export async function getLinuxDialog(type, title, defaultPath, suggestName) {
    const options = { title, defaultPath };
    let downloads;
    if (type === 'save') {
        options.defaultPath = resolveExistingDirectory(defaultPath)
            || resolveExistingDirectory(downloads = resolveDownloads())
            || os.homedir();
        options.defaultName = suggestName(options.defaultPath);
    }
    const selectedPath = await tryPortalDialog(type, options);
    if (selectedPath) return { selectedPath };

    const tool = pickDirectTool();
    if (tool) return runDirectTool(tool, type, options);

    downloads ??= resolveDownloads();
    return type === 'directory' ? { selectedPath: downloads } : { fallbackDirectory: downloads };
}

export function getLinuxInstallerDialog(text, title, canUninstall) {
    const cmd = pickDirectTool();
    if (!cmd) return null;
    const args = cmd === 'kdialog'
        ? ['--msgbox', text, '--title', title]
        : ['--info', '--text=' + text, '--title=' + title, '--width=350'];
    if (!canUninstall) return { cmd, args };

    switch (cmd) {
        case 'zenity':
            return { cmd, args: [...args, '--ok-label=OK', '--extra-button=Uninstall'],
                choseUninstall: (code, output) => [0, 1, 127].includes(code) && output.trim() === 'Uninstall' };
        case 'kdialog':
            // The Yes/No exit status is ambiguous on older versions. A menu returns the selected tag.
            return { cmd, args: ['--title', title, '--default', 'ok', '--menu', text, 'ok', 'OK', 'uninstall', 'Uninstall'],
                choseUninstall: (code, output) => code === 0 && output.trim() === 'uninstall' };
        case 'yad':
            return { cmd, args: [...args, '--button=Uninstall:42', '--button=OK:0', '--response=0'],
                choseUninstall: code => code === 42 };
    }
}
