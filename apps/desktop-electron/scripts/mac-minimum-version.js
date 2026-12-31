// electron-builder `afterPack` hook: `latest-mac.yml` names the oldest macOS the app starts on, so
// the updater of a Mac below it keeps the version it has. electron-builder writes no such line.
// The updater compares Darwin versions: macOS 13 (`mac.minimumSystemVersion`) is Darwin 22.
module.exports = function macMinimumVersion({ electronPlatformName, packager }) {
  if (electronPlatformName !== 'darwin') return;
  packager.platformSpecificBuildOptions.releaseInfo = { minimumSystemVersion: '22.0.0' };
};
