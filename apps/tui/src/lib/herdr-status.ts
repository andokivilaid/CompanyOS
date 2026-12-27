/**
 * Tell Herdr what the open session is doing, so the TUI's terminal shows in
 * Herdr's agents list beside Claude Code, Codex and pi.
 *
 * Herdr (and its terminal core `hc`) lists a terminal as an agent only when its
 * program reports a status with OSC 7501:
 *
 *   ESC ] 7501 ; state=<state>:app=kortix[:kind=<kind>] BEL
 *
 * `state` is idle, working, done, blocked or error. `kind` (blocked only) is
 * question or permission. A report without `state=` is ignored. `done` means
 * a turn ended; Herdr turns it into `idle` once the person looks.
 *
 * Reports go out only inside an `hc` terminal (`HC_TERMINAL_ID` is set), so
 * every other terminal sees no new bytes.
 */

import { useEffect, useRef } from 'react';

export type HerdrState = 'idle' | 'working' | 'done' | 'blocked' | 'error';

/** What the open session is doing, hoisted from `SessionView`. */
export interface SessionActivity {
  sessionId: string;
  busy: boolean;
  /** An open prompt that needs the person. */
  asking: 'question' | 'permission' | null;
  /** The session cannot start (a terminal /start failure). */
  failed: boolean;
}

export interface HerdrStatus {
  state: HerdrState;
  kind?: 'question' | 'permission';
}

/**
 * The status to report for `activity`, given the last report. A session that
 * was working or blocked and is now neither reports `done` until its next
 * turn; a different session starts from `idle`.
 */
export function nextHerdrStatus(
  previous: { status: HerdrStatus; sessionId: string | null },
  activity: SessionActivity | null,
): HerdrStatus {
  if (!activity) return { state: 'idle' };
  if (activity.failed) return { state: 'error' };
  if (activity.asking) return { state: 'blocked', kind: activity.asking };
  if (activity.busy) return { state: 'working' };
  const sameSession = previous.sessionId === activity.sessionId;
  const wasActive =
    previous.status.state === 'working' ||
    previous.status.state === 'blocked' ||
    previous.status.state === 'done';
  return sameSession && wasActive ? { state: 'done' } : { state: 'idle' };
}

/** The OSC 7501 report for `status`. */
export function herdrReport(status: HerdrStatus): string {
  const kind = status.kind ? `:kind=${status.kind}` : '';
  return `\x1b]7501;state=${status.state}${kind}:app=kortix\x07`;
}

/** True inside an `hc` terminal (Herdr). */
export function inHerdrTerminal(env: Record<string, string | undefined> = process.env): boolean {
  return Boolean(env.HC_TERMINAL_ID?.trim());
}

/**
 * The renderer's own output queue. OpenTUI may capture `process.stdout`, and
 * a direct write could land inside a frame, so the report goes through the
 * queue its title and clipboard writes use. `writeOut` is not in OpenTUI's
 * public types: without it, nothing is written.
 */
export function rendererWriter(renderer: unknown): ((data: string) => void) | null {
  const writeOut = (renderer as { writeOut?: unknown } | null)?.writeOut;
  if (typeof writeOut !== 'function') return null;
  return (data) => {
    writeOut.call(renderer, data);
  };
}

/** Report the session's status to Herdr on every change. */
export function useHerdrStatus(
  activity: SessionActivity | null,
  write: ((data: string) => void) | null,
  enabled: boolean = inHerdrTerminal(),
): void {
  const last = useRef<{ status: HerdrStatus; sessionId: string | null; report: string | null }>({
    status: { state: 'idle' },
    sessionId: null,
    report: null,
  });
  useEffect(() => {
    if (!enabled || !write) return;
    const status = nextHerdrStatus(last.current, activity);
    const report = herdrReport(status);
    last.current = { status, sessionId: activity?.sessionId ?? null, report: last.current.report };
    if (report === last.current.report) return;
    last.current.report = report;
    write(report);
  }, [activity, write, enabled]);
}
