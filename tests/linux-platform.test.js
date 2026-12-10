const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const test = require('node:test');
const { nativeHost } = require('./fixtures/native-host');

const linux = process.platform === 'linux';
const packaged = path.resolve(process.env.MVD_TEST_COAPP || 'build/linux-' + process.arch + '/mvdcoapp');
const platformTests = linux && process.env.MVD_TEST_LINUX_PLATFORM === '1';
const systemTest = linux && process.env.MVD_TEST_SYSTEM_INSTALL === '1';
const manifestName = 'pro.maxvideodownloader.coapp.json';

function fixture(t, cleanup = true) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mvd-linux-test-'));
    if (cleanup) t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const env = { ...process.env, HOME: dir, TMPDIR: dir, XDG_CACHE_HOME: path.join(dir, 'cache') };
    for (const key of ['DISPLAY', 'WAYLAND_DISPLAY', 'DBUS_SESSION_BUS_ADDRESS', 'SNAP', 'SNAP_REVISION',
        'SNAP_USER_COMMON', 'APP_VERSION', 'PKG_EXECPATH']) delete env[key];
    return { dir, env };
}

function connect(t, binary, env, identity) {
    const host = nativeHost(binary, [], env, identity);
    t.after(async () => {
        if (host.child.exitCode === null && host.child.signalCode === null) host.child.kill();
        await host.exited;
    });
    return host;
}

test('Linux portal preserves a response emitted before the method returns', { skip: !platformTests, timeout: 10000 }, async t => {
    const { dir, env } = fixture(t);
    const daemon = spawn('dbus-daemon', ['--session', '--nofork', '--print-address'], { stdio: ['ignore', 'pipe', 'inherit'] });
    const daemonExit = once(daemon, 'exit');
    daemonExit.catch(() => {});
    t.after(async () => { daemon.kill(); await daemonExit; });
    const [address] = await Promise.race([once(daemon.stdout, 'data'), daemonExit.then(() => {
        throw new Error('dbus-daemon exited before printing its address');
    })]);
    env.DBUS_SESSION_BUS_ADDRESS = address.toString().trim();
    const { sessionBus, Variant, interface: { Interface } } = require('dbus-next');
    const bus = sessionBus({ busAddress: env.DBUS_SESSION_BUS_ADDRESS });
    const desktop = '/org/freedesktop/portal/desktop';
    const handle = desktop + '/request/early';
    const selected = path.join(dir, 'name.srt');
    fs.writeFileSync(selected, 'original');

    class Request extends Interface {
        Response(code, values) { return [code, values]; }
    }
    Request.configureMembers({ signals: { Response: { signature: 'ua{sv}' } } });
    class Chooser extends Interface {
        SaveFile(_parent, title, options) {
            assert.equal(options.current_folder.signature, 'ay');
            assert.deepEqual(options.current_folder.value, Buffer.from(dir + '\0'));
            assert.equal(options.current_name.value, 'name (1).srt');
            const request = new Request('org.freedesktop.portal.Request');
            bus.export(handle, request);
            const status = { cancel: 1, fail: 2 }[title] ?? 0;
            request.Response(status, { uris: new Variant('as', [pathToFileURL(selected).href]) });
            bus.unexport(handle);
            return handle;
        }
    }
    Chooser.configureMembers({ methods: { SaveFile: { inSignature: 'ssa{sv}', outSignature: 'o' } } });
    try {
        await bus.requestName('org.freedesktop.portal.Desktop');
        bus.export(desktop, new Chooser('org.freedesktop.portal.FileChooser'));
        const host = connect(t, packaged, env);
        for (const title of ['select', 'cancel', 'fail']) {
            const result = await host.request({ command: 'fileSystem', operation: 'chooseSaveLocation',
                params: { title, defaultPath: dir, defaultName: 'name.srt', allowFallback: false } });
            if (title === 'fail') {
                assert.equal(result.success, false);
                assert.deepEqual(result.pickerFailure, { stage: 'picker', code: 'EIO' });
                assert.equal(result.cancelled, undefined);
                continue;
            }
            assert.equal(result.success, true);
            if (title === 'cancel') assert.equal(result.cancelled, true);
            else {
                assert.equal(result.isAutoFallback, false);
                assert.equal(result.path, selected);
                assert.equal(result.willOverwrite, true);
                assert.equal(fs.readFileSync(selected, 'utf8'), 'original');
            }
        }
    } finally {
        bus.disconnect();
    }
});

test('Linux headless resolution marks automatic destinations and keeps explicit failures pathless', {
    skip: !platformTests, timeout: 10000
}, async t => {
    const { dir, env } = fixture(t);
    const downloads = path.join(dir, 'Данные');
    fs.mkdirSync(downloads);
    fs.writeFileSync(path.join(downloads, 'name.srt'), 'original');
    env.PATH = dir;
    env.FIXTURE_DOWNLOADS = downloads;
    fs.writeFileSync(path.join(dir, 'xdg-user-dir'), '#!/bin/sh\nprintf "%s\\n" "$FIXTURE_DOWNLOADS"\n', { mode: 0o755 });
    const host = connect(t, packaged, env);
    const result = await host.request({ command: 'fileSystem', operation: 'chooseSaveLocation',
        params: { defaultName: 'name.srt' } });
    assert.equal(result.success, true);
    assert.equal(result.isAutoFallback, true);
    assert.equal(path.dirname(result.path), downloads);
    assert.equal(path.extname(result.path), '.srt');
    assert.notEqual(result.path, path.join(downloads, 'name.srt'));
    assert.equal(fs.readFileSync(path.join(downloads, 'name.srt'), 'utf8'), 'original');
    assert.deepEqual(result.pickerFailure, { stage: 'picker', code: 'ENOSYS' });
    const automaticFolder = await host.request({ command: 'fileSystem', operation: 'chooseDirectory' });
    assert.equal(automaticFolder.isAutoFallback, true);
    assert.equal(automaticFolder.selectedPath, downloads);
    assert.deepEqual(automaticFolder.pickerFailure, { stage: 'picker', code: 'ENOSYS' });
    for (const operation of ['chooseDirectory', 'chooseSaveLocation']) {
        const rejected = await host.request({ command: 'fileSystem', operation, params: { allowFallback: false } });
        assert.equal(rejected.success, false);
        assert.equal(rejected.path, undefined);
        assert.equal(rejected.selectedPath, undefined);
        assert.deepEqual(rejected.pickerFailure, { stage: 'picker', code: 'ENOSYS' });
    }
    assert.ok((await host.request({ command: 'get-disk-space', path: downloads })).freeDiskSpace > 0);
    if (fs.existsSync('/dev/shm')) {
        const stat = fs.statfsSync('/dev/shm');
        const reply = await host.request({ command: 'get-disk-space', path: '/dev/shm/does-not-exist' });
        assert.ok(Math.abs(reply.freeDiskSpace - stat.bavail * stat.bsize) < 1024 * 1024);
    }

    fs.writeFileSync(path.join(dir, 'which'), '#!/bin/sh\n[ "$1" = zenity ]\n', { mode: 0o755 });
    fs.writeFileSync(path.join(dir, 'zenity'), `#!/bin/sh
case "$2" in
  --directory)
    case "$4" in
      cancel) exit 1;;
      fail) exit 2;;
      signal) kill -9 $$;;
      write) printf '%s/name.srt\\n' "$FIXTURE_DOWNLOADS"; exit 0;;
      select) printf '%s\\n' "$FIXTURE_DOWNLOADS"; exit 0;;
    esac
    ;;
esac
while [ "$#" -gt 0 ]; do
    if [ "$1" = --filename ]; then
        printf '%s\\n' "$2"
        exit 0
    fi
    shift
done
exit 2
`, { mode: 0o755 });
    const graphicalHost = connect(t, packaged, { ...env, DISPLAY: ':99' });
    const suggestion = await graphicalHost.request({ command: 'fileSystem', operation: 'chooseSaveLocation',
        params: { defaultName: 'name.srt', defaultPath: path.join(downloads, 'name.srt') } });
    assert.equal(suggestion.path, path.join(downloads, 'name (1).srt'));
    assert.equal(suggestion.willOverwrite, false);
    assert.equal(fs.existsSync(suggestion.path), false);

    for (const [title, expected] of [
        ['select', { success: true, selectedPath: downloads, isAutoFallback: false }],
        ['cancel', { success: true, cancelled: true, key: 'USER_CANCELLED' }],
        ['fail', { success: false, pickerFailure: { stage: 'picker', code: 'EIO', exitCode: 2, signal: null } }],
        ['signal', { success: false, pickerFailure: { stage: 'picker', code: 'EIO', exitCode: null, signal: 'SIGKILL' } }],
        ['write', { success: false, pickerFailure: { stage: 'directory-write', code: 'ENOTDIR' } }]
    ]) {
        const response = await graphicalHost.request({ command: 'fileSystem', operation: 'chooseDirectory',
            params: { title, allowFallback: false } });
        for (const [key, value] of Object.entries(expected)) assert.deepEqual(response[key], value, title);
        if (!response.success) assert.equal(response.selectedPath, undefined);
    }
});

test('Linux installer uninstalls only after explicit action', {
    skip: !platformTests || process.getuid() === 0, timeout: 20000
}, t => {
    const { dir, env } = fixture(t);
    const which = execFileSync('which', ['which'], { encoding: 'utf8' }).trim();
    const dialog = `#!/bin/sh
case "$SCENARIO" in
ok) exit 0;;
dismiss) exit 1;;
timeout) exit 5;;
failure) exit 70;;
select) case "$TOOL" in
  zenity) printf 'Uninstall\\n'; exit 127;;
  kdialog) printf 'uninstall\\n'; exit 0;;
  yad) exit 42;;
esac;;
esac
`;
    for (const tool of ['zenity', 'kdialog', 'yad']) {
        const tools = path.join(dir, tool);
        fs.mkdirSync(tools);
        fs.symlinkSync(which, path.join(tools, 'which'));
        fs.writeFileSync(path.join(tools, tool), dialog, { mode: 0o755 });
        for (const scenario of ['ok', 'dismiss', 'timeout', 'failure', 'select']) {
            const home = path.join(tools, scenario);
            const browser = path.join(home, '.config/google-chrome');
            fs.mkdirSync(browser, { recursive: true });
            execFileSync(packaged, ['--install'], { env: { ...env, HOME: home, PATH: tools, DISPLAY: ':99',
                TOOL: tool, SCENARIO: scenario }, timeout: 5000 });
            assert.equal(fs.existsSync(path.join(browser, 'NativeMessagingHosts', manifestName)), scenario !== 'select', tool + ' ' + scenario);
        }
    }
});

test('Linux system install leaves previews and private logs usable by an ordinary user', {
    skip: !systemTest, timeout: 15000
}, async t => {
    assert.equal(process.getuid(), 0, 'Run this opt-in test as root in a disposable Linux environment');
    const manifest = '/etc/opt/chrome/native-messaging-hosts/' + manifestName;
    assert.ok(!fs.existsSync(manifest), 'Use a disposable Linux environment without existing registrations');
    const uid = Number(execFileSync('id', ['-u', 'nobody']));
    const gid = Number(execFileSync('id', ['-g', 'nobody']));
    const { dir, env } = fixture(t, false);
    const installed = path.join(dir, 'installed');
    const hostPath = path.join(installed, 'mvdcoapp');
    const temp = path.join(dir, 'shared-tmp');
    let registered = false;
    t.after(() => {
        try {
            if (registered) execFileSync(hostPath, ['--uninstall'], { env: { ...env, TMPDIR: temp }, timeout: 5000 });
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
    fs.chmodSync(dir, 0o755);
    fs.mkdirSync(installed, { mode: 0o755 });
    for (const name of ['mvdcoapp', 'ffmpeg', 'mvd-diskspace']) {
        fs.copyFileSync(path.join(path.dirname(packaged), name), path.join(installed, name));
        fs.chmodSync(path.join(installed, name), 0o755);
    }
    fs.mkdirSync(temp);
    fs.chmodSync(temp, 0o1777);
    fs.mkdirSync(path.join(temp, 'mvdcoapp'), { mode: 0o700 });
    registered = true;
    execFileSync(hostPath, ['--install'], { env: { ...env, TMPDIR: temp }, timeout: 5000 });
    assert.equal(JSON.parse(fs.readFileSync(manifest, 'utf8')).path, fs.realpathSync(hostPath));

    const cache = path.join(dir, 'user-cache');
    fs.mkdirSync(cache);
    fs.chownSync(cache, uid, gid);
    for (const overrides of [{}, { SNAP: '/snap/chromium/current', XDG_CACHE_HOME: cache }]) {
        const host = connect(t, hostPath, { ...env, TMPDIR: temp, ...overrides }, { uid, gid });
        const { logFile, logsFolder } = await host.ready;
        const preview = await host.request({ command: 'runTool', tool: 'ffmpeg',
            args: ['-f', 'lavfi', '-i', 'color=s=32x32', '-frames:v', '1'],
            job: { kind: 'preview', output: { format: 'png', temp: true } } });
        assert.ok(preview.success && preview.data.previewUrl.startsWith('data:image/png;base64,'), JSON.stringify(preview));
        assert.equal(fs.statSync(logFile).uid, uid);
        assert.equal(fs.statSync(logFile).mode & 0o777, 0o600);
        assert.equal(fs.statSync(logsFolder).mode & 0o777, 0o700);
        if (overrides.SNAP) assert.equal(logsFolder, fs.realpathSync(path.join(cache, 'mvdcoapp')));
        host.child.stdin.end();
        assert.deepEqual(await host.exited, [0, null]);
    }
});
