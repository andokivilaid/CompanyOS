/**
 * Sends the app's JavaScript errors to error telemetry: Better Stack's
 * Sentry-compatible endpoint in the EU, where the web and desktop UI errors
 * already go. Pure: no React Native import. `index.ts` starts it.
 *
 * 1. Where from. Only a release build on Kortix cloud (`isCloudRelease`, the
 *    analytics rule). Any other build gets no reporter: nothing is hooked and
 *    nothing is sent.
 * 2. What it says. The error's type, its message without the parts that can hold
 *    personal data (`scrub`), the bundle positions of its stack, the app version
 *    and the OS. Never a user id, an IP address or a device name.
 * 3. Native crashes (Swift, Kotlin) are not covered: they need a native SDK.
 */
import { isAbortError, isRuntimeStartingError } from '@kortix/sdk';

import { isCloudRelease } from '../analytics/config';

/** The DSN of the production web app, in its two parts. Public: write-only, and in the kortix.com bundle. */
const INGEST_ORIGIN = 'https://s2871734.eu-central-1a.betterstackdata.com';
const DSN_USER = '6f4NMwjEPjvrsJ6Dbvba8fgr';

/** How the error reached us: past every handler, from a screen's render, or from a promise nobody caught. */
type Mechanism = 'uncaught' | 'render' | 'unhandled_rejection';

export interface BuildInfo {
  /** The API base the app talks to (`API_URL`). */
  backendUrl: string;
  /** `__DEV__`: a Metro development build. */
  dev: boolean;
  /** `ios` or `android`. */
  platform: string;
  osVersion: string;
  appVersion: string;
  /** A capture sink for a test. */
  origin?: string;
}

/** Resolves once the report left, or failed to. Never rejects. */
type Report = (error: unknown, mechanism: Mechanism, fatal?: boolean) => Promise<void>;

type GlobalHandler = (error: unknown, isFatal?: boolean) => void;

/** The React Native globals the hooks use. Neither exists on web. */
export interface ErrorHost {
  ErrorUtils?: {
    getGlobalHandler(): GlobalHandler;
    setGlobalHandler(handler: GlobalHandler): void;
  };
  HermesInternal?: {
    enablePromiseRejectionTracker?(options: {
      allRejections: boolean;
      onUnhandled(id: number, error: unknown): void;
    }): void;
  } | null;
}

/** How long a crash waits for its report. */
export const FATAL_REPORT_TIMEOUT_MS = 2_000;

/** An error in a loop sends one report, and one launch sends at most this many. */
export const MAX_REPORTS_PER_LAUNCH = 20;

/**
 * The message without what may identify a person: quoted text, links, file
 * paths, emails, ids and tokens. A quoted identifier (`Property 'x' doesn't
 * exist`) stays: it is ours, and names the defect.
 */
export function scrub(message: string): string {
  return (
    message
      // First, so the patterns below never run over a huge message.
      .slice(0, 2_000)
      // A quote the cut left open runs to the end.
      .replace(/"(?:\\[\s\S]|[^"\\])*(?:"|\\?$)|“[^”]*(?:”|$)|‘[^’]*(?:’|$)/g, '"…"')
      // Keeps `'x'` and `'Module.method'`, not `'report.pdf'`: a file extension is short.
      .replace(/(^|\W)'(?![\w$]+(?:\.[\w$]{6,})?')[^']*(?:'(?!\w)|$)/g, '$1"…"')
      // A path runs on to a later file extension: file names hold spaces.
      .replace(
        /(^|[\s(=:[<`])(?:[a-z][a-z0-9+.-]*:\/)?\/[^\s/]*\/\S*(?:.*\.\w{1,5}\b)?/gi,
        '$1<path>'
      )
      .replace(/[^\s@<>()]+@[^\s@<>()]+/g, '<email>')
      .replace(/\b(?=[\w-]*\d)[\w-]{20,}\b/g, '<id>')
      .slice(0, 500)
  );
}

/** A request that failed (offline, refused, cancelled, a session still starting): not a defect in the app. */
function isRequestFailure(error: unknown): boolean {
  if (isAbortError(error) || isRuntimeStartingError(error)) return true;
  if (!(error instanceof Error)) return false;
  if (error.name === 'ApiError' || 'status' in error) return true;
  return /network request (failed|timed out)|network connection was lost|fetch failed/i.test(
    error.message
  );
}

/**
 * Hermes release frames (`at name (address at <bundle path>:1:2345)`), oldest
 * call first as Sentry wants them. Without Hermes's own `InternalBytecode.js`,
 * whose positions are not in our bundle.
 */
function framesOf(stack: string | undefined) {
  return [
    ...(stack ?? '').matchAll(/^[ \t]*at (.+?) \((?!.*InternalBytecode\.js:).*:(\d+):(\d+)\)$/gm),
  ]
    .reverse()
    .map(([, name, line, column]) => ({
      function: name,
      // One bundle per app. Its path on the phone differs per install and says nothing.
      filename: 'app:///main.jsbundle',
      lineno: Number(line),
      colno: Number(column),
      in_app: true,
    }));
}

function exceptionOf(error: unknown) {
  if (!(error instanceof Error))
    return { type: 'Error', value: `A ${typeof error} was thrown`, frames: [] };
  // A request's message is the server's answer, which can hold workspace content.
  const value = isRequestFailure(error) ? 'A request failed' : scrub(String(error.message));
  return { type: error.name, value, frames: framesOf(error.stack) };
}

async function send(
  { type, value, frames }: ReturnType<typeof exceptionOf>,
  mechanism: Mechanism,
  fatal: boolean,
  options: BuildInfo
): Promise<void> {
  const eventId = crypto.randomUUID().replaceAll('-', '');
  const event = {
    event_id: eventId,
    timestamp: Date.now() / 1000,
    platform: 'javascript',
    level: fatal ? 'fatal' : 'error',
    // The name the web app reports under: the fix queue reads `prod` only.
    environment: 'prod',
    release: `kortix-mobile@${options.appVersion}`,
    tags: { surface: 'mobile', platform: options.platform, app_version: options.appVersion },
    contexts: { os: { name: options.platform, version: options.osVersion } },
    // The server must not store the phone's address.
    sdk: { name: 'kortix.mobile', version: options.appVersion, settings: { infer_ip: 'never' } },
    exception: {
      values: [
        { type, value, mechanism: { type: mechanism, handled: false }, stacktrace: { frames } },
      ],
    },
  };
  await fetch(
    `${options.origin ?? INGEST_ORIGIN}/api/1/envelope/?sentry_version=7&sentry_key=${DSN_USER}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/x-sentry-envelope' },
      body: [{ event_id: eventId }, { type: 'event' }, event]
        .map((part) => JSON.stringify(part))
        .join('\n'),
    }
  );
}

function createReporter(options: BuildInfo): Report {
  const sent = new Map<string, Promise<void>>();

  // Telemetry must never take a feature down with it: every failure ends here.
  return async (error, mechanism, fatal = false) => {
    try {
      if (mechanism === 'unhandled_rejection' && isRequestFailure(error)) return;
      const exception = exceptionOf(error);
      const signature = `${exception.type}: ${exception.value} ${exception.frames.at(-1)?.colno}`;
      let report = sent.get(signature);
      if (!report) {
        // The cap never drops a crash: it ends the launch.
        if (sent.size >= MAX_REPORTS_PER_LAUNCH && !fatal) return;
        report = send(exception, mechanism, fatal, options);
        sent.set(signature, report);
      }
      // A repeat waits for the first report too, or a crash in a loop ends the app before it left.
      await report;
    } catch {}
  };
}

/**
 * Hooks the two places a JavaScript error ends in a release build, and returns
 * the reporter; null when this build must not report. A render error reaches
 * neither hook: the route's error boundary catches it and reports it itself.
 */
export function startErrorReporting(host: ErrorHost, build: BuildInfo): Report | null {
  if (!isCloudRelease(build)) return null;
  const report = createReporter(build);

  const next = host.ErrorUtils?.getGlobalHandler();
  host.ErrorUtils?.setGlobalHandler((error, isFatal) => {
    const sent = report(error, 'uncaught', isFatal);
    if (!isFatal) {
      next?.(error, isFatal);
      return;
    }
    // React Native's handler ends the app, so the report leaves first.
    const timeout = new Promise<void>((resolve) => setTimeout(resolve, FATAL_REPORT_TIMEOUT_MS));
    void Promise.race([sent, timeout]).then(() => next?.(error, isFatal));
  });

  // React Native tracks unhandled rejections in dev builds only.
  host.HermesInternal?.enablePromiseRejectionTracker?.({
    allRejections: true,
    onUnhandled: (_id, error) => void report(error, 'unhandled_rejection'),
  });
  return report;
}
