/**
 * runtime-stream — what this app does around the live session stream.
 *
 * `@kortix/sdk` owns the stream (connect, reconnect, the reducer). The app
 * observes it (`subscribeRuntimeStream`) for two things the SDK does not do:
 * the sound and haptic of a live event (`event-cues.ts`), and whether the
 * session's computer answers (`useRuntimeAnsweringStore`). It also reports the
 * two facts React Native has no DOM event for: the app is in the foreground
 * again, and the network is back (`notifyHostSignal`). A lost stream shows
 * nothing: the SDK reconnects by itself.
 *
 * `createStreamSignalBridge` is the pure half (`bun test`).
 */
import { create } from 'zustand';
import type { RuntimeStreamSignal } from '@kortix/sdk/react';
import { createCueTracker, cueForEvent, type CueEvent, type EventCue } from './event-cues';

/**
 * True once a runtime event arrived on the current connection: the session's
 * computer answers. An open connection alone says only that the API answers:
 * its heartbeats arrive whatever the computer does.
 */
export const useRuntimeAnsweringStore = create<boolean>(() => false);

export interface StreamSignalBridgeDeps {
  setRuntimeAnswering: (answering: boolean) => void;
  playCue: (cue: EventCue) => void;
  isForeground: () => boolean;
  /** Run `run` after the current signal burst. Returns the cancel. */
  defer?: (run: () => void) => () => void;
}

const deferToNextTick = (run: () => void) => {
  const timer = setTimeout(run, 0);
  return () => clearTimeout(timer);
};

/** Turns the SDK's stream signals into cues and the computer's answering state. */
export function createStreamSignalBridge(deps: StreamSignalBridgeDeps): (signal: RuntimeStreamSignal) => void {
  const defer = deps.defer ?? deferToNextTick;
  let tracker = createCueTracker();
  let connected = false;
  /** A `closed` that has not been followed by a new connection yet. */
  let cancelStop: (() => void) | null = null;

  const disconnect = () => {
    connected = false;
    deps.setRuntimeAnswering(false);
  };

  return (signal) => {
    switch (signal.type) {
      case 'event': {
        // An event buffered before a loss can arrive after it: it says nothing now.
        if (connected) deps.setRuntimeAnswering(true);
        const cue = cueForEvent(tracker, signal.event as CueEvent, { foreground: deps.isForeground() });
        if (cue) deps.playCue(cue);
        return;
      }
      case 'connecting':
        // After a `closed`: the SDK closed the stream only to open a fresh one
        // (the app back in the foreground). A reconnect, not a stop.
        cancelStop?.();
        cancelStop = null;
        return;
      case 'open':
        connected = true;
        return;
      case 'lost':
      case 'parked':
        disconnect();
        return;
      case 'closed':
        disconnect();
        cancelStop?.();
        cancelStop = defer(() => {
          cancelStop = null;
          // No stream is mounted: the next one starts with no turn in flight.
          tracker = createCueTracker();
        });
        return;
    }
  };
}
