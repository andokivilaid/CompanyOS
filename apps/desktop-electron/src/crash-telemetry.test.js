const { test, expect } = require('bun:test');
const { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { setupCrashTelemetry } = require('./crash-telemetry');

test('reports sanitized renderer failure with release and writes a private local log', () => {
  const dir = mkdtempSync(join(tmpdir(), 'desktop-crash-'));
  const events = [];
  let options;
  try {
    const report = setupCrashTelemetry({
      app: { getPath: () => dir, getVersion: () => '1.2.3' },
      channel: 'stable',
      dsn: 'https://public@example.test/1',
      sentry: { init: (value) => { options = value; }, captureException: (error) => events.push(error) },
    });
    report('renderer', 'crashed (exit 1)');
    expect(options.release).toBe('kortix-desktop@1.2.3');
    expect(options.sendDefaultPii).toBe(false);
    // An exit code means another thing on each system.
    expect(options.initialScope).toEqual({ tags: { platform: process.platform, arch: process.arch } });
    expect(options.integrations([{ name: 'SentryMinidump' }, { name: 'OnUncaughtException' }, { name: 'NormalizePaths' }, { name: 'FunctionToString' }])).toEqual([{ name: 'NormalizePaths' }, { name: 'FunctionToString' }]);
    expect(events[0].message).toBe('desktop renderer: crashed (exit 1)');
    expect(readFileSync(join(dir, 'crashes.log'), 'utf8')).toContain('1.2.3 desktop renderer: crashed (exit 1)');
    expect(setupCrashTelemetry({ app: {}, dsn: '' })).toBeNull();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

/**
 * What the error tracker gets when `source`, a file of the app, throws. It runs in a real
 * Node process: the reporter reads V8's call sites, which Bun does not have.
 */
function reportUncaught(source) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'desktop-crash-')));
  const main = join(dir, 'app', 'main.js');
  try {
    mkdirSync(join(dir, 'app'));
    mkdirSync(join(dir, 'app-private'));
    writeFileSync(main, source);
    writeFileSync(join(dir, 'app-private', 'ada.js'), 'module.exports = (run) => run();');
    const { stdout, stderr } = spawnSync('node', ['-e', `
      const { setupCrashTelemetry } = require('./crash-telemetry');
      setupCrashTelemetry({
        app: { getAppPath: () => ${JSON.stringify(join(dir, 'app'))}, getPath: () => ${JSON.stringify(dir)}, getVersion: () => '1.2.3' },
        channel: 'stable',
        dsn: 'https://public@example.test/1',
        sentry: { init() {}, captureException: ({ message, stack }) => require('node:fs').writeSync(1, JSON.stringify({ message, stack })) },
      });
      setTimeout(() => require(${JSON.stringify(main)}), 0);
    `], { cwd: __dirname, encoding: 'utf8' });
    return { ...JSON.parse(stdout), stderr };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('an uncaught main-process error is reported with its code and where it was thrown', () => {
  const event = reportUncaught(`function openLogs() {\n  require('node:fs').readFileSync('/home/ada/plan.txt');\n}\nopenLogs();`);
  expect(event.message).toBe('desktop main: Error ENOENT');
  const [title, ...frames] = event.stack.split('\n');
  expect(title).toBe('Error: desktop main: Error ENOENT');
  expect(frames[0]).toMatch(/^    at \w+ \(node:fs:\d+:\d+\)$/);
  expect(frames).toContain('    at openLogs (app:///main.js:2:22)');
  expect(event.stack).not.toContain('ada');
  // The crash dialog on the user's own screen still shows the full text.
  expect(event.stderr).toContain("Error: ENOENT: no such file or directory, open '/home/ada/plan.txt'\n    at ");
});

// The text quotes stack lines, one of them a perfect line of the app's own file.
test.each([
  ['as thrown', ''],
  ['replaced after the throw', "error.message = 'other';"],
  ['cut to its first line after the throw', "error.message = error.message.split('\\n')[0];"],
  ['emptied after the throw', "error.message = '';"],
])('the report never carries the text of the error, %s', (_case, change) => {
  const event = reportUncaught(`const error = new Error(['agent failed for ada:',
  '    at ada (' + __filename + ':1:1)', '    at ada (node:fs:1:1)', '    at /home/ada/plan.js:1:1'].join('\\n'));
error.code = 'no /home/ada';
${change}
throw error;`);
  expect(event.message).toBe('desktop main: Error');
  expect(event.stack).toMatch(/^Error: desktop main: Error\n    at <anonymous> \(app:\/\/\/main\.js:1:15\)\n    at /);
  expect(event.stack).not.toContain('ada');
});

test('files outside the app and functions named after data are not named', () => {
  const event = reportUncaught(`const open = { ['/home/ada/plan']: () => { throw new Error('x'); } };
require('../app-private/ada.js')(() => open['/home/ada/plan']());`);
  expect(event.stack).toMatch(/^Error: desktop main: Error\n    at \S+ \(app:\/\/\/main\.js:1:50\)\n    at <anonymous> \(app:\/\/\/main\.js:2:/);
  expect(event.stack).not.toContain('ada');
});

// The reporter's own frames would point at the wrong file.
test.each([
  ['a failed async file read', "require('node:fs').readFile('/home/ada/plan.txt', (error) => { throw error; });"],
  ['a stack that something already read', "const error = new Error('x'); void error.stack; throw error;"],
])('an error without frames is reported without frames: %s', (_case, source) => {
  expect(reportUncaught(source).stack).not.toContain(' at ');
});

test.each(["'a string'", 'undefined', 'null'])('a thrown %s that is no error still reports', (thrown) => {
  expect(reportUncaught(`throw ${thrown};`).message).toBe('desktop main: uncaught exception');
});

// The terminal or app that started Kortix can go away first. A real process: only
// a real closed pipe raises EPIPE. Node swallows the first failed write, not the next.
test('the app keeps running when nothing reads its output any more', async () => {
  const child = spawn('node', ['-e', `
    require('./crash-telemetry').ignoreClosedOutput();
    process.stdin.once('data', () => {
      setInterval(() => { console.log('out'); console.warn('err'); }, 5);
      setTimeout(() => process.exit(0), 100);
    });
    console.log('ready');
  `], { cwd: __dirname });
  await once(child.stdout, 'data');
  child.stdout.destroy();
  child.stderr.destroy();
  child.stdin.write('go');
  const [code] = await once(child, 'exit');
  expect(code).toBe(0);
});

// The error triage reads environment `prod`, the name the web app reports.
test.each([
  ['stable', 'prod'],
  ['staging', 'staging'],
  ['dev', 'dev'],
  [undefined, 'dev'], // `electron .` and a local `pnpm pack`: no baked channel
])('a build on channel %p reports environment %p', (channel, environment) => {
  let options;
  setupCrashTelemetry({
    app: { getPath: () => tmpdir(), getVersion: () => '1.2.3' },
    channel,
    dsn: 'https://public@example.test/1',
    sentry: { init: (value) => { options = value; } },
  });
  expect(options.environment).toBe(environment);
});

test('packaging stops without a DSN, and electron-builder.yml bakes one', () => {
  const requireCrashDsn = require('../scripts/require-crash-dsn');
  const build = (metadata) => () => requireCrashDsn({ packager: { info: { metadata } } });
  expect(build({})).toThrow('kortixDesktopSentryDsn');
  expect(build({ kortixDesktopSentryDsn: '' })).toThrow('kortixDesktopSentryDsn');

  const config = Bun.YAML.parse(readFileSync(join(__dirname, '../electron-builder.yml'), 'utf8'));
  expect(require.resolve(join(__dirname, '..', config.beforePack))).toBe(require.resolve('../scripts/require-crash-dsn'));
  expect(build(config.extraMetadata)).not.toThrow();
});
