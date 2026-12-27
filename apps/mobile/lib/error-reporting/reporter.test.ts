/** What an error report sends, byte for byte, to a local capture sink. */
import { afterAll, beforeEach, describe, expect, jest, test } from 'bun:test';

import { ApiError } from '@kortix/sdk';

import {
  type BuildInfo,
  type ErrorHost,
  FATAL_REPORT_TIMEOUT_MS,
  MAX_REPORTS_PER_LAUNCH,
  scrub,
  startErrorReporting,
} from './reporter';

interface Sent {
  url: URL;
  event: {
    level: string;
    environment: string;
    release: string;
    tags: Record<string, string>;
    user?: unknown;
    sdk: { settings: { infer_ip: string } };
    exception: {
      values: {
        type: string;
        value: string;
        mechanism: { type: string; handled: boolean };
        stacktrace: {
          frames: {
            function: string;
            filename: string;
            lineno: number;
            colno: number;
            in_app: boolean;
          }[];
        };
      }[];
    };
  };
}

let sent: Sent[] = [];
let raw = '';
/** Set: the sink holds its answer until this settles. */
let answer: Promise<void> = Promise.resolve();
const server = Bun.serve({
  port: 0,
  async fetch(request) {
    raw += await request.text();
    const lines = raw.trimEnd().split('\n');
    sent.push({ url: new URL(request.url), event: JSON.parse(lines[lines.length - 1]) });
    raw += '\n';
    await answer;
    return Response.json({});
  },
});
afterAll(() => server.stop(true));

const RELEASE: BuildInfo = {
  backendUrl: 'https://api.kortix.com/v1',
  dev: false,
  platform: 'android',
  osVersion: '35',
  appVersion: '1.6.129',
  origin: `http://127.0.0.1:${server.port}`,
};

/** The globals of a Hermes release build, and what reaches React Native's own handler. */
function newHost() {
  const passedOn: { error: unknown; isFatal?: boolean }[] = [];
  let rejection: ((id: number, error: unknown) => void) | undefined;
  let handler = (error: unknown, isFatal?: boolean): void => void passedOn.push({ error, isFatal });
  const host = {
    ErrorUtils: {
      getGlobalHandler: () => handler,
      setGlobalHandler: (next: typeof handler) => void (handler = next),
    },
    HermesInternal: {
      enablePromiseRejectionTracker: (options: { onUnhandled: typeof rejection }) =>
        void (rejection = options.onUnhandled),
    },
  } satisfies ErrorHost;
  return {
    host,
    passedOn,
    throwGlobal: (error: unknown, isFatal: boolean) => handler(error, isFatal),
    reject: (error: unknown) => rejection?.(0, error),
    tracksRejections: () => rejection !== undefined,
  };
}

async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !condition(); i++) await Bun.sleep(5);
  expect(condition()).toBe(true);
}

/** Time for a report that must not exist to arrive. */
const settle = () => Bun.sleep(30);

function hermesError(message: string): Error {
  const error = new TypeError(message);
  error.stack = [
    `TypeError: ${message}`,
    '    at onPress (address at /data/user/0/com.kortix.application/files/index.android.bundle:1:2345)',
    '    at apply (native)',
    '    at tryCallOne (address at InternalBytecode.js:1:1180)',
    '    at anonymous (address at /data/user/0/com.kortix.application/files/index.android.bundle:1:99)',
  ].join('\n');
  return error;
}

beforeEach(() => {
  sent = [];
  raw = '';
  answer = Promise.resolve();
});

describe('a release build on Kortix cloud reports', () => {
  test('a crash: the event carries the app version, and the app ends only after it left', async () => {
    const app = newHost();
    let release = () => {};
    answer = new Promise((resolve) => (release = resolve));
    startErrorReporting(app.host, RELEASE);
    const error = hermesError("Cannot read property 'commands' of null");
    app.throwGlobal(error, true);

    await until(() => sent.length === 1);
    expect(app.passedOn).toEqual([]);
    release();
    await until(() => app.passedOn.length === 1);
    expect(app.passedOn[0]).toEqual({ error, isFatal: true });

    const [{ url, event }] = sent;
    expect(url.pathname).toBe('/api/1/envelope/');
    expect(url.searchParams.get('sentry_key')).toBeTruthy();
    expect(event).toMatchObject({
      level: 'fatal',
      environment: 'prod',
      release: 'kortix-mobile@1.6.129',
      tags: { surface: 'mobile', platform: 'android', app_version: '1.6.129' },
    });
    expect(event.exception.values).toEqual([
      {
        type: 'TypeError',
        value: "Cannot read property 'commands' of null",
        mechanism: { type: 'uncaught', handled: false },
        stacktrace: {
          frames: [
            {
              function: 'anonymous',
              filename: 'app:///main.jsbundle',
              lineno: 1,
              colno: 99,
              in_app: true,
            },
            {
              function: 'onPress',
              filename: 'app:///main.jsbundle',
              lineno: 1,
              colno: 2345,
              in_app: true,
            },
          ],
        },
      },
    ]);
  });

  test('a crash that repeats: the app still ends only after the report left', async () => {
    const app = newHost();
    let release = () => {};
    answer = new Promise((resolve) => (release = resolve));
    startErrorReporting(app.host, RELEASE);
    app.throwGlobal(hermesError('every frame'), true);
    app.throwGlobal(hermesError('every frame'), true);

    await until(() => sent.length === 1);
    await settle();
    expect(app.passedOn).toEqual([]);
    release();
    await until(() => app.passedOn.length === 2);
    expect(sent).toHaveLength(1);
  });

  test('a crash with no answer from the endpoint still ends the app', async () => {
    const app = newHost();
    answer = new Promise(() => {});
    startErrorReporting(app.host, RELEASE);
    jest.useFakeTimers();
    try {
      app.throwGlobal(new Error('stuck'), true);
      jest.advanceTimersByTime(FATAL_REPORT_TIMEOUT_MS);
    } finally {
      jest.useRealTimers();
    }
    await until(() => app.passedOn.length === 1);
  });

  test('a crash while offline still ends the app', async () => {
    const app = newHost();
    startErrorReporting(app.host, { ...RELEASE, origin: 'http://127.0.0.1:1' });
    app.throwGlobal(new Error('offline'), true);
    await until(() => app.passedOn.length === 1);
    expect(sent).toEqual([]);
  });

  test('an error that does not end the app is passed on at once', async () => {
    const app = newHost();
    startErrorReporting(app.host, RELEASE);
    app.throwGlobal(new Error('soft'), false);
    expect(app.passedOn).toHaveLength(1);
    await until(() => sent.length === 1);
    expect(sent[0].event.level).toBe('error');
  });

  test('a promise nobody caught, unless it is a request that failed', async () => {
    const app = newHost();
    startErrorReporting(app.host, RELEASE);
    app.reject(new ApiError('No access to Secret Project', { status: 403 }));
    app.reject(new ApiError('Request timed out', { code: 'TIMEOUT' }));
    app.reject(new TypeError('Network request failed'));
    app.reject(new Error('fetch failed: The Internet connection appears to be offline.'));
    app.reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    app.reject(new Error('Server URL not ready — sandbox is still loading'));
    app.reject(hermesError('undefined is not a function'));

    await until(() => sent.length === 1);
    await settle();
    expect(sent.map(({ event }) => event.exception.values[0])).toMatchObject([
      { value: 'undefined is not a function', mechanism: { type: 'unhandled_rejection' } },
    ]);
  });

  test('one report per error, and a bounded number per launch', async () => {
    const report = startErrorReporting(newHost().host, RELEASE);
    await report?.(new Error('same'), 'render');
    await report?.(new Error('same'), 'render');
    expect(sent).toHaveLength(1);
    for (let i = 0; i < MAX_REPORTS_PER_LAUNCH * 2; i++)
      await report?.(new Error(`other ${i}`), 'render');
    expect(sent).toHaveLength(MAX_REPORTS_PER_LAUNCH);
    await report?.(new Error('the crash after them'), 'uncaught', true);
    expect(sent.at(-1)?.event.level).toBe('fatal');
  });

  test('nothing personal leaves the phone', async () => {
    const report = startErrorReporting(newHost().host, RELEASE);
    await report?.(
      new Error('Could not open "Acme salaries.pdf" for jane.doe@example.com'),
      'render'
    );
    await report?.(new ApiError('No access to Secret Project', { status: 403 }), 'render');
    await report?.('typed by a person', 'uncaught');
    await report?.(hermesError('undefined is not a function'), 'uncaught');

    expect(sent.map(({ event }) => event.exception.values[0].value)).toEqual([
      'Could not open "…" for <email>',
      'A request failed',
      'A string was thrown',
      'undefined is not a function',
    ]);
    for (const secret of ['Acme', 'jane', 'Secret Project', 'typed by', '/data/user'])
      expect(raw).not.toContain(secret);
    for (const { event } of sent) {
      expect(event.user).toBeUndefined();
      expect(event.sdk.settings.infer_ip).toBe('never');
    }
  });
});

describe('every other build sends nothing and hooks nothing', () => {
  test.each([
    ['a local dev build, even against the production API', { dev: true }],
    ['a self-hosted instance', { backendUrl: 'https://kortix.example.com/v1' }],
    ['a local API', { backendUrl: 'http://192.168.1.20:8008/v1' }],
    ['the dev API', { backendUrl: 'https://dev-api.kortix.com/v1' }],
    ['a look-alike host', { backendUrl: 'https://api.kortix.com.evil.test/v1' }],
  ])('%s', async (_name, build) => {
    const app = newHost();
    expect(startErrorReporting(app.host, { ...RELEASE, ...build })).toBeNull();
    expect(app.tracksRejections()).toBe(false);
    app.throwGlobal(new Error('crash'), true);
    expect(app.passedOn).toHaveLength(1);
    await settle();
    expect(sent).toEqual([]);
  });
});

describe('scrub', () => {
  test.each([
    [
      "Property 'useWorkspaceSettingsNavigation' doesn't exist",
      "Property 'useWorkspaceSettingsNavigation' doesn't exist",
    ],
    ['GET https://api.kortix.com/v1/projects/42?token=abc failed', 'GET <path> failed'],
    ['no row 3f2a77c1-9d1e-4b7e-8a53-0d7c5b1e9f10', 'no row <id>'],
    ['bad key kortix_pat_a1b2c3d4e5f6a7b8c9', 'bad key <id>'],
    ['file:///data/x/Acme salaries.pdf is gone', '<path> is gone'],
    ['The file “Acme salaries.pdf” couldn’t be opened', 'The file "…" couldn’t be opened'],
    ["File '/data/user/0/app/Acme salaries.pdf' isn't readable", 'File "…" isn\'t readable'],
    ["open 'Jane Doe.docx' failed", 'open "…" failed'],
    ['no such file: /var/mobile/Documents/Jane Doe.docx (2)', 'no such file: <path> (2)'],
    [`Unhandled ${JSON.stringify({ message: 'No "Jane Doe" here' })}`, 'Unhandled {"…":"…"}'],
    [`Bad token "${'Jane Doe '.repeat(500)}"`, 'Bad token "…"'],
    ["Cannot open 'Acme salaries", 'Cannot open "…"'],
    ['[/var/mobile/Jane Doe.pdf]', '[<path>]'],
    ["File 'salaries.pdf' is empty", 'File "…" is empty'],
    [
      "Call to function 'ExpoFileSystem.readAsStringAsync' has been rejected",
      "Call to function 'ExpoFileSystem.readAsStringAsync' has been rejected",
    ],
    [
      "Cannot read property 'a' of null, can't read 'b'",
      "Cannot read property 'a' of null, can't read 'b'",
    ],
    ['either/or n/a 1/2 / 3', 'either/or n/a 1/2 / 3'],
  ])('%s', (message, expected) => {
    expect(scrub(message)).toBe(expected);
  });

  test('cuts a long message', () => {
    expect(scrub('a '.repeat(1000))).toHaveLength(500);
  });
});
