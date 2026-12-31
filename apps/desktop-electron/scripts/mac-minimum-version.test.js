const { expect, test } = require('bun:test');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const config = Bun.YAML.parse(readFileSync(join(__dirname, '../electron-builder.yml'), 'utf8'));
const hook = require(join(__dirname, '..', config.afterPack));

/** The release info electron-builder writes into the update feed of one system. */
function releaseInfo(electronPlatformName) {
  const packager = { platformSpecificBuildOptions: {} };
  hook({ electronPlatformName, packager });
  return packager.platformSpecificBuildOptions.releaseInfo;
}

test('the Mac update feed names the oldest macOS the app starts on, as a Darwin version', () => {
  const macos = Number.parseInt(config.mac.minimumSystemVersion, 10);
  // macOS 11 to 15 are Darwin 20 to 24.
  expect(releaseInfo('darwin')).toEqual({ minimumSystemVersion: `${macos + 9}.0.0` });
});

test('Windows and Linux feeds stay as they are', () => {
  expect(releaseInfo('win32')).toBeUndefined();
  expect(releaseInfo('linux')).toBeUndefined();
});
