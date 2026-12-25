const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { EventEmitter, once } = require('node:events');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { build } = require('esbuild');
const { setTimeout: delay } = require('node:timers/promises');
const { nativeHost } = require('./fixtures/native-host');

test('native host preserves destinations and owns tool lifetimes', { timeout: 30000 }, async t => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mvd-coapp-test-'));
	t.after(() => fs.rm(dir, { recursive: true, force: true }));
	const tempDir = path.join(dir, 'temp');
	await fs.mkdir(tempDir);

	const packaged = process.env.MVD_TEST_COAPP;
	const hostBinary = packaged ? path.join(dir, path.basename(packaged)) : process.execPath;
	const entry = path.join(dir, 'src', 'native-host.cjs');
	if (packaged) {
		await fs.copyFile(packaged, hostBinary);
		await fs.chmod(hostBinary, 0o755);
	} else {
		await build({
			entryPoints: [path.join(__dirname, '../src/index.js')],
			bundle: true, platform: 'node', target: 'node12', outfile: entry,
			external: ['dbus-next']
		});
	}

	const hosted = new EventEmitter();
	const server = http.createServer((request, response) => {
		if (request.url === '/ffmpeg-input') {
			hosted.emit('ffmpeg-input', response);
			return;
		}
		assert.equal(request.headers.range, undefined);
		assert.equal(request.headers['if-range'], undefined);
		if (request.url === '/range-partial') {
			response.writeHead(206, { 'content-range': 'bytes 0-3/8' }).end('part');
		} else if (request.url === '/range-full') {
			response.writeHead(206, { 'content-range': 'bytes 0-7/8' }).end('partrest');
		} else if (request.url === '/range-short-body') {
			response.writeHead(206, { 'content-range': 'bytes 0-7/8' }).end('short');
		} else if (request.url === '/forbidden') {
			response.writeHead(403, { 'x-fixture': 'blocked', 'set-cookie': 'fixture-response=secret' }).end();
		} else if (request.url === '/broken') {
			response.writeHead(200, { 'content-length': 100 }).write('truncated');
			hosted.emit('broken-response', response);
		} else if (request.url === '/pause') {
			response.writeHead(200, { 'content-length': 8 }).flushHeaders();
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
	const env = { ...process.env, TMPDIR: tempDir, TMP: tempDir, TEMP: tempDir, XDG_CACHE_HOME: tempDir };
	delete env.APP_VERSION;
	delete env.PKG_EXECPATH;
	const { child: host, events, ready, exited, request: send } = nativeHost(hostBinary, packaged ? [] : [entry], env);
	events.on('download-progress', message => hosted.emit('download-progress', message));
	t.after(async () => {
		if (host.exitCode === null && host.signalCode === null) host.kill();
		await exited;
	});
	const connection = await ready;
	assert.equal(connection.success, true);
	assert.equal(connection.platform, process.platform);
	assert.equal(connection.arch, process.arch);
	assert.equal(connection.version, require('../package.json').version);
	assert.ok(connection.capabilities.includes('download-v2'));
	assert.equal(connection.diagnostics.binaries.diskspace.present, false);
	assert.equal(connection.diagnostics.binaries.diskspace.error.code, 'ENOENT');
	const disk = () => send({ command: 'get-disk-space', path: dir });
	assert.equal((await disk()).diagnostic.stage, 'binary');
	if (process.platform !== 'win32') {
		const helper = path.join(dir, 'mvd-diskspace');
		await fs.writeFile(helper, '#!/bin/sh\nprintf "errno=13\\n" >&2\nexit 4\n', { mode: 0o644 });
		const inaccessible = await disk();
		assert.equal(inaccessible.freeDiskSpace, null);
		assert.equal(inaccessible.diagnostic.stage, 'spawn');
		assert.equal(inaccessible.diagnostic.code, 'EACCES');
		await fs.chmod(helper, 0o755);
		const failed = await disk();
		assert.equal(failed.freeDiskSpace, null);
		assert.equal(failed.diagnostic.exitCode, 4);
		assert.equal(failed.diagnostic.stderr, 'errno=13\n');
		await fs.writeFile(helper, '#!/bin/sh\nprintf "FREE_BYTES=42\\n"\n');
		const succeeded = await disk();
		assert.equal(succeeded.freeDiskSpace, 42);
		assert.equal(succeeded.diagnostic.outcome, 'success');
		await fs.unlink(helper);
	}
	if (process.platform === 'darwin') {
		const helper = path.join(dir, 'mvd-fileui');
		const pick = () => send({ command: 'fileSystem', operation: 'chooseDirectory', params: { allowFallback: false } });
		await fs.writeFile(helper, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
		assert.equal((await pick()).diagnostic.outcome, 'cancelled');
		await fs.writeFile(helper, '#!/bin/sh\nprintf "dyld: Library not loaded: /usr/lib/example\\n" >&2\nexit 1\n');
		const failed = await pick();
		assert.equal(failed.cancelled, undefined);
		assert.equal(failed.diagnostic.exitCode, 1);
		assert.equal(failed.diagnostic.stderr, 'dyld: Library not loaded: /usr/lib/example\n');
		await fs.unlink(helper);
	}


	const invalidCache = path.join(dir, 'not-a-directory');
	await fs.writeFile(invalidCache, '');
	const failedStartup = nativeHost(hostBinary, packaged ? [] : [entry], { ...env, SNAP: 'fixture', XDG_CACHE_HOME: invalidCache });
	try {
		const handshake = await failedStartup.ready;
		assert.equal(handshake.success, true);
		assert.match(handshake.diagnostics.tempDirectory.code, /^(?:ENOTDIR|ENOENT)$/);
		assert.match(handshake.diagnostics.startupLog.code, /^(?:ENOTDIR|ENOENT)$/);
	} finally {
		failedStartup.child.stdin.end();
		await failedStartup.exited;
	}

	const filename = 'fixture.mp4';
	const target = path.join(dir, filename);
	const download = (source, options = {}) => send({
		command: 'direct-download', downloadId: 'fixture', saveDir: dir, filename,
		allowOverwrite: true, url: baseUrl + source, ...options
	});
	await fs.writeFile(target, 'previous');
	await fs.chmod(target, 0o600);
	const blocked = await download('/forbidden');
	assert.equal(blocked.httpStatus, 403);
	assert.equal(blocked.diagnostic.stage, 'http-response');
	assert.equal(blocked.diagnostic.httpStatus, 403);
	assert.equal(blocked.responseHeaders['x-fixture'], 'blocked');
	assert.equal(await fs.readFile(target, 'utf8'), 'previous');
	for (const [name, allowOverwrite] of [[filename, true], ['new.mp4', false]]) {
		const started = once(hosted, 'broken-response');
		const interrupted = download('/broken', { filename: name, allowOverwrite });
		const [response] = await started;
		try {
			// Disconnect after the bytes reached disk so this exercises post-open failure.
			const output = path.join(dir, name);
			const deadline = Date.now() + 3000;
			let bytes;
			do {
				bytes = await fs.readFile(output, 'utf8').catch(error => {
					if (error.code !== 'ENOENT') throw error;
					return '';
				});
				if (bytes !== 'truncated') await delay(10);
			} while (bytes !== 'truncated' && Date.now() < deadline);
			assert.equal(bytes, 'truncated');
		} finally {
			response.destroy();
		}
		assert.equal((await interrupted).success, false);
		if (allowOverwrite) assert.equal(await fs.readFile(target, 'utf8'), 'truncated');
	}
	await assert.rejects(fs.access(path.join(dir, 'new.mp4')), { code: 'ENOENT' });
	await fs.writeFile(target, 'previous');
	assert.equal((await download('/range-partial')).httpStatus, 206);
	assert.equal(await fs.readFile(target, 'utf8'), 'previous');
	assert.equal((await download('/range-short-body')).httpStatus, 206);
	assert.equal(await fs.readFile(target, 'utf8'), 'short');
	const rangeHeaders = { RaNgE: 'bytes=0-3', 'If-Range': 'fixture' };
	assert.equal((await download('/range-full', { headers: rangeHeaders })).success, true);
	assert.equal(await fs.readFile(target, 'utf8'), 'partrest');
	if (process.platform !== 'win32') assert.equal((await fs.stat(target)).mode & 0o777, 0o600);
	await fs.writeFile(target, 'previous');

	const paused = once(hosted, 'response');
	const canceled = download('/pause');
	await paused;
	const duplicate = await download('/ok');
	assert.equal(duplicate.key, 'EEXIST');
	assert.equal(duplicate.command, undefined);
	assert.equal(duplicate.downloadId, undefined);
	await send({ command: 'cancel-download-v2', downloadId: 'fixture' });
	assert.equal((await canceled).canceled, true);
	assert.equal(await fs.readFile(target, 'utf8'), 'previous');
	assert.ok(!(await fs.readdir(dir)).some(name => name.startsWith('.mvd-')));

	const physical = path.join(dir, 'physical');
	const alias = path.join(dir, 'alias');
	await fs.mkdir(physical);
	await fs.symlink(physical, alias, 'junction');
	await fs.writeFile(path.join(physical, filename), 'protected');
	const awaitingAlias = once(hosted, 'response');
	const throughPhysical = download('/pause', { saveDir: physical });
	await awaitingAlias;
	const throughAlias = await download('/ok', { downloadId: 'alias', saveDir: alias });
	assert.notEqual(throughAlias.filename, filename);
	assert.equal(await fs.readFile(path.join(physical, filename), 'utf8'), 'protected');
	assert.equal(await fs.readFile(path.join(physical, throughAlias.filename), 'utf8'), 'complete');
	const upper = filename.toUpperCase();
	const foldsCase = await fs.access(path.join(physical, upper)).then(() => true, () => false);
	const caseVariant = await download('/ok', { downloadId: 'case', saveDir: alias, filename: upper });
	assert.equal(caseVariant.filename === upper, !foldsCase);
	assert.equal(await fs.readFile(path.join(physical, filename), 'utf8'), 'protected');
	await send({ command: 'cancel-download-v2', downloadId: 'fixture' });
	assert.equal((await throughPhysical).canceled, true);

	if (process.platform === 'darwin') {
		await fs.writeFile(path.join(dir, 'mvd-fileui'), `#!/usr/bin/env node
const path = require('path');
const args = process.argv.slice(2);
const get = flag => args[args.indexOf(flag) + 1];
if (get('--title') === 'cancel') process.exit(1);
console.log(path.join(get('--initial'), get('--title') === 'replace' ? 'clip (1).mp4' : get('--name')));
`, { mode: 0o755 });
		const reserved = once(hosted, 'response');
		const holding = download('/pause', { filename: 'clip.mp4', saveDir: physical, allowOverwrite: false });
		await reserved;
		await fs.writeFile(path.join(physical, 'clip (1).mp4'), 'existing');
		const save = title => send({
			command: 'fileSystem', operation: 'chooseSaveLocation',
			params: { defaultName: 'clip.mp4', defaultPath: alias, title }
		});
		const suggested = await save('use suggestion');
		assert.equal(suggested.path, path.join(alias, 'clip (2).mp4'));
		assert.equal(suggested.willOverwrite, false);
		await assert.rejects(fs.access(suggested.path), { code: 'ENOENT' });
		const replacement = await save('replace');
		assert.equal(replacement.path, path.join(alias, 'clip (1).mp4'));
		assert.equal(replacement.willOverwrite, true);
		assert.equal((await save('cancel')).key, 'USER_CANCELLED');
		await send({ command: 'cancel-download-v2', downloadId: 'fixture' });
		assert.equal((await holding).canceled, true);
		assert.equal((await save('use suggestion')).filename, 'clip.mp4');
	}

	const headers = { Authorization: 'fixture-request-secret', Cookie: 'fixture-request=secret' };
	assert.equal((await download('/same-origin', { headers })).success, true);
	assert.equal(await fs.readFile(target, 'utf8'), 'same');
	assert.equal((await download('/redirect', { headers })).success, true);
	assert.equal(await fs.readFile(target, 'utf8'), 'redirected');
	const logPath = connection.logFile;
	assert.ok(path.relative(await fs.realpath(tempDir), logPath).split(path.sep)[0] !== '..');
	const log = await fs.readFile(logPath, 'utf8');
	assert.ok(log.includes('fixture-request-secret'));
	assert.ok(log.includes('fixture-response=secret'));
	if (process.platform !== 'win32') {
		assert.equal((await fs.stat(logPath)).mode & 0o777, 0o600);
		await fs.chmod(logPath, 0o644);
		await send({ command: 'get-disk-space', path: dir });
		assert.equal((await fs.stat(logPath)).mode & 0o777, 0o600);
	}

	const ffmpeg = process.env.MVD_TEST_FFMPEG;
	if (ffmpeg) {
		const installed = path.join(dir, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
		await fs.copyFile(ffmpeg, installed);
		await fs.chmod(installed, 0o755);
		const ffmpegDownload = (id, args, options = {}) => send({
			command: 'download-v2', downloadId: id, saveDir: dir, filename: 'recording.wav',
			allowOverwrite: true, argsBeforeOutput: ['-y', ...args], ...options
		});
		const sample = spawnSync(ffmpeg, [
			'-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=16000', '-t', '0.1', '-f', 'wav', '-'
		]);
		assert.equal(sample.status, 0, sample.stderr.toString());
		const latePath = path.join(dir, 'late.wav');
		const pendingInput = once(hosted, 'ffmpeg-input');
		const lateDownload = ffmpegDownload('late', ['-i', baseUrl + '/ffmpeg-input'], {
			filename: 'late.wav', allowOverwrite: false
		});
		const [inputResponse] = await pendingInput;
		await fs.writeFile(latePath, 'EXTERNAL FILE', { flag: 'wx' });
		inputResponse.end(sample.stdout);
		const collision = await lateDownload;
		assert.equal(collision.success, false);
		assert.equal(collision.key, 'EEXIST');
		assert.equal(collision.path, undefined);
		assert.equal(collision.fileExists, false);
		assert.equal(collision.totalBytes, 0);
		assert.equal(await fs.readFile(latePath, 'utf8'), 'EXTERNAL FILE');

		const newStarted = once(hosted, 'download-progress');
		const newRecording = ffmpegDownload('new-recording', [
			'-re', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=16000', '-t', '10', '-progress', 'pipe:2'
		], { filename: 'new-recording.wav', allowOverwrite: false });
		assert.equal((await newStarted)[0].downloadId, 'new-recording');
		const newPath = path.join(dir, 'new-recording.wav');
		await fs.access(newPath);
		await send({ command: 'cancel-download-v2', downloadId: 'new-recording' });
		const newStopped = await newRecording;
		assert.equal(newStopped.path, newPath);
		assert.equal(newStopped.canceled, true);
		assert.equal(newStopped.diagnostic.outcome, 'cancelled');
		assert.equal(spawnSync(ffmpeg, ['-v', 'error', '-i', newPath, '-f', 'null', '-']).status, 0);

		const recording = path.join(dir, 'recording.wav');
		await fs.writeFile(recording, 'original recording');
		const started = once(hosted, 'download-progress');
		const live = ffmpegDownload('live', ['-re', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=16000', '-t', '10', '-progress', 'pipe:2']);
		assert.equal((await started)[0].downloadId, 'live');
		assert.notEqual(await fs.readFile(recording, 'utf8'), 'original recording');
		await send({ command: 'cancel-download-v2', downloadId: 'live' });
		const stopped = await live;
		assert.equal(stopped.canceled, true);
		assert.ok(stopped.totalBytes > 300);
		assert.equal(stopped.path, recording);
		assert.equal(spawnSync(ffmpeg, ['-v', 'error', '-i', stopped.path, '-f', 'null', '-']).status, 0);
		await fs.writeFile(recording, 'original recording');
		const failure = await ffmpegDownload('fail', ['-f', 'lavfi', '-i', 'nonexistent_fixture_filter']);
		assert.equal(failure.success, false);
		assert.equal(failure.fileExists, false);
		assert.equal(failure.diagnostic.outcome, 'failure');
		assert.equal(await fs.readFile(recording, 'utf8'), 'original recording');
		const success = await ffmpegDownload('done', ['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=16000', '-t', '0.1']);
		assert.equal(success.success, true);
		assert.equal(success.path, recording);
		assert.equal(success.diagnostic.outcome, 'success');
		assert.equal(spawnSync(ffmpeg, ['-v', 'error', '-i', recording, '-f', 'null', '-']).status, 0);
		await fs.unlink(installed);
	}

	if (process.platform !== 'win32') {
		await fs.writeFile(path.join(dir, 'ffmpeg'), `#!/usr/bin/env node
const fs = require('fs');
const http = require('http');
const [mode, argument] = process.argv.slice(2);
if (mode === 'flood') {
    const write = text => process.stderr.write(text);
    write("Input #0, mp4, from 'видео':\\r\\nStream #0:0: Video: h264, 160x90\\n");
    write("Input #1, aac, from 'audio':\\nStream #1:0: Audio: aac\\nStream mapping:\\n");
    write('Output file does not contain any stream\\n');
    if (argument === 'refuse') write("File '" + process.argv.at(-1) + "' already exists. Exiting.\\n");
    write('x'.repeat(1000000) + '\\n');
    write('out_time_us=5010000\\rtotal_size=987654\\n');
    write("Opening 'part' for reading\\n".repeat(30000));
    write("Opening '" + 'x'.repeat(200000) + "' for reading\\n");
    write('size= 4MiB time=00:00:06.00\\rLsize= 1KiB time=00:00:07.00 bitrate=9.1kbits/s\\n');
    write('video:1KiB audio:2KiB subtitle:0KiB other streams:0KiB\\nduration_us:7012345\\n');
    write('x'.repeat(2000000) + '\\nHTTP error 403 Forbidden — конец\\ntotal_size=12');
    if (argument === 'preview') fs.writeFileSync(process.argv.at(-1), 'preview');
} else if (mode === 'preview') {
    fs.writeFileSync(process.argv.at(-1), argument);
    fs.writeFileSync(process.argv[4], process.argv.at(-1));
    process.stdout.write(Buffer.alloc(512 * 1024));
} else if (mode === 'preview-too-large') {
    fs.writeFileSync(process.argv.at(-1), Buffer.alloc(800 * 1024, 65));
} else if (mode === 'large-description') {
    process.stderr.write("Input #0, mov, from '" + 'я'.repeat(32000) + "':\\n");
    process.stderr.write('Stream #0:0: Video: h264\\n'.repeat(1000));
    fs.writeFileSync(process.argv.at(-1), Buffer.alloc(760 * 1024));
} else if (mode === 'delayed') {
    process.on('SIGTERM', () => {
        setTimeout(() => {
            http.get(argument, response => {
                response.pipe(fs.createWriteStream(process.argv[5]));
                response.on('end', () => process.exitCode = 0);
            });
            clearInterval(stayAlive);
        }, 150);
    });
    fs.writeFileSync(process.argv[4], String(process.pid));
    const stayAlive = setInterval(() => {}, 1000);
} else if (['ignore-term', 'wait', 'exit-on-term'].includes(mode)) {
    if (mode === 'ignore-term') process.on('SIGTERM', () => {});
    if (mode === 'exit-on-term') process.on('SIGTERM', () => process.exit(0));
    fs.writeFileSync(argument, String(process.pid));
    setInterval(() => {}, 1000);
}
`, { mode: 0o755 });
		const tool = (args, options = {}) => send({ command: 'runTool', tool: 'ffmpeg', args, ...options });
		const job = { kind: 'preview', output: { format: 'jpeg', temp: true } };
		const progress = [];
		const collect = message => progress.push(message);
		events.on('download-progress', collect);
		for (const kind of [{ ...job, enrich: true }, { kind: 'preview', enrich: true }]) {
			const result = await tool(['flood', kind.output ? 'preview' : 'analysis'], { job: kind });
			assert.match(result.inputDescription, /видео[\s\S]*Audio: aac/);
			assert.equal(result.stderrTruncated, true);
			assert.ok(Buffer.byteLength(result.stderr) <= 32768);
			assert.match(result.stderr, /HTTP error 403 Forbidden — конец/);
			if (kind.output) assert.equal(result.data.noVideoStream, true);
		}
		assert.equal(progress.length, 0);
		const refusal = await send({ command: 'download-v2', downloadId: 'flood', enrich: true, saveDir: dir, filename: 'refusal.mp4',
			argsBeforeOutput: ['flood', 'refuse'] });
		events.off('download-progress', collect);
		assert.equal(refusal.key, 'EEXIST');
		assert.equal(progress.filter(message => message.inputDescription).length, 1);
		assert.match(progress.find(message => message.inputDescription).inputDescription, /видео[\s\S]*Audio: aac/);
		assert.ok(progress.every(message => !('chunk' in message) && !('stderr' in message)));
		assert.deepEqual(progress.at(-1).ffmpeg, { currentSegment: 30001, downloadedBytes: 4194304, currentTime: 7 });
		assert.deepEqual(refusal.ffmpeg, { ...progress.at(-1).ffmpeg, stats: {
			finalDuration: 7.012345, bitrateKbps: 9, videoSize: 1024, audioSize: 2048, subtitleSize: 0, otherSize: 0
		} });
		assert.doesNotMatch(refusal.stderr, /duration_us|already exists/);
		assert.match(refusal.stderr, /total_size=12$/);
		const firstPathFile = path.join(dir, 'first-preview-path');
		const secondPathFile = path.join(dir, 'second-preview-path');
		const [first, second] = await Promise.all([
			tool(['preview', 'first', firstPathFile], { job }),
			tool(['preview', 'second', secondPathFile], { job })
		]);
		assert.equal('stdout' in first, false);
		assert.equal('stdout' in second, false);
		assert.ok(first.data.previewUrl.endsWith(Buffer.from('first').toString('base64')));
		assert.ok(second.data.previewUrl.endsWith(Buffer.from('second').toString('base64')));
		assert.equal((await tool(['preview-too-large'], { job })).key, 'EOVERFLOW');
		const oversized = await tool(['large-description'], { job: { ...job, enrich: true } });
		assert.equal(oversized.key, 'EOVERFLOW');
		assert.match(oversized.inputDescription, /Input #0, mov, from 'я+…я+':/);
		assert.equal(oversized.inputDescription.split('\n')[0].length, 16 * 1024);
		assert.match(oversized.inputDescription, /Stream #0:0: Video: h264/);
		assert.equal(oversized.data, undefined);
		const previewPaths = await Promise.all([firstPathFile, secondPathFile].map(file => fs.readFile(file, 'utf8')));
		assert.notEqual(path.dirname(previewPaths[0]), path.dirname(previewPaths[1]));
		for (const previewPath of previewPaths) {
			assert.equal(path.extname(previewPath), '.jpeg');
			await assert.rejects(fs.access(path.dirname(previewPath)), { code: 'ENOENT' });
		}

		const delayedPid = path.join(dir, 'delayed.pid');
		const delayedBody = path.join(dir, 'delayed-body');
		const delayed = await tool(['delayed', 'manifest-token', delayedPid, delayedBody], {
			timeoutMs: 500,
			inlineInputs: [{ token: 'manifest-token', format: 'hls', content: '#EXTM3U fixture' }]
		});
		assert.equal(delayed.key, 'ETIMEDOUT');
		assert.equal(await fs.readFile(delayedBody, 'utf8'), '#EXTM3U fixture');
		const diagnostic = await fs.readFile(logPath, 'utf8');
		assert.ok(diagnostic.includes('#EXTM3U fixture'));
		assert.ok(!diagnostic.includes(first.data.previewUrl), 'binary previews stay out of local logs');
		const exitedPid = Number(await fs.readFile(delayedPid, 'utf8'));
		assert.throws(() => process.kill(exitedPid, 0), { code: 'ESRCH' });

		const stubbornPid = path.join(dir, 'stubborn.pid');
		const stubborn = await tool(['ignore-term', stubbornPid], { timeoutMs: 500 });
		assert.equal(stubborn.key, 'ETIMEDOUT');
		assert.equal(stubborn.signal, 'SIGKILL');
		const pid = Number(await fs.readFile(stubbornPid, 'utf8'));
		assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });

		const shutdownHost = nativeHost(hostBinary, packaged ? [] : [entry], env);
		t.after(async () => {
			if (shutdownHost.child.exitCode === null && shutdownHost.child.signalCode === null) shutdownHost.child.kill();
			await shutdownHost.exited;
		});
		await shutdownHost.ready;
		const cases = {
			external: { success: false, signal: 'SIGKILL', key: 'EIO' },
			clear: { success: false, signal: 'SIGTERM', key: 'USER_CANCELLED' },
			'clear-exit-zero': { success: false, code: 0, key: 'USER_CANCELLED' },
			'download-stop': { success: true, code: 0, canceled: true, key: undefined },
			'download-stop-signal': { success: false, signal: 'SIGTERM', canceled: true, key: 'USER_CANCELLED' },
			shutdown: { success: false, signal: 'SIGTERM', key: 'EIO' }
		};
		for (const [scenario, expectedResult] of Object.entries(cases)) await t.test(scenario, async () => {
			const pidFile = path.join(dir, scenario + '.pid');
			const args = [scenario === 'clear-exit-zero' || scenario === 'download-stop' ? 'exit-on-term' : 'wait', pidFile];
			const downloadStop = scenario.startsWith('download-stop');
			const stopped = scenario === 'shutdown'
				? shutdownHost.request({ command: 'runTool', tool: 'ffmpeg', args })
				: downloadStop
					? send({ command: 'download-v2', downloadId: scenario, filename: 'stop.wav', saveDir: dir, argsBeforeOutput: args })
					: tool(args);
			let toolPid;
			const deadline = Date.now() + 3000;
			while (!toolPid && Date.now() < deadline) {
				toolPid = Number(await fs.readFile(pidFile, 'utf8').catch(error => {
					if (error.code !== 'ENOENT') throw error;
					return '';
				}));
				if (!toolPid) await delay(10);
			}
			assert.ok(toolPid > 0, 'tool started');
			if (scenario === 'external') {
				process.kill(toolPid, 'SIGKILL');
			} else if (scenario === 'shutdown') {
				shutdownHost.child.kill('SIGTERM');
			} else if (downloadStop) {
				assert.equal((await send({ command: 'cancel-download-v2', downloadId: scenario, gracefulStopWaitMs: 0 })).success, true);
			} else {
				assert.equal((await send({ command: 'kill-processing' })).killedCount, 1);
			}
			const result = await stopped;
			for (const [field, expected] of Object.entries(expectedResult)) assert.equal(result[field], expected, field);
		});
		assert.deepEqual(await shutdownHost.exited, [0, null]);
	}

	await fs.appendFile(logPath, 'old diagnostic entry\n'.repeat(550000) + 'recent diagnostic entry\n');
	for (let i = 0; i < 55; i++) await send({ command: 'fixture-rotation' });
	assert.ok((await fs.stat(logPath)).size < 6 * 1024 * 1024);
	assert.ok((await fs.readFile(logPath, 'utf8')).includes('recent diagnostic entry'));

	// An invalid command must not release the still-running valid command on EOF.
	const draining = once(hosted, 'response');
	const unanswered = assert.rejects(download('/pause', { filename: 'drained.mp4', allowOverwrite: false }),
		/Native host exited before replying/);
	const [response] = await draining;
	assert.equal((await send({ command: 'direct-download' })).key, 'EINVAL');
	host.stdin.end();
	await new Promise(resolve => setTimeout(resolve, 150));
	assert.equal(host.exitCode, null);
	response.end('partrest');
	assert.deepEqual(await exited, [0, null]);
	await unanswered;
	assert.equal(await fs.readFile(path.join(dir, 'drained.mp4'), 'utf8'), 'partrest');
});
