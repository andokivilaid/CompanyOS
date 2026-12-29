const fs = require('node:fs');
const path = require('node:path');

// Where an error was thrown, in Node and in the app's own files. Read from V8's call sites,
// never from the stack text: that quotes the message, which can hold a user path or a line
// that looks like a frame. V8 gives no call sites once the stack was read: Node reads it when
// it closes a broken stream. The report then has the code and no frames.
function framesOf(error, appPath) {
  const root = appPath + path.sep;
  const { prepareStackTrace } = Error;
  let sites = [];
  Error.prepareStackTrace = (thrown, callSites) => {
    sites = callSites;
    return [thrown, ...callSites].join('\n    at '); // V8's own text, for the crash dialog
  };
  try { void error?.stack; } finally { Error.prepareStackTrace = prepareStackTrace; }
  return sites.flatMap((site) => {
    const file = site.getFileName() ?? '';
    if (!file.startsWith(root) && !file.startsWith('node:')) return [];
    // A function can be named after data, for example a path used as an object key.
    const name = /^[\w$.<>#]+$/.exec(site.getFunctionName() ?? '')?.[0] ?? '<anonymous>';
    return `    at ${name} (${file.replace(root, 'app:///')}:${site.getLineNumber()}:${site.getColumnNumber()})`;
  }).join('\n');
}

// The Sentry-compatible DSN is public (not a credential). Package it for installed
// apps, which do not inherit the build runner's environment.
function setupCrashTelemetry({ app, channel, dsn, sentry }) {
  if (!dsn) return null;
  sentry ||= require('@sentry/electron/main');
  const log = path.join(app.getPath('userData'), 'crashes.log');
  sentry.init({
    dsn,
    release: `kortix-desktop@${app.getVersion()}`,
    // The names the web app reports. A local build has no baked channel.
    environment: channel === 'stable' ? 'prod' : channel || 'dev',
    sendDefaultPii: false,
    // The integrations that name the system are off (below), and an exit code depends on it.
    initialScope: { tags: { platform: process.platform, arch: process.arch } },
    // Do not upload native minidumps, screenshots, breadcrumbs or user paths:
    // NormalizePaths strips the install path (a user name on Windows) from stack frames.
    integrations: (defaults) => defaults.filter(({ name }) => ['FunctionToString', 'LinkedErrors', 'NormalizePaths'].includes(name)),
  });
  function report(kind, detail, frames) {
    const message = `desktop ${kind}: ${detail}`;
    try {
      fs.appendFileSync(log, `${new Date().toISOString()} ${app.getVersion()} ${message}\n`, { mode: 0o600 });
    } catch { /* telemetry must never prevent crash recovery */ }
    const crash = new Error(message);
    if (frames !== undefined) crash.stack = `Error: ${message}\n${frames}`;
    sentry.captureException(crash);
  }
  process.on('uncaughtExceptionMonitor', (error) => {
    // The name, the code and the frames say what failed. The text stays out: it can hold a user path.
    const label = [error?.name, error?.code].filter((part) => typeof part === 'string' && /^\w+$/.test(part));
    report('main', label.join(' ') || 'uncaught exception', framesOf(error, app.getAppPath()));
  });
  return report;
}

// The terminal or app that started Kortix can be gone. Without a listener, console
// writes then raise an uncaught EPIPE, and Electron shows a crash dialog.
function ignoreClosedOutput() {
  for (const stream of [process.stdout, process.stderr]) stream.on('error', () => {});
}

module.exports = { ignoreClosedOutput, setupCrashTelemetry };
