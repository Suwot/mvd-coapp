/* global module */

const { spawn } = require('node:child_process');
const { EventEmitter, once } = require('node:events');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const origin = 'chrome-extension://kjinbaahkmjgkkedfdgpkkelehofieke/';

function nativeHost(binary, args = [], env = process.env, identity) {
	const child = spawn(binary, [...args, origin], { ...identity, env, stdio: ['pipe', 'pipe', 'inherit'] });
	const events = new EventEmitter();
	const pending = new Map();
	const exited = once(child, 'exit');
	const ready = Promise.race([
		once(events, 'validateConnection').then(([message]) => message),
		exited.then(() => { throw new Error('Native host exited before its handshake'); })
	]);
	// Some callers only assert request-level behavior.
	ready.catch(() => {});
	exited.catch(() => {});
	let sequence = 0;
	let buffer = Buffer.alloc(0);
	child.stdout.on('data', bytes => {
		buffer = Buffer.concat([buffer, bytes]);
		while (buffer.length >= 4) {
			const size = buffer.readUInt32LE();
			assert.ok(size <= 1024 * 1024, 'frame fits the browser limit');
			if (buffer.length < size + 4) return;
			const message = JSON.parse(buffer.subarray(4, size + 4));
			buffer = buffer.subarray(size + 4);
			pending.get(message.id)?.resolve(message);
			pending.delete(message.id);
			if (message.command) events.emit(message.command, message);
		}
	});

	function ended(error) {
		for (const waiter of pending.values()) waiter.reject(error);
		pending.clear();
	}
	child.on('error', ended);
	child.on('exit', () => ended(new Error('Native host exited before replying')));
	child.stdin.on('error', ended);

	function request(message) {
		const id = String(++sequence);
		const body = Buffer.from(JSON.stringify({ ...message, id }));
		const frame = Buffer.alloc(4 + body.length);
		frame.writeUInt32LE(body.length);
		body.copy(frame, 4);
		return new Promise((resolve, reject) => {
			pending.set(id, { resolve, reject });
			child.stdin.write(frame);
		});
	}

	return { child, events, exited, ready, request };
}

async function smoke(binary, ffmpeg, expected, inventory) {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mvdcoapp-smoke-✓-'));
	const env = { ...process.env, TMPDIR: dir, TMP: dir, TEMP: dir, XDG_CACHE_HOME: dir };
	delete env.APP_VERSION;
	delete env.PKG_EXECPATH;
	// The packaged host resolves FFmpeg beside its executable.
	assert.equal(path.dirname(binary), path.dirname(ffmpeg));
	const host = nativeHost(binary, [], env);
	let timer;
	const deadline = new Promise((_, reject) => {
		timer = setTimeout(() => reject(new Error('Packaged native smoke timed out')), 15000);
	});
	try {
		const connection = await Promise.race([host.ready, deadline]);
		assert.equal(connection.success, true);
		for (const [key, value] of Object.entries(expected)) assert.equal(connection[key], value, key);
		for (const [component, metadata] of Object.entries(inventory || {})) {
			const binary = connection.diagnostics.binaries[component];
			assert.equal(binary.present, true);
			assert.equal(binary.isFile, true);
			// Compare serialized data because absent metadata fields are omitted on the wire.
			assert.deepEqual(binary.packaged, JSON.parse(JSON.stringify(metadata)), component);
		}

		const disk = await Promise.race([host.request({ command: 'get-disk-space', path: dir }), deadline]);
		assert.equal(disk.success, true);
		assert.ok(Number.isFinite(disk.freeDiskSpace) && disk.freeDiskSpace >= 0, JSON.stringify(disk));
		const completion = await Promise.race([host.request({
			command: 'download-v2', downloadId: 'smoke', saveDir: dir, filename: 'sample.wav',
			argsBeforeOutput: ['-f', 'lavfi', '-i', 'sine=frequency=440', '-t', '0.1']
		}), deadline]);
		assert.equal(completion.success, true, JSON.stringify(completion));
		const media = await fs.readFile(path.join(dir, 'sample.wav'));
		assert.equal(media.toString('ascii', 0, 4), 'RIFF');
		host.child.stdin.end();
		assert.deepEqual(await Promise.race([host.exited, deadline]), [0, null]);
	} finally {
		clearTimeout(timer);
		if (host.child.exitCode === null && host.child.signalCode === null) host.child.kill();
		try { await host.exited; } finally { await fs.rm(dir, { recursive: true, force: true }); }
	}
}

module.exports = { nativeHost, smoke };
