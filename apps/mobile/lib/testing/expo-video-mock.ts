/**
 * `bun test` preload: `expo-video` loads native code that bun cannot run. Every
 * test draws `VideoView` as a plain `video` host element with the props it was
 * given, and `useVideoPlayer` returns a player a test drives: it reads
 * `source` and calls `emit` for the native player's events.
 */
import { mock } from 'bun:test';
import React from 'react';

type Listener = (payload: never) => void;

export class FakeVideoPlayer {
  status = 'loading';
  private listeners = new Map<string, Set<Listener>>();
  constructor(readonly source: unknown) {}
  addListener(event: string, listener: Listener) {
    const set = this.listeners.get(event) ?? new Set<Listener>();
    set.add(listener);
    this.listeners.set(event, set);
    return { remove: () => set.delete(listener) };
  }
  emit(event: string, payload: object) {
    if (event === 'statusChange') this.status = (payload as { status: string }).status;
    for (const listener of this.listeners.get(event) ?? []) listener(payload as never);
  }
}

type Props = React.PropsWithChildren<Record<string, unknown>>;

mock.module('expo-video', () => ({
  useVideoPlayer: (source: unknown) => React.useMemo(() => new FakeVideoPlayer(source), [source]),
  VideoView: ({ children, ...props }: Props) => React.createElement('video', props, children),
}));
