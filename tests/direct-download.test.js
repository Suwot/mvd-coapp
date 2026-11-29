const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { EventEmitter, once } = require('node:events');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { build } = require('esbuild');

test('native direct download owns its destination and the complete HTTP transfer', { timeout: 10000 }, async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mvd-coapp-test-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));

    const entry = path.join(dir, 'native-host.cjs');
    await build({
        entryPoints: [path.join(__dirname, '../src/index.js')],
        bundle: true, platform: 'node', target: 'node12', outfile: entry,
        external: ['dbus-next']
    });

    const hosted = new EventEmitter();
    const server = http.createServer((request, response) => {
        if (request.url === '/forbidden') {
            response.writeHead(403, { 'x-fixture': 'blocked', 'set-cookie': 'fixture-response=secret' }).end();
        } else if (request.url === '/broken') {
            response.writeHead(200, { 'content-length': 100 }).write('truncated');
            setTimeout(() => response.destroy(), 25);
        } else if (request.url === '/pause') {
            response.writeHead(200, { 'content-length': 8 }).write('part');
            hosted.emit('response', response);
        } else if (request.url === '/redirect') {
            assert.equal(request.headers.authorization, 'fixture-request-secret');
            response.writeHead(302, { location: redirectUrl }).end();
        } else if (request.url === '/same-origin') {
            assert.equal(request.headers.authorization, 'fixture-request-secret');
            response.writeHead(302, { location: '/authenticated' }).end();
        } else if (request.url === '/authenticated') {
            assert.equal(request.headers.authorization, 'fixture-request-secret');
            response.end('same');
        } else {
            response.end('complete');
        }
    });
    const redirectTarget = http.createServer((request, response) => {
        assert.equal(request.headers.authorization, undefined);
        assert.equal(request.headers.cookie, undefined);
        response.end('redirected');
    });
    for (const serverInstance of [server, redirectTarget]) {
        serverInstance.listen(0, '127.0.0.1');
        await once(serverInstance, 'listening');
        t.after(() => {
            serverInstance.close();
            serverInstance.closeAllConnections();
        });
    }
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const redirectUrl = `http://127.0.0.1:${redirectTarget.address().port}`;
    const host = spawn(process.execPath, [entry, 'chrome-extension://kjinbaahkmjgkkedfdgpkkelehofieke/'], {
        env: { ...process.env, TMPDIR: dir, TMP: dir, TEMP: dir }, stdio: ['pipe', 'pipe', 'inherit']
    });
    const exited = once(host, 'exit');
    t.after(async () => {
        if (host.exitCode === null && host.signalCode === null) host.kill();
        await exited;
    });

    let buffer = Buffer.alloc(0);
    const pending = new Map();
    host.stdout.on('data', chunk => {
        buffer = Buffer.concat([buffer, chunk]);
        while (buffer.length >= 4) {
            const size = buffer.readUInt32LE();
            if (buffer.length < 4 + size) return;
            const result = JSON.parse(buffer.subarray(4, 4 + size).toString());
            buffer = buffer.subarray(4 + size);
            pending.get(result.id)?.(result);
            pending.delete(result.id);
        }
    });

    let sequence = 0;
    function send(request) {
        const id = String(++sequence);
        const body = Buffer.from(JSON.stringify({ ...request, id }));
        const frame = Buffer.alloc(4 + body.length);
        frame.writeUInt32LE(body.length);
        body.copy(frame, 4);
        return new Promise(resolve => {
            pending.set(id, resolve);
            host.stdin.write(frame);
        });
    }

    const filename = 'fixture.mp4';
    const target = path.join(dir, filename);
    const download = (source, options = {}) => send({
        command: 'direct-download', downloadId: 'fixture', saveDir: dir, filename,
        allowOverwrite: true, url: baseUrl + source, ...options
    });
    await fs.writeFile(target, 'previous');
    const blocked = await download('/forbidden');
    assert.equal(blocked.httpStatus, 403);
    assert.equal(blocked.responseHeaders['x-fixture'], 'blocked');
    assert.equal(await fs.readFile(target, 'utf8'), 'previous');
    assert.equal((await download('/broken')).success, false);
    assert.equal(await fs.readFile(target, 'utf8'), 'previous');
    assert.equal((await download('/broken', { filename: 'new.mp4', allowOverwrite: false })).success, false);
    await assert.rejects(fs.access(path.join(dir, 'new.mp4')), { code: 'ENOENT' });

    const paused = once(hosted, 'response');
    const canceled = download('/pause');
    await paused;
    const duplicate = await download('/ok');
    assert.equal(duplicate.key, 'EEXIST');
    await send({ command: 'cancel-download-v2', downloadId: 'fixture' });
    assert.equal((await canceled).canceled, true);
    assert.equal(await fs.readFile(target, 'utf8'), 'previous');
    assert.ok(!(await fs.readdir(dir)).some(name => name.startsWith('.mvd-')));

    const headers = { Authorization: 'fixture-request-secret', Cookie: 'fixture-request=secret' };
    assert.equal((await download('/same-origin', { headers })).success, true);
    assert.equal(await fs.readFile(target, 'utf8'), 'same');
    assert.equal((await download('/redirect', { headers })).success, true);
    assert.equal(await fs.readFile(target, 'utf8'), 'redirected');
    const log = await fs.readFile(path.join(dir, 'mvdcoapp', 'mvdcoapp.log'), 'utf8');
    assert.ok(!log.includes('fixture-request-secret'));
    assert.ok(!log.includes('fixture-response=secret'));

    // An invalid command must not release the still-running valid command on EOF.
    const draining = once(hosted, 'response');
    void download('/pause', { filename: 'drained.mp4', allowOverwrite: false });
    const [response] = await draining;
    assert.equal((await send({ command: 'direct-download' })).key, 'EINVAL');
    host.stdin.end();
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal(host.exitCode, null);
    response.end('rest');
    assert.deepEqual(await exited, [0, null]);
    assert.equal(await fs.readFile(path.join(dir, 'drained.mp4'), 'utf8'), 'partrest');
});
