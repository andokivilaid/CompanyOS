/**
 * The one-line readout under the transcript: what the SESSION is doing.
 *
 * Two regimes, one line:
 *  - booting (`session.phase === 'starting'`): a spinner with the boot stage
 *    in words (`boot-status.ts`) and the elapsed time. `/start` fired when the
 *    session opened, and this is where that shows.
 *  - ready: the agent's turn — "idle", or "working · 12s". `working` is the
 *    SDK's provenance-tagged projection, so the clock starts at
 *    `working.since` — the instant the DECIDING observation was made — not at
 *    whatever moment this component happened to mount.
 *  - stopped: the box is parked (idle, or a Stop). A message wakes it: the
 *    server delivers every prompt, so this is a state, not an error.
 *  - error: "not running" — the error banner above it says why.
 *
 * The clock owns its own 1s tick. Nothing else in the transcript re-renders
 * per second, and a spinner's 80ms frame is internal to `<Spinner/>`.
 */

import { useSessionStreamConnected } from '@kortix/sdk/react';
import { useEffect, useRef, useState } from 'react';

import { formatElapsed } from '../../../lib/transcript-view.ts';
import { theme } from '../../../theme.ts';
import { Spinner } from '../../../ui/index.ts';
import { type BootInput, bootStatus } from './boot-status.ts';

export interface WorkingLineProps {
  /**
   * The session's live connection has been down a few seconds while its box
   * runs (`useStreamLost`): replies may not be showing. Shown over every other
   * state but booting, so a silent stream never looks like an idle agent.
   */
  streamLost?: boolean;
  /** `session.working`. */
  working: { state: 'idle' | 'working'; since: number; pendingDelivery?: true };
  /** `session.isBusy`. */
  isBusy: boolean;
  /** `session.phase`. Omitted means ready, which is what every test session is. */
  phase?: BootInput['phase'];
  /** `session.stage`. */
  stage?: BootInput['stage'];
  /** `session.reason`. */
  reason?: BootInput['reason'];
  /** `session.bootImage`. */
  image?: BootInput['image'];
  /** `session.failure`. */
  failure?: BootInput['failure'];
  /** Test seam for the clock. */
  now?: () => number;
}

export function WorkingLine({
  streamLost = false,
  working,
  isBusy,
  phase = 'ready',
  stage,
  reason,
  image,
  failure,
  now = Date.now,
}: WorkingLineProps) {
  const booting = phase === 'starting';
  const active = booting || isBusy || working.state === 'working';
  const [, setTick] = useState(0);
  // When the boot began and when the current stage was first seen: the labels
  // split on time-in-stage, as the web app's do.
  const bootSinceRef = useRef<number | null>(null);
  const stageSinceRef = useRef<{ stage: BootInput['stage']; at: number } | null>(null);

  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setTick((value) => value + 1), 1000);
    return () => clearInterval(timer);
  }, [active]);

  if (!booting) {
    bootSinceRef.current = null;
    stageSinceRef.current = null;
  }

  if (booting) {
    const at = now();
    bootSinceRef.current ??= at;
    if (!stageSinceRef.current || stageSinceRef.current.stage !== stage) {
      stageSinceRef.current = { stage, at };
    }
    const status = bootStatus({
      phase,
      stage,
      reason,
      image,
      failure,
      msInStage: at - stageSinceRef.current.at,
      msTotal: at - bootSinceRef.current,
      now: at,
    });
    if (status) {
      // An image step carries its own clock from the server's `since`.
      const label = status.timed
        ? status.label
        : `${status.label} · ${formatElapsed(at - bootSinceRef.current)}`;
      return (
        <box flexDirection="column">
          <Spinner label={label} />
          {status.note ? (
            <text fg={theme.dim} wrapMode="word">
              {status.note}
            </text>
          ) : null}
        </box>
      );
    }
  }

  if (streamLost) return <Spinner label="reconnecting to the session…" />;
  if (stage === 'stopped' && !active) return <text fg={theme.faint}>stopped · a message wakes it</text>;
  if (phase === 'error') return <text fg={theme.danger}>not running</text>;
  if (!active) return <text fg={theme.faint}>idle</text>;

  const elapsed = working.since > 0 ? formatElapsed(now() - working.since) : '0s';
  const what = working.pendingDelivery ? 'sending' : 'working';
  return <Spinner label={`${what} · ${elapsed}`} />;
}

/** Grace before a dropped stream is shown: a reconnect usually takes under a second. */
export const STREAM_LOST_AFTER_MS = 4_000;

/**
 * True once the session's live connection (`useSessionStreamConnected`) has
 * been down `STREAM_LOST_AFTER_MS` while the box runs (`switched`).
 */
export function useStreamLost(projectId: string | null, sessionId: string | null, switched: boolean): boolean {
  const up = useSessionStreamConnected(projectId ?? '', sessionId ?? '');
  const [lost, setLost] = useState(false);
  useEffect(() => {
    if (up || !switched) {
      setLost(false);
      return;
    }
    const timer = setTimeout(() => setLost(true), STREAM_LOST_AFTER_MS);
    return () => clearTimeout(timer);
  }, [up, switched]);
  return lost;
}
