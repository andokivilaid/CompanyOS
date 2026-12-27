// Fail-closed production signing check for deploy-prod build-desktop.
// Runs before electron-builder on each runner OS and exits non-zero when the
// platform's signing or notarization material is missing.
const [platform = ''] = process.argv.slice(2);
const present = (...names) => names.every((name) => (process.env[name] ?? '') !== '');
const missing = [];

if (platform === 'macOS') {
  if (!present('APPLE_CERTIFICATE', 'APPLE_CERTIFICATE_PASSWORD')) {
    missing.push('APPLE_CERTIFICATE and APPLE_CERTIFICATE_PASSWORD');
  }
  const apiKey = present('APPLE_API_KEY_P8', 'APPLE_API_KEY_ID', 'APPLE_API_ISSUER');
  const appleId = present('APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID');
  if (!apiKey && !appleId) {
    missing.push(
      'notarization credentials (APPLE_API_KEY_P8/APPLE_API_KEY_ID/APPLE_API_ISSUER or APPLE_ID/APPLE_APP_SPECIFIC_PASSWORD/APPLE_TEAM_ID)',
    );
  }
} else if (platform === 'Windows') {
  const azure = present(
    'AZURE_SIGNING_TENANT_ID',
    'AZURE_SIGNING_CLIENT_ID',
    'AZURE_SIGNING_CLIENT_SECRET',
    'AZURE_SIGNING_ENDPOINT',
    'AZURE_SIGNING_ACCOUNT',
    'AZURE_SIGNING_PROFILE',
  );
  const certificate = present('WINDOWS_CERTIFICATE', 'WINDOWS_CERTIFICATE_PASSWORD');
  if (!azure && !certificate) {
    missing.push(
      'Azure Artifact Signing (AZURE_SIGNING_*) or WINDOWS_CERTIFICATE and WINDOWS_CERTIFICATE_PASSWORD',
    );
  }
} else if (platform !== 'Linux') {
  missing.push('a supported runner OS (macOS, Windows or Linux)');
}

if (missing.length > 0) {
  console.error(
    `::error::Production ${platform || 'unknown'} signing is not configured: missing ${missing.join('; ')}. Refusing to build an unsigned installer.`,
  );
  process.exit(1);
}
console.log(`${platform}: production signing configuration is complete.`);
