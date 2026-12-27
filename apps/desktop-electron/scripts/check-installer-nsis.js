// Fails when a Windows installer was compiled with an NSIS stub older than 3.12.
//
// makensis copies its stub's PE header into the installer, so the installer's
// COFF link time is the stub's build time (Authenticode signing keeps it). The
// official NSIS 3.12 stubs were linked on the 3.12 release day, 2026-04-19;
// the stub of electron-builder's default toolset ("0.0.0", makensis 3.0.4.1)
// was linked 2018-12-15. electron-builder.yml pins toolsets.nsis.
//
// Usage: node scripts/check-installer-nsis.js dist/Kortix-Setup-*.exe
const fs = require('node:fs');

const NSIS_3_12_RELEASE = Date.UTC(2026, 3, 19) / 1000;

function stubLinkTime(header) {
  if (header.length < 0x40 || header.toString('latin1', 0, 2) !== 'MZ') {
    throw new Error('not a PE file (no MZ header)');
  }
  const pe = header.readUInt32LE(0x3c);
  if (header.length < pe + 12 || header.toString('latin1', pe, pe + 4) !== 'PE\0\0') {
    throw new Error('not a PE file (no PE signature)');
  }
  return header.readUInt32LE(pe + 8);
}

function checkInstaller(file) {
  const header = Buffer.alloc(4096);
  const fd = fs.openSync(file, 'r');
  const read = fs.readSync(fd, header, 0, header.length, 0);
  fs.closeSync(fd);
  const linked = stubLinkTime(header.subarray(0, read));
  const date = new Date(linked * 1000).toISOString();
  if (linked < NSIS_3_12_RELEASE) {
    throw new Error(`${file}: NSIS stub linked ${date}, older than NSIS 3.12 (2026-04-19)`);
  }
  return `${file}: NSIS stub linked ${date} (NSIS 3.12 or newer)`;
}

if (require.main === module) {
  const files = process.argv.slice(2);
  if (files.length === 0) {
    console.error('usage: check-installer-nsis.js <installer.exe>...');
    process.exit(2);
  }
  let failed = false;
  for (const file of files) {
    try {
      console.log(checkInstaller(file));
    } catch (error) {
      console.error(error.message);
      failed = true;
    }
  }
  process.exit(failed ? 1 : 0);
}

module.exports = { checkInstaller };
