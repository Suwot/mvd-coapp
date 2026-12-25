/* global module */

const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { smoke } = require('../tests/fixtures/native-host');

const root = path.resolve(__dirname, '..');
const json = name => JSON.parse(fs.readFileSync(path.join(root, name), 'utf8'));
const targets = json('scripts/targets.json');
const { version } = json('package.json');

function statusLine(stream, color, message) {
	if (stream.isTTY && !process.env.NO_COLOR && process.env.TERM !== 'dumb') {
		message = '\x1b[' + color + 'm' + message + '\x1b[0m';
	}
	stream.write(message + '\n');
}

function requireCheck(condition, message) {
	if (!condition) throw new Error(message);
}

function run(command, args, live = false) {
	try {
		return execFileSync(command, args, {
			encoding: 'utf8',
			maxBuffer: 16 * 1024 * 1024,
			stdio: live ? ['ignore', 'inherit', 'inherit'] : ['ignore', 'pipe', 'pipe']
		});
	} catch (error) {
		const step = [path.basename(command), args[0]].filter(Boolean).join(' ');
		const detail = [error.stdout?.trim(), error.stderr?.trim()].filter(Boolean).join('\n');
		throw new Error(step + ' failed\n' + (detail || error.message));
	}
}

function targetInfo(name) {
	requireCheck(Object.hasOwn(targets, name), 'Unknown target: ' + name);
	const target = targets[name];
	const [platform, arch] = target.platform.split('-');
	const extension = { mac: '.dmg', win: '.exe', linux: '.tar.gz' }[platform];
	const nodeVersion = target.pkg.startsWith('node12-') ? 'v12.22.11' : 'v18.5.0';
	return { ...target, name, arch, os: platform, nodeVersion, artifact: 'mvdcoapp-' + name + extension };
}

function above(actual, baseline) {
	const a = actual.split('.').map(Number);
	const b = baseline.split('.').map(Number);
	for (let i = 0; i < Math.max(a.length, b.length); i++) {
		const delta = (a[i] || 0) - (b[i] || 0);
		if (delta) return delta > 0;
	}
	return false;
}

function checkMacLoads(loads, target, kind) {
	const build = loads.match(/cmd LC_BUILD_VERSION\s+cmdsize \d+\s+platform (\S+)\s+minos (\d+(?:\.\d+)+)(?:\s+sdk (\d+(?:\.\d+)*))?/);
	const legacy = loads.match(/cmd LC_VERSION_MIN_MACOSX\s+cmdsize \d+\s+version (\d+(?:\.\d+)+)(?:\s+sdk (\d+(?:\.\d+)*))?/);
	requireCheck(build ? /^(?:1|macos)$/i.test(build[1]) : legacy, 'Missing macOS Mach-O deployment metadata');
	const minimum = build?.[2] ?? legacy[1];
	const baseline = kind === 'helper' ? target.helpers : target.baseline;
	requireCheck(!above(minimum, baseline), 'Mach-O deployment target ' + minimum + ' exceeds ' + baseline);
	const swiftLibraries = [];
	for (const [, command, library] of loads.matchAll(/cmd (LC_\w*DYLIB)\s+cmdsize \d+\s+name (.*?) \(offset/g)) {
		if (command === 'LC_ID_DYLIB') continue;
		if (/^(?:@rpath|\/usr\/lib\/swift)\/libswift\w+\.dylib$/.test(library)) {
			if (command !== 'LC_LOAD_WEAK_DYLIB') swiftLibraries.push(library);
			requireCheck(!library.startsWith('@rpath/') || /^\s+path \/usr\/lib\/swift \(offset/m.test(loads), 'Missing system Swift rpath');
			requireCheck(command === 'LC_LOAD_WEAK_DYLIB' || !above('10.14.4', baseline),
				'Required Swift runtime library ' + library + ' is unavailable on stock macOS ' + baseline);
		} else {
			requireCheck(/^\/(usr\/lib\/|System\/Library\/Frameworks\/)/.test(library), 'Unbundled Mach-O dependency: ' + library);
		}
	}
	return {
		minimum, sdk: build?.[3] ?? legacy?.[2],
		uuid: loads.match(/cmd LC_UUID\s+cmdsize \d+\s+uuid ([0-9A-F-]+)/i)?.[1],
		...(swiftLibraries.length ? { runtimeLibraries: swiftLibraries } : {})
	};
}

function checkLinux(output, target) {
	const interpreter = output.match(/Requesting program interpreter: ([^\]]+)/)?.[1];
	const loaders = { arm64: '/lib/ld-linux-aarch64.so.1', x64: '/lib64/ld-linux-x86-64.so.2' };
	const systemLibrary = /^(?:lib(?:c|dl|gcc_s|m|pthread|rt|stdc\+\+|util)\.so\.\d+|ld-linux[-\w]+\.so\.\d+)$/;
	const libraries = [...output.matchAll(/Shared library: \[([^\]]+)\]/g)];
	requireCheck(interpreter === loaders[target.arch] || (!interpreter && !libraries.length), 'Unsupported ELF interpreter: ' + interpreter);
	for (const [, library] of libraries) {
		requireCheck(systemLibrary.test(library), 'Unbundled ELF dependency: ' + library);
	}
	const cpp = target.arch === 'x64' ? ['3.4.19', '1.3.7'] : ['3.4.25', '1.3.11'];
	const limits = { GLIBC: target.baseline, GLIBCXX: cpp[0], CXXABI: cpp[1] };
	const symbols = {};
	for (const [, family, tag] of output.matchAll(/Name: (GLIBCXX|GLIBC|CXXABI)_([\w.]+)/g)) {
		requireCheck(/^\d+(?:\.\d+)+$/.test(tag) && !above(tag, limits[family]), family + '_' + tag + ' exceeds ' + limits[family]);
		if (!symbols[family] || above(tag, symbols[family])) symbols[family] = tag;
	}
	return { interpreter, symbols };
}

function checkPEVersion(bytes) {
	const signature = Buffer.from([0xbd, 0x04, 0xef, 0xfe]);
	const [major, minor, patch] = version.split('.').map(Number);
	const expected = Buffer.alloc(16);
	for (const offset of [0, 8]) {
		expected.writeUInt32LE(major * 65536 + minor, offset);
		expected.writeUInt32LE(patch * 65536, offset + 4);
	}
	for (let i = bytes.indexOf(signature); i !== -1; i = bytes.indexOf(signature, i + 4)) {
		if (bytes.subarray(i + 8, i + 24).equals(expected)) return;
	}
	throw new Error('PE file and product versions must match ' + version);
}

function checkWindows(output, target, kind) {
	const major = output.match(/MajorSubsystemVersion: (\d+)/)?.[1];
	const minor = output.match(/MinorSubsystemVersion: (\d+)/)?.[1];
	const baseline = kind === 'helper' ? target.helpers : target.baseline;
	requireCheck(major && minor && !above(major + '.' + minor, baseline), 'PE subsystem exceeds Windows ' + baseline);
	const systemDll = /^(?:advapi32|avicap32|bcrypt|comctl32|comdlg32|crypt32|dbghelp|gdi32|iphlpapi|kernel32|msvcrt|ole32|oleaut32|psapi|shell32|shlwapi|user32|userenv|winmm|ws2_32)\.dll$/i;
	const ucrt = /^(?:ucrtbase|api-ms-win-crt-[\w-]+)\.dll$/i;
	const crtLibraries = [];
	for (const [, dll] of output.matchAll(/^\s+Name: (\S+\.dll)$/gim)) {
		if (ucrt.test(dll) || /^msvcrt\.dll$/i.test(dll)) crtLibraries.push(dll.toLowerCase());
		if (ucrt.test(dll)) {
			requireCheck(!above('10.0', baseline), 'PE depends on ' + dll + ', which is not part of stock Windows ' + baseline);
		} else {
			requireCheck(systemDll.test(dll), 'Unbundled PE dependency: ' + dll);
		}
	}
	if (baseline === '6.1') {
		requireCheck(!/^\s+Symbol: (?:GetSystemTimePreciseAsFileTime|GetOverlappedResultEx|CreateFile2|GetTempPath2)\b/m.test(output), 'PE directly imports an API unavailable on Windows 7');
	}
	if (kind === 'helper') {
		for (const flag of ['DYNAMIC_BASE', 'NX_COMPAT', 'HIGH_ENTROPY_VA']) {
			requireCheck(output.includes('IMAGE_DLL_CHARACTERISTICS_' + flag), 'Missing PE mitigation: ' + flag);
		}
	}
	return { subsystem: major + '.' + minor, ...(crtLibraries.length ? { runtimeLibraries: crtLibraries } : {}) };
}

// Release expectation. The runtime reports the identifier extracted from the verified input.
const expectedFFmpeg = 'n8.0.1-max-video-downloader-1.9.5';

function executable(target, kind, file, inventory = false) {
	try {
		const stats = fs.statSync(file);
		requireCheck(stats.isFile() && stats.size > 0, 'Expected a nonempty executable');
		if (target.os !== 'win') requireCheck(stats.mode & 0o111, 'Executable permission missing');
		const format = run('file', ['-b', file]);
		const arm = target.arch === 'arm64';
		const expected = {
			mac: arm ? /^Mach-O 64-bit executable arm64\b/ : /^Mach-O 64-bit executable x86_64\b/,
			linux: arm ? /^ELF 64-bit.*\bexecutable\b.*\b(?:aarch64|ARM aarch64)\b/ : /^ELF 64-bit.*\bexecutable\b.*\bx86-64\b/,
			win: kind === 'installer-plugin' ? /^PE32 executable \(DLL\).*\b(?:Intel 80386|i386|x86)\b/ :
				kind === 'installer' ? /^PE32 executable.*\b(?:Intel 80386|i386|x86)\b/ :
					arm ? /^PE32\+.*\bexecutable\b.*\b(?:Aarch64|ARM64)\b/i : /^PE32\+.*\bexecutable\b.*\b(?:x86-64|x86_64)\b/
		}[target.os];
		requireCheck(expected.test(format), 'Wrong executable architecture or format: ' + format.trim());
		const bytes = target.os === 'win' || kind !== 'helper' || inventory ? fs.readFileSync(file) : null;
		let compatibility;
		let binaryVersion;
		if (target.os === 'mac') {
			compatibility = checkMacLoads(run('otool', ['-l', file]), target, kind);
		} else if (target.os === 'linux') {
			compatibility = checkLinux(run(process.env.READELF || 'readelf', ['-l', '-d', '-V', file]), target);
		} else {
			compatibility = checkWindows(run(process.env.LLVM_READOBJ || 'llvm-readobj', ['--file-headers', '--coff-imports', file]), target, kind);
			if (kind === 'helper' || kind === 'installer') {
				checkPEVersion(bytes);
				binaryVersion = version;
			}
		}
		if (kind === 'ffmpeg') {
			const versions = new Set(bytes.toString('latin1').match(/\bn\d+(?:\.\d+)+-max-video-downloader-\d+(?:\.\d+)+\b/g));
			requireCheck(versions.size === 1 && versions.has(expectedFFmpeg), 'Expected FFmpeg ' + expectedFFmpeg + ', found ' + [...versions].join(', '));
			binaryVersion = [...versions][0].replace('-max-video-downloader-', '-');
		}
		if (kind === 'host') {
			requireCheck(bytes.includes(Buffer.from(target.nodeVersion + '\0')), 'Expected embedded Node ' + target.nodeVersion);
		}
		if (inventory) return {
			arch: target.arch, version: binaryVersion, ...compatibility,
			// Signing a macOS distribution may change file bytes. LC_UUID identifies the Mach-O image.
			...(target.os === 'mac' ? {} : { sha256: digest(bytes), size: stats.size })
		};
	} catch (error) {
		throw new Error(target.name + ' ' + file + ': ' + error.message);
	}
}

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const fileHash = name => digest(fs.readFileSync(name));

function exactFiles(dir, names) {
	const actual = fs.readdirSync(dir).sort().join('\n');
	requireCheck(actual === [...names].sort().join('\n'), 'Unexpected contents in ' + dir + ': ' + actual.replaceAll('\n', ', '));
	for (const name of names) requireCheck(fs.lstatSync(path.join(dir, name)).isFile(), 'Expected regular file: ' + name);
}

async function distribution(target, dir, staged) {
	const file = path.resolve(dir, target.artifact);
	const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'mvdcoapp-verify-'));
	let mounted = false;
	try {
		let bin = temp;
		const ext = target.os === 'win' ? '.exe' : '';
		const names = ['mvdcoapp', 'ffmpeg', 'mvd-diskspace'];
		const plugins = [];
		if (target.os !== 'linux') names.push('mvd-fileui');
		if (target.os === 'mac') {
			run('hdiutil', ['verify', file], true);
			run('hdiutil', ['attach', '-readonly', '-nobrowse', '-mountpoint', temp, file], true);
			mounted = true;
			const app = path.join(temp, 'mvdcoapp.app');
			requireCheck(fs.readlinkSync(path.join(temp, 'Applications')) === '/Applications', 'Missing Applications shortcut');
			requireCheck(fs.statSync(path.join(temp, 'README.txt')).isFile(), 'Missing DMG readme');
			run('codesign', ['--verify', '--strict', '--deep', app]);
			const plist = JSON.parse(run('plutil', ['-convert', 'json', '-o', '-', path.join(app, 'Contents/Info.plist')]));
			requireCheck(plist.CFBundleExecutable === 'mvdcoapp' && plist.CFBundleVersion === version &&
                plist.CFBundleShortVersionString === version && plist.LSMinimumSystemVersion === target.baseline, 'App bundle version or deployment metadata mismatch');
			bin = path.join(app, 'Contents/MacOS');
		} else if (target.os === 'win') {
			executable(target, 'installer', file);
			const zip = process.env.SEVEN_ZIP || '7zz';
			// Extract the executable payload and NSIS plugins, leaving wizard assets in the archive.
			const entries = [...run(zip, ['l', '-slt', file]).matchAll(/^Path = (.*)$/gm)].slice(1).map(match => match[1].trim());
			const pluginEntries = entries.filter(name => /^\$PLUGINSDIR[/\\][\w.-]+\.dll$/i.test(name));
			for (const entry of pluginEntries) plugins.push(entry.split(/[/\\]/).pop());
			const payload = entries.filter(name => !name.startsWith('$PLUGINSDIR/') && !name.startsWith('$PLUGINSDIR\\'));
			// Some 7-Zip versions also expose the WriteUninstaller entry.
			const uninstaller = payload.indexOf('uninstall.exe');
			if (uninstaller !== -1) payload.splice(uninstaller, 1);
			requireCheck(payload.sort().join('\n') === names.map(name => name + ext).sort().join('\n'), 'Unexpected NSIS payload');
			run(zip, ['e', '-y', '-o' + temp, file, ...names.map(name => name + ext), ...pluginEntries], true);
		} else {
			const tarNames = ['README.md', 'LICENSE.txt', 'VERSION'];
			const entries = run('tar', ['-tf', file]).trim().split('\n').filter(name => name !== 'mvdcoapp/');
			requireCheck(entries.sort().join('\n') === [...names, ...tarNames].map(name => 'mvdcoapp/' + name).sort().join('\n'),
				'Unexpected tar payload');
			const types = run('tar', ['-tvf', file]).trim().split('\n').map(line => line[0]);
			requireCheck(types.every(type => type === 'd' || type === '-'), 'Tar payload contains linked or special files');
			run('tar', ['-xf', file, '-C', temp]);
			bin = path.join(temp, 'mvdcoapp');
			exactFiles(bin, [...names, ...tarNames]);
			requireCheck(fs.readFileSync(path.join(bin, 'VERSION'), 'utf8').trim() === version, 'Linux package version mismatch');
		}
		if (target.os !== 'linux') exactFiles(bin, [...names.map(name => name + ext), ...plugins]);
		for (const plugin of plugins) executable(target, 'installer-plugin', path.join(bin, plugin));
		for (const name of names) {
			const filename = name + ext;
			const extracted = path.join(bin, filename);
			const kind = { mvdcoapp: 'host', ffmpeg: 'ffmpeg' }[name] || 'helper';
			executable(target, kind, extracted);
			const original = staged ? path.join(staged, filename) :
				kind === 'ffmpeg' && target.os !== 'mac' ? path.join(root, 'bin', target.platform, filename) : null;
			if (original) requireCheck(fileHash(extracted) === fileHash(original), filename + ' does not match its build input');
		}
		statusLine(process.stdout, 32, '  [' + target.name + '] Static distribution checks passed');
		await smokeHost(target, bin);
	} finally {
		if (mounted) run('hdiutil', ['detach', temp], true);
		fs.rmSync(temp, { recursive: true, force: true });
	}
}

async function smokeHost(target, bin) {
	const nativeOs = { mac: 'darwin', win: 'win32', linux: 'linux' }[target.os];
	let translated = false;
	if (process.platform === 'darwin' && process.arch === 'x64') {
		translated = run('sysctl', ['-in', 'sysctl.proc_translated']).trim() === '1';
	}
	if (translated || process.platform !== nativeOs || process.arch !== target.arch) {
		const reason = translated ? 'Rosetta detected; packaged smoke skipped' : 'execution unavailable in this invocation';
		statusLine(process.stdout, 33, '  [' + target.name + '] Runtime smoke skipped (' + reason + '); static checks only');
		return;
	}
	const ext = target.os === 'win' ? '.exe' : '';
	const inventory = {
		ffmpeg: executable(target, 'ffmpeg', path.join(bin, 'ffmpeg' + ext), true),
		diskspace: executable(target, 'helper', path.join(bin, 'mvd-diskspace' + ext), true)
	};
	if (target.os !== 'linux') inventory.fileui = executable(target, 'helper', path.join(bin, 'mvd-fileui' + ext), true);
	await smoke(path.join(bin, 'mvdcoapp' + ext), path.join(bin, 'ffmpeg' + ext), {
		version, buildTarget: target.name, nodeVersion: target.nodeVersion, arch: target.arch, platform: nativeOs,
		ffmpegVersion: inventory.ffmpeg.version
	}, inventory);
	statusLine(process.stdout, 32, '  [' + target.name + '] Runtime smoke passed (native handshake, disk-space helper, FFmpeg) on ' + process.platform + ' ' + os.release() +
        ' (' + process.arch + '; runner CPU/guest mode is not inferred)');
}

const releaseFiles = ['install.sh', ...Object.keys(targets).map(name => targetInfo(name).artifact)].sort();
const checksums = 'CHECKSUMS.sha256';

function releaseDigest(dir) {
	for (const name of [...releaseFiles, checksums]) {
		requireCheck(fs.lstatSync(path.join(dir, name)).isFile(), 'Expected regular release file: ' + name);
	}
	requireCheck(fileHash(path.join(dir, 'install.sh')) === fileHash(path.join(root, 'resources/linux/install.sh')), 'Stale Linux install.sh');
	const text = releaseFiles.map(name => fileHash(path.join(dir, name)) + '  ' + name + '\n').join('');
	requireCheck(fs.readFileSync(path.join(dir, checksums), 'utf8') === text, 'Distribution checksums mismatch');
	return digest(text);
}

function buildDigest() {
	const inputs = [
		'build-coapp.sh', 'package.json', 'package-lock.json', 'LICENSE.txt', 'src',
		'tools/linux-helpers.Dockerfile', 'tools/diskspace/src/diskspace.cpp',
		'tools/fileui/src/pick.cpp', 'tools/fileui/src/pick.m',
		'resources/linux/README.md', 'resources/linux/install.sh',
		'resources/mac/AppIcon.icns', 'resources/mac/README.txt', 'resources/mac/dmg-background.png',
		'resources/windows/icon.ico', 'resources/windows/installer.nsh',
		'scripts/targets.json', 'scripts/verify.js', 'tests/fixtures/native-host.js'
	];
	for (const platform of new Set(Object.values(targets).map(target => target.platform))) {
		inputs.push(path.join('bin', platform, platform.startsWith('win-') ? 'ffmpeg.exe' : 'ffmpeg'));
	}
	const hash = createHash('sha256');
	function add(name) {
		const file = path.join(root, name);
		if (fs.statSync(file).isDirectory()) {
			for (const child of fs.readdirSync(file).sort()) {
				if (child !== '.DS_Store') add(path.join(name, child));
			}
		} else {
			hash.update(name + '\0' + fileHash(file) + '\n');
		}
	}
	inputs.forEach(add);
	return hash.digest('hex');
}

async function main([command, name, file, extra]) {
	switch (command) {
		case 'hash': console.log(fileHash(name)); break;
		case 'targets': console.log(Object.keys(targets).join(' ')); break;
		case 'target': {
			const t = targetInfo(name);
			console.log([t.pkg, t.platform, t.os, t.arch, t.baseline, t.helpers, t.artifact].join(' '));
			break;
		}
		case 'versions': {
			const lock = json('package-lock.json');
			requireCheck(/^\d+\.\d+\.\d+$/.test(version) && lock.version === version && lock.packages[''].version === version,
				'package.json and package-lock.json versions must agree');
			console.log(version);
			break;
		}
		case 'binary': executable(targetInfo(name), file, extra); break;
		case 'inventory': console.log(JSON.stringify(executable(targetInfo(name), file, extra, true))); break;
		case 'smoke': await smokeHost(targetInfo(name), file); break;
		case 'dist': await distribution(targetInfo(name), file, extra); break;
		case 'checksums':
			fs.writeFileSync(path.join(name, checksums), releaseFiles.map(n => fileHash(path.join(name, n)) + '  ' + n + '\n').join(''));
			break;
		case 'fingerprint': console.log(buildDigest()); break;
		case 'seal': {
			const inputs = buildDigest();
			requireCheck(inputs === extra, 'Build inputs changed during dist all');
			exactFiles(name, [...releaseFiles, checksums]);
			fs.writeFileSync(file, inputs + '\n' + releaseDigest(name) + '\n');
			break;
		}
		case 'release':
			requireCheck(fs.existsSync(file), 'No verified full distribution. Run dist all.');
			requireCheck(fs.readFileSync(file, 'utf8') === buildDigest() + '\n' + releaseDigest(name) + '\n',
				'Build inputs or distributions changed. Run dist all.');
			break;
		case 'verify-checksums': releaseDigest(name); break;
		default: throw new Error('Unknown verification action: ' + command);
	}
}

module.exports = { targetInfo, checkMacLoads, checkWindows, checkLinux, releaseDigest, releaseFiles };

if (require.main === module) {
	main(process.argv.slice(2)).catch(error => {
		statusLine(process.stderr, 31, 'ERROR: ' + error.message);
		process.exitCode = 1;
	});
}
