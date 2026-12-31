/**
 * The next step of the session-open loop (`ProjectScreen.ensureAndOpen`),
 * decided from one `POST /start` answer. Pure, with no React Native imports,
 * so `bun test` can run it.
 *
 * Same rules as `@kortix/sdk`'s `shouldPollSessionStart` and
 * `shouldRetrySessionStart` on web: a terminal stage or a client error stops
 * at once; a transient failure polls again, up to
 * `MAX_START_REQUEST_FAILURES` in a row, then stops with ONE visible error.
 */
import type { SessionStartResult } from '@kortix/sdk';

import { requestIssue, startIssue, type SessionConnectError, type SessionIssue } from './session-issue';

/** What the loop reports when it stops: the issue the reader sees, and the raw cause for the log. */
export type ConnectFailure = SessionConnectError;

export type ConnectStep =
  /** Not ready yet: wait, then call `/start` again. */
  | { kind: 'poll' }
  /** The sandbox is active: probe its health and open the chat when ready. */
  | { kind: 'open' }
  /** Stop the loop and show this failure. */
  | { kind: 'fail'; failure: ConnectFailure };

/** Failed `/start` requests in a row before the loop gives up. */
export const MAX_START_REQUEST_FAILURES = 3;

/** How long a resumable hibernated `stopped` sandbox may keep polling `/start` before failing. */
export const STOPPED_RESUME_WAIT_MS = 90_000;

type StartAnswer = Pick<SessionStartResult, 'stage' | 'retriable' | 'failure' | 'reason'> & {
  sandbox: { status: string; external_id: string | null } | null;
};

export function connectStepFromStart(start: StartAnswer): ConnectStep {
  // The provider removed the box and no in-place recovery answered (KRTX-2419).
  if (start.reason === 'runtime_identity_unavailable') {
    return fail('lost', start.failure?.message);
  }
  if (start.stage === 'failed' || start.sandbox?.status === 'error') {
    return fail(startIssue(start.failure), start.failure?.message);
  }
  if (start.sandbox?.status === 'active' && start.sandbox.external_id) {
    return { kind: 'open' };
  }
  // A hibernated sandbox that is resuming reports `stage: 'stopped'` with
  // `retriable: true`: let the connect loop retry within STOPPED_RESUME_WAIT_MS
  // instead of failing immediately on the first answer.
  if (start.stage === 'stopped' && start.retriable === true) {
    return { kind: 'poll' };
  }
  if (start.stage === 'stopped' || start.retriable === false) {
    return fail('stopped', start.failure?.message);
  }
  return { kind: 'poll' };
}

/**
 * `consecutiveFailures` counts this failure: 1 on the first failed request.
 */
export function connectStepFromRequestError(
  error: unknown,
  consecutiveFailures: number,
): ConnectStep {
  const status = statusOf(error);
  const terminal = status !== null && status >= 400 && status < 500 && status !== 408 && status !== 429;
  if (!terminal && consecutiveFailures < MAX_START_REQUEST_FAILURES) return { kind: 'poll' };

  const message = error instanceof Error && error.message ? error.message : null;
  // No HTTP status: the request never reached the API (DNS, refused, offline).
  if (status === null) {
    return fail('offline', message ?? undefined);
  }
  return fail(requestIssue(status), message ?? `Request failed (${status})`);
}

function statusOf(error: unknown): number | null {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === 'number' ? status : null;
}

function fail(issue: SessionIssue, detail?: string): ConnectStep {
  return { kind: 'fail', failure: detail ? { issue, detail } : { issue } };
}

/** Maximum cooldown pause respected from `failure.evidence.next_retry_at`. */
const MAX_RETRY_COOLDOWN_MS = 60_000;

/**
 * The wait before `/start` poll `attempt + 1` while the runtime is not ready
 * (COR-185): 300 ms after the first answer, 700 ms after the second, then
 * 1.5 s. When the server names a cooldown retry time
 * (`failure.evidence.next_retry_at`), honor it (clamped to `[base, 60s]`) so
 * the client does not hammer `/start` before the server will re-attempt.
 */
export function startPollDelayMs(
  attempt: number,
  start?: Pick<SessionStartResult, 'failure'> | null,
  now: number = Date.now(),
): number {
  const base = attempt <= 1 ? 300 : attempt === 2 ? 700 : 1_500;
  const nextRetryAt = start?.failure?.evidence?.next_retry_at;
  if (nextRetryAt) {
    const atMs = Date.parse(nextRetryAt);
    if (Number.isFinite(atMs)) {
      return Math.max(base, Math.min(atMs - now + 1_000, MAX_RETRY_COOLDOWN_MS));
    }
  }
  return base;
}

/**
 * Fingerprint of observable wake progress in a `/start` answer. When this key
 * changes between polls, the sandbox moved forward (stage, boot phase, image
 * step, sandbox status, or provider/runtime observation) so the connect loop
 * extends its wall-clock deadline instead of timing out a healthy slow boot.
 */
export function wakeProgressKey(
  start: Pick<SessionStartResult, 'stage' | 'action' | 'reason' | 'boot' | 'sandbox' | 'observation'>,
): string {
  const runtimeObs = start.observation?.runtime as { boot_phase?: string | null; status?: string | null } | undefined;
  return [
    start.stage ?? '',
    start.action ?? '',
    start.reason ?? '',
    start.boot?.phase ?? '',
    start.boot?.since ?? '',
    start.boot?.image?.state ?? '',
    start.boot?.image?.since ?? '',
    start.sandbox?.status ?? '',
    start.sandbox?.external_id ?? '',
    start.observation?.provider?.status ?? '',
    runtimeObs?.boot_phase ?? '',
    runtimeObs?.status ?? '',
  ].join('|');
}

/**
 * Whether `ensureAndOpen` must await `GET <sandbox>/kortix/health` before it
 * opens the thread (COR-185). `/start` answering `stage: 'ready'` with the
 * runtime's root session already proves the runtime is up, so the thread opens at once
 * and the probe runs in the background (it still keeps the proxy route warm).
 * Any other answer waits for the probe: it reports `boot_error`.
 */
export function shouldAwaitHealthProbe(start: {
  stage: string;
  runtime_session_id?: string | null;
}): boolean {
  return !(start.stage === 'ready' && Boolean(start.runtime_session_id));
}

/** The sandbox image step of a provisioning `/start` answer (`boot.image`). */
export type SessionImageStep = NonNullable<NonNullable<SessionStartResult['boot']>['image']>;

/**
 * What the connecting screen says the session waits on: `/start`'s
 * `boot.image` while the box provisions, else null. The rule `@kortix/sdk`'s
 * `useSession().bootImage` follows on web: a ready answer, any other boot
 * phase, and an API without the field read null.
 */
export function sessionImageStep(
  start: Pick<SessionStartResult, 'stage' | 'boot'>,
): SessionImageStep | null {
  if (start.stage === 'ready' || start.boot?.phase !== 'provisioning') return null;
  return start.boot.image ?? null;
}

/**
 * How long `ensureAndOpen` waits for the session before it fails it. A first
 * image build takes minutes, and real wake progress (`runtimeWakeProgressAt`)
 * proves the server is advancing, so either moves the deadline forward to
 * `MAX_START_WAIT_MS` after that observation: the loop gives up only when
 * nothing moved for that long. A failed build still ends the loop at once
 * (`stage: failed`).
 */
export const MAX_START_WAIT_MS = 4 * 60_000;

export function startWaitDeadline(
  deadline: number,
  now: number,
  image: SessionImageStep | null,
  runtimeWakeProgressAt?: number | null,
): number {
  let next = image ? Math.max(deadline, now + MAX_START_WAIT_MS) : deadline;
  if (typeof runtimeWakeProgressAt === 'number' && Number.isFinite(runtimeWakeProgressAt)) {
    next = Math.max(next, runtimeWakeProgressAt + MAX_START_WAIT_MS);
  }
  return next;
}

/** `m:ss` from `since` to `now`. A `since` ahead of this clock reads `0:00`. */
export function formatImageElapsed(since: string, now: number): string {
  const start = Date.parse(since);
  const seconds = Number.isFinite(start) ? Math.max(0, Math.floor((now - start) / 1_000)) : 0;
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}
