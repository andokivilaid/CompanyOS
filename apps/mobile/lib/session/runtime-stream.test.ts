import { describe, expect, test } from 'bun:test';
import type { RuntimeStreamSignal } from '@kortix/sdk/react';
import { createStreamSignalBridge } from './runtime-stream';

function harness(foreground = true) {
  let answering = false;
  const cues: string[] = [];
  const deferred: Array<() => void> = [];
  const bridge = createStreamSignalBridge({
    setRuntimeAnswering: (value) => {
      answering = value;
    },
    playCue: (cue) => cues.push(cue.sound),
    isForeground: () => foreground,
    defer: (run) => {
      deferred.push(run);
      return () => {
        const index = deferred.indexOf(run);
        if (index >= 0) deferred.splice(index, 1);
      };
    },
  });
  const event = (type: string, properties: Record<string, unknown>): RuntimeStreamSignal =>
    ({ type: 'event', event: { type, properties } }) as unknown as RuntimeStreamSignal;
  return {
    bridge,
    answering: () => answering,
    cues,
    event,
    flush: () => {
      for (const run of deferred.splice(0)) run();
    },
  };
}

describe('createStreamSignalBridge', () => {
  test('only a runtime event on an open connection says the computer answers; a heartbeat does not', () => {
    const h = harness();
    h.bridge({ type: 'connecting' });
    h.bridge({ type: 'open' });
    expect(h.answering()).toBe(false);
    h.bridge(h.event('session.status', { sessionID: 's', status: { type: 'busy' } }));
    expect(h.answering()).toBe(true);
  });

  for (const type of ['lost', 'parked', 'closed'] as const) {
    test(`${type} forgets the answer until the next connection delivers an event`, () => {
      const h = harness();
      const event = h.event('session.status', { sessionID: 's', status: { type: 'busy' } });
      h.bridge({ type: 'open' });
      h.bridge(event);
      h.bridge({ type });
      expect(h.answering()).toBe(false);
      // Buffered before the loss, delivered after it.
      h.bridge(event);
      expect(h.answering()).toBe(false);
      h.bridge({ type: 'connecting' });
      h.bridge({ type: 'open' });
      expect(h.answering()).toBe(false);
      h.bridge(event);
      expect(h.answering()).toBe(true);
    });
  }

  test('a reply that completes on the live stream plays the completion cue once', () => {
    const h = harness();
    h.bridge(h.event('session.status', { sessionID: 's', status: { type: 'busy' } }));
    h.bridge(h.event('session.status', { sessionID: 's', status: { type: 'idle' } }));
    h.bridge(h.event('session.idle', { sessionID: 's' }));
    expect(h.cues).toEqual(['completion']);
  });

  test('no cue while the app is in the background', () => {
    const h = harness(false);
    h.bridge(h.event('session.status', { sessionID: 's', status: { type: 'busy' } }));
    h.bridge(h.event('session.idle', { sessionID: 's' }));
    expect(h.cues).toEqual([]);
  });

  test('a stream that closes for good forgets the turns it saw busy', () => {
    const h = harness();
    h.bridge(h.event('session.status', { sessionID: 's', status: { type: 'busy' } }));
    h.bridge({ type: 'closed' });
    h.flush();
    // The next stream never saw this turn start: its end is history, not news.
    h.bridge(h.event('session.idle', { sessionID: 's' }));
    expect(h.cues).toEqual([]);
  });

  test('a close followed at once by a new connection is a reconnect, not a stop', () => {
    const h = harness();
    h.bridge({ type: 'open' });
    h.bridge(h.event('session.status', { sessionID: 's', status: { type: 'busy' } }));
    // The app returning: the SDK closes and re-opens.
    h.bridge({ type: 'closed' });
    h.bridge({ type: 'connecting' });
    h.flush();
    // Same turn, still tracked: its end on the new connection is news.
    h.bridge(h.event('session.idle', { sessionID: 's' }));
    expect(h.cues).toEqual(['completion']);
  });
});
