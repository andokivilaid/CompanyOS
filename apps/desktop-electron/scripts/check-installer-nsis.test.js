const { afterAll, describe, expect, it } = require('bun:test');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { checkInstaller } = require('./check-installer-nsis');

// Link times of the real stubs: electron-builder's default toolset (makensis
// 3.0.4.1) and its "1.2.1" toolset (NSIS 3.12).
const LEGACY_STUB = '2018-12-15T22:26:14.000Z';
const NSIS_3_12_STUB = '2026-04-19T20:38:47.000Z';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-installer-nsis-'));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

// A synthetic installer: an MZ header pointing at a PE header with the given
// COFF link time, followed by a payload.
function installer(name, linkedAt) {
  const file = Buffer.alloc(8192);
  file.write('MZ', 0, 'latin1');
  file.writeUInt32LE(0x80, 0x3c);
  file.write('PE\0\0', 0x80, 'latin1');
  file.writeUInt16LE(0x14c, 0x84);
  file.writeUInt32LE(Date.parse(linkedAt) / 1000, 0x88);
  const target = path.join(dir, name);
  fs.writeFileSync(target, file);
  return target;
}

function run(...files) {
  return spawnSync(process.execPath, [path.join(__dirname, 'check-installer-nsis.js'), ...files], {
    encoding: 'utf8',
  });
}

describe('check-installer-nsis', () => {
  it('rejects an installer built with the legacy NSIS stub', () => {
    expect(() => checkInstaller(installer('legacy.exe', LEGACY_STUB))).toThrow(
      `NSIS stub linked ${LEGACY_STUB}, older than NSIS 3.12`,
    );
  });

  it('accepts an installer built with the NSIS 3.12 stub', () => {
    expect(checkInstaller(installer('nsis312.exe', NSIS_3_12_STUB))).toContain(
      `NSIS stub linked ${NSIS_3_12_STUB} (NSIS 3.12 or newer)`,
    );
  });

  it('rejects a file that is not a PE installer', () => {
    const text = path.join(dir, 'not-an-installer.exe');
    fs.writeFileSync(text, 'synthetic payload, not an executable\n'.repeat(16));
    expect(() => checkInstaller(text)).toThrow('not a PE file (no MZ header)');
  });

  it('rejects an MZ file without a PE signature', () => {
    const file = fs.readFileSync(installer('dos.exe', NSIS_3_12_STUB));
    file.write('PX', 0x80, 'latin1');
    const dos = path.join(dir, 'dos.exe');
    fs.writeFileSync(dos, file);
    expect(() => checkInstaller(dos)).toThrow('not a PE file (no PE signature)');
  });

  it('rejects a truncated installer whose PE header is cut off', () => {
    const cut = path.join(dir, 'truncated.exe');
    fs.writeFileSync(
      cut,
      fs.readFileSync(installer('whole.exe', NSIS_3_12_STUB)).subarray(0, 0x84),
    );
    expect(() => checkInstaller(cut)).toThrow('not a PE file (no PE signature)');
  });

  it('exits 1 when any installer fails and 0 when all pass', () => {
    const good = installer('good.exe', NSIS_3_12_STUB);
    const bad = run(good, installer('bad.exe', LEGACY_STUB));
    expect(bad.status).toBe(1);
    expect(bad.stdout).toContain('good.exe: NSIS stub linked');
    expect(bad.stderr).toContain('bad.exe: NSIS stub linked');
    expect(run(good).status).toBe(0);
    expect(run().status).toBe(2);
  });
});
