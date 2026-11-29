const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

test('only the known legacy Intel FFmpeg Swift dependency is a warning', async () => {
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
    assert.match(checkMacLoads(loads, legacy, 'ffmpeg')[0], /Stock macOS 10\.10 compatibility is unverified/);
    assert.throws(() => checkMacLoads(loads, legacy, 'helper'), /unavailable/);
    assert.throws(() => checkMacLoads(loads.replace('libswiftCoreMedia', 'libswiftCore'), legacy, 'ffmpeg'), /unavailable/);
    assert.throws(() => checkMacLoads(loads.replace('version 10.10', 'version 10.15'), legacy, 'ffmpeg'), /deployment target/);
    assert.deepEqual(checkMacLoads(loads, targetInfo('mac-x64'), 'ffmpeg'), []);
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
