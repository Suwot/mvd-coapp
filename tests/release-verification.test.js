const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

test('Mach-O deployment targets apply to the host, FFmpeg and shared helpers', () => {
	const { checkMacLoads, targetInfo } = require('../scripts/verify');
	const legacy = targetInfo('mac10-x64');
	const modern = targetInfo('mac-x64');
	const legacyLoads = 'cmd LC_VERSION_MIN_MACOSX\ncmdsize 16\nversion 10.10\nsdk 26.5';
	for (const kind of ['host', 'ffmpeg', 'helper']) {
		assert.doesNotThrow(() => checkMacLoads(legacyLoads, legacy, kind));
		assert.throws(() => checkMacLoads(legacyLoads.replace('version 10.10', 'version 10.15'), legacy, kind), /deployment target/);
	}
	assert.doesNotThrow(() => checkMacLoads(legacyLoads.replace('version 10.10', 'version 10.15'), modern, 'host'));
	assert.throws(() => checkMacLoads(legacyLoads.replace('version 10.10', 'version 10.15'), modern, 'helper'), /deployment target/);

	const armLoads = 'cmd LC_BUILD_VERSION\ncmdsize 32\nplatform 1\nminos 11.0\nsdk 26.5';
	const arm = targetInfo('mac-arm64');
	assert.doesNotThrow(() => checkMacLoads(armLoads, arm, 'helper'));
	assert.throws(() => checkMacLoads(armLoads.replace('minos 11.0', 'minos 14.0'), arm, 'helper'), /deployment target/);
	assert.throws(() => checkMacLoads(armLoads.replace('platform 1', 'platform 6'), arm, 'helper'), /deployment metadata/);
	assert.throws(() => checkMacLoads('cmd LC_SOURCE_VERSION\ncmdsize 16\nversion 0.0', legacy, 'helper'), /deployment metadata/);
});

test('macOS 10.10 rejects FFmpeg with a required Swift runtime', () => {
	const { checkMacLoads, targetInfo } = require('../scripts/verify');
	const legacy = targetInfo('mac10-x64');
	const loads = `
      cmd LC_VERSION_MIN_MACOSX
  cmdsize 16
  version 10.10
      sdk 27.2
      cmd LC_LOAD_DYLIB
  cmdsize 64
     name @rpath/libswiftCoreMedia.dylib (offset 24)
      cmd LC_RPATH
  cmdsize 32
     path /usr/lib/swift (offset 12)
`;
	assert.throws(() => checkMacLoads(loads, legacy, 'ffmpeg'), /libswiftCoreMedia.*unavailable on stock macOS 10\.10/);
	assert.throws(() => checkMacLoads(loads, legacy, 'helper'), /unavailable/);
	assert.doesNotThrow(() => checkMacLoads(loads.replace('LC_LOAD_DYLIB', 'LC_LOAD_WEAK_DYLIB'), legacy, 'ffmpeg'));
	assert.doesNotThrow(() => checkMacLoads(loads, targetInfo('mac-x64'), 'ffmpeg'));
	assert.doesNotThrow(() => checkMacLoads(loads.replace('@rpath/libswiftCoreMedia.dylib',
		'/System/Library/Frameworks/CoreMedia.framework/Versions/A/CoreMedia'), legacy, 'ffmpeg'));
});

test('Windows 7 payloads and shared x64 helpers reject UCRT imports', () => {
	const { checkWindows, targetInfo } = require('../scripts/verify');
	const imports = dll => `
  MajorSubsystemVersion: 6
  MinorSubsystemVersion: 1
  IMAGE_DLL_CHARACTERISTICS_DYNAMIC_BASE
  IMAGE_DLL_CHARACTERISTICS_NX_COMPAT
  IMAGE_DLL_CHARACTERISTICS_HIGH_ENTROPY_VA
Import {
  Name: KERNEL32.dll
  Symbol: GetLastError (0)
}
Import {
  Name: ${dll}
}
`;
	const legacy = targetInfo('win7-x64');
	const modern = targetInfo('win-x64');
	for (const dll of ['api-ms-win-crt-runtime-l1-1-0.dll', 'UCRTBASE.dll']) {
		for (const kind of ['host', 'ffmpeg', 'helper', 'installer', 'installer-plugin']) {
			assert.throws(() => checkWindows(imports(dll), legacy, kind), /not part of stock Windows 6\.1/);
			assert.doesNotThrow(() => checkWindows(imports('MSVCRT.dll'), legacy, kind));
		}
		assert.throws(() => checkWindows(imports(dll), modern, 'helper'), /not part of stock Windows 6\.1/);
		assert.doesNotThrow(() => checkWindows(imports(dll), modern, 'host'));
		assert.doesNotThrow(() => checkWindows(imports(dll), targetInfo('win-arm64'), 'helper'));
	}
	assert.throws(() => checkWindows(imports('MSVCRT.dll').replace('GetLastError', 'GetOverlappedResultEx'), legacy, 'installer'), /API unavailable/);
	assert.throws(() => checkWindows(imports('vendor.dll'), legacy, 'installer'), /Unbundled PE dependency/);
	assert.throws(() => checkWindows(imports('MSVCRT.dll').replace('MinorSubsystemVersion: 1', 'MinorSubsystemVersion: 2'), legacy, 'host'), /subsystem exceeds/);
});

test('Linux payloads require the target loader and libc symbol versions', () => {
	const { checkLinux, targetInfo } = require('../scripts/verify');
	for (const [name, loader, version, newer] of [
		['linux-x64', '/lib64/ld-linux-x86-64.so.2', '2.17', '2.18'],
		['linux-arm64', '/lib/ld-linux-aarch64.so.1', '2.28', '2.29']
	]) {
		const target = targetInfo(name);
		const loads = `[Requesting program interpreter: ${loader}]\nShared library: [libc.so.6]\nName: GLIBC_${version}`;
		assert.doesNotThrow(() => checkLinux(loads, target));
		assert.throws(() => checkLinux(loads.split('\n').slice(1).join('\n'), target), /Unsupported ELF interpreter/);
		assert.throws(() => checkLinux(loads.replace(loader, '/lib/other.so.2'), target), /Unsupported ELF interpreter/);
		assert.throws(() => checkLinux(loads.replace(version, newer), target), /GLIBC_.* exceeds/);
		assert.doesNotThrow(() => checkLinux('There is no dynamic section in this file.', target));
	}
});

test('release checksums bind every expected artifact to the verified set', async t => {
	const { releaseDigest, releaseFiles } = require('../scripts/verify');
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mvd-release-check-'));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	fs.copyFileSync(path.join(__dirname, '../resources/linux/install.sh'), path.join(dir, 'install.sh'));
	const checksums = releaseFiles.map(name => {
		const file = path.join(dir, name);
		if (name !== 'install.sh') fs.writeFileSync(file, name);
		return createHash('sha256').update(fs.readFileSync(file)).digest('hex') + '  ' + name + '\n';
	}).join('');
	fs.writeFileSync(path.join(dir, 'CHECKSUMS.sha256'), checksums);
	assert.match(releaseDigest(dir), /^[a-f0-9]{64}$/);
	const artifact = path.join(dir, 'mvdcoapp-win-arm64.exe');
	fs.appendFileSync(artifact, 'changed');
	assert.throws(() => releaseDigest(dir), /checksums mismatch/);
	fs.unlinkSync(artifact);
	assert.throws(() => releaseDigest(dir), { code: 'ENOENT' });
});
