// electron-builder `beforePack` hook: a build without a crash reporter DSN fails.
// The reporter switches itself off on an empty DSN (src/crash-telemetry.js), so
// nothing else would tell that a release ships without it.
module.exports = function requireCrashDsn({ packager }) {
  if (!URL.canParse(packager.info.metadata.kortixDesktopSentryDsn)) {
    throw new Error('kortixDesktopSentryDsn is missing or invalid: set extraMetadata.kortixDesktopSentryDsn in electron-builder.yml');
  }
};
