/**
 * `screen_ready`: how long a screen takes to show its data. PostHog adds the
 * country, so the same chart shows whether people far from our London API
 * wait longer. One event per navigation, sent through `track`. App screens
 * only (`isPrivatePath`): Vercel Speed Insights measures marketing and auth
 * pages.
 *
 * A screen is ready when React Query has had no request in flight for
 * `QUIET_MS`, after at least one request: the chain of API reads behind the
 * screen has settled. The event reports when the last request ended, not when
 * the quiet window ran out. A screen in `MARKED_SCREENS` keeps requests in
 * flight on purpose (the session screen polls while its sandbox wakes), so it
 * reports through `markScreenReady` instead.
 *
 * `navigation`: `load` counts from the browser's navigation start (HTML, JS,
 * auth and API reads). `route` counts from the in-app route change. A load
 * that redirects before it is ready (workspace home → its channel) stays a
 * `load` on the screen it lands on. A hidden tab ends the measurement without
 * an event: background tabs run timers late.
 *
 * `screen_stalled`: a screen whose requests never settle (still in flight at
 * `MAX_MS`, or when it is left after `STALLED_MS`). A separate event, so the
 * `screen_ready` charts only ever hold screens that showed their data. It adds
 * `in_flight`, the requests still running, and `token_wait_ms`: how long the
 * auth token read every API request waits on had been pending. A long token
 * wait means the requests never left the browser; none means they were sent,
 * and the API logs hold their time.
 */

import { isPrivatePath, routeTemplate } from './posthog-config';

export const QUIET_MS = 500;
export const MAX_MS = 60_000;
/** A screen left this long after it opened, still loading, sends `screen_stalled`. */
export const STALLED_MS = 10_000;
/** Route templates that report through `markScreenReady`, never the request settle. */
export const MARKED_SCREENS: ReadonlySet<string> = new Set(['/workspaces/:id/sessions/:id']);

export type ScreenReady = {
  /** The route template (`/workspaces/:id`): ids never leave the browser. */
  screen: string;
  duration_ms: number;
  navigation: 'load' | 'route';
  /** React Query fetches during the measurement. */
  fetches: number;
};

/** A screen that never showed its data: `duration_ms` is when it was given up. */
export type ScreenStalled = ScreenReady & { in_flight: number; token_wait_ms: number };

type ScreenEmit = {
  ready(event: ScreenReady): void;
  stalled(event: ScreenStalled): void;
};

export type ScreenClock = {
  now(): number;
  setTimeout(run: () => void, ms: number): unknown;
  clearTimeout(id: unknown): void;
};

type Measurement = {
  screen: string;
  start: number;
  navigation: ScreenReady['navigation'];
  fetches: number;
  inFlight: number;
  quietTimer: unknown;
  limitTimer: unknown;
};

export type ScreenTimer = ReturnType<typeof createScreenTimer>;

export function createScreenTimer(
  clock: ScreenClock,
  emit: ScreenEmit,
  /** How long the pending auth token read has waited, in ms; 0 when none is pending. */
  tokenWaitMs: () => number = () => 0,
) {
  let current: Measurement | null = null;
  let lastPath: string | null = null;
  let loadOpen = true;

  const stopQuiet = () => {
    if (current?.quietTimer != null) clock.clearTimeout(current.quietTimer);
    if (current) current.quietTimer = null;
  };

  /** Drops the current measurement and its timers; returns it. */
  const clear = () => {
    const done = current;
    stopQuiet();
    if (done?.limitTimer != null) clock.clearTimeout(done.limitTimer);
    current = null;
    return done;
  };

  const finish = (at: number) => {
    const done = clear();
    if (!done) return;
    if (done.navigation === 'load') loadOpen = false;
    const duration = Math.round(at - done.start);
    if (duration < 0 || duration > MAX_MS) return;
    emit.ready({ screen: done.screen, duration_ms: duration, navigation: done.navigation, fetches: done.fetches });
  };

  /** Requests still in flight at `at`, STALLED_MS or more after the screen opened. The session screen polls on purpose. */
  const stalls = (at: number) =>
    !!current && current.inFlight > 0 && !MARKED_SCREENS.has(current.screen) && at - current.start >= STALLED_MS;

  const stall = (at: number) => {
    const done = clear();
    if (!done) return;
    if (done.navigation === 'load') loadOpen = false;
    emit.stalled({
      screen: done.screen,
      duration_ms: Math.round(at - done.start),
      navigation: done.navigation,
      fetches: done.fetches,
      in_flight: done.inFlight,
      token_wait_ms: Math.round(tokenWaitMs()),
    });
  };

  const settle = () => {
    if (!current || MARKED_SCREENS.has(current.screen)) return;
    if (current.inFlight > 0 || current.fetches === 0 || current.quietTimer != null) return;
    const endedAt = clock.now();
    current.quietTimer = clock.setTimeout(() => finish(endedAt), QUIET_MS);
  };

  return {
    /** A route change, or the first route of the page. The same path twice is one navigation. */
    navigate(pathname: string, inFlight: number) {
      if (pathname === lastPath) return;
      lastPath = pathname;
      const now = clock.now();
      if (stalls(now)) stall(now);
      else clear();
      if (!isPrivatePath(pathname)) {
        loadOpen = false;
        return;
      }
      const navigation = loadOpen ? 'load' : 'route';
      const measurement: Measurement = {
        screen: routeTemplate(pathname),
        start: navigation === 'load' ? 0 : now,
        navigation,
        fetches: inFlight,
        inFlight,
        quietTimer: null,
        limitTimer: null,
      };
      const limit = measurement.start + MAX_MS;
      measurement.limitTimer = clock.setTimeout(() => {
        if (current === measurement && stalls(limit)) stall(limit);
      }, Math.max(0, limit - now));
      current = measurement;
      settle();
    },
    /** Every React Query cache change: `started` when a fetch began, `inFlight` after it. */
    queries(started: boolean, inFlight: number) {
      if (!current) return;
      if (started) current.fetches += 1;
      current.inFlight = inFlight;
      if (inFlight > 0) stopQuiet();
      else settle();
    },
    /** A marked screen shows its data. Ignored on any other screen. */
    mark(pathname: string, inFlight: number) {
      this.navigate(pathname, inFlight);
      if (current && MARKED_SCREENS.has(current.screen)) finish(clock.now());
    },
    /** The tab went to the background: drop the measurement, send nothing. */
    abandon() {
      clear();
      // A tab that was hidden has no honest load time left to report.
      loadOpen = false;
    },
  };
}

let shared: ScreenTimer | null = null;
let readInFlight: () => number = () => 0;

/** The page's one timer. `inFlight` reads React Query's fetch count (`ScreenTimingHost`). */
export function screenTimer(
  emit: ScreenEmit,
  inFlight?: () => number,
  tokenWaitMs?: () => number,
): ScreenTimer {
  if (inFlight) readInFlight = inFlight;
  shared ??= createScreenTimer(
    {
      now: () => performance.now(),
      setTimeout: (run, ms) => window.setTimeout(run, ms),
      clearTimeout: (id) => window.clearTimeout(id as number),
    },
    emit,
    tokenWaitMs,
  );
  return shared;
}

/** A marked screen (`MARKED_SCREENS`) calls this when its data is on screen. */
export function markScreenReady(): void {
  if (typeof window === 'undefined' || !shared) return;
  if (document.visibilityState === 'hidden') {
    shared.abandon();
    return;
  }
  shared.mark(window.location.pathname, readInFlight());
}
