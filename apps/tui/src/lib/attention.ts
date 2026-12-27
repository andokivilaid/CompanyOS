/**
 * Tell the person when a session needs them and they are looking elsewhere,
 * OpenCode's rule (`attention.ts`): the terminal's own notification
 * (`triggerNotification`, OSC 9 / 777: a macOS notification in Ghostty or
 * iTerm2), only while the terminal reports it is NOT focused. A terminal that
 * never reports focus gets none. A cloud turn runs for minutes, so this is
 * where a person learns it is done.
 */

import { useRenderer } from '@opentui/react';
import { useCallback } from 'react';

type Focus = 'unknown' | 'focused' | 'blurred';

export interface AttentionRenderer {
  on(event: 'focus' | 'blur', listener: () => void): unknown;
  triggerNotification(message: string, title?: string): boolean;
}

const focusOf = new WeakMap<object, { focus: Focus }>();

function tracked(renderer: AttentionRenderer): { focus: Focus } {
  let state = focusOf.get(renderer);
  if (!state) {
    const created: { focus: Focus } = { focus: 'unknown' };
    renderer.on('focus', () => {
      created.focus = 'focused';
    });
    renderer.on('blur', () => {
      created.focus = 'blurred';
    });
    focusOf.set(renderer, created);
    state = created;
  }
  return state;
}

/** Sends a notification only while the terminal is not focused. True when sent. */
export function notifyIfAway(renderer: AttentionRenderer, title: string, message: string): boolean {
  if (tracked(renderer).focus !== 'blurred') return false;
  try {
    return renderer.triggerNotification(clip(message, 240), clip(title, 80));
  } catch {
    return false;
  }
}

function clip(text: string, limit: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat;
}

/** Start tracking focus now (focus events only arrive after a change). */
export function useAttention(): (title: string, message: string) => boolean {
  const renderer = useRenderer() as unknown as AttentionRenderer;
  tracked(renderer);
  return useCallback((title: string, message: string) => notifyIfAway(renderer, title, message), [renderer]);
}

export interface SessionAttentionState {
  busy: boolean;
  asking: 'question' | 'permission' | null;
  failed: boolean;
}

/** What changed that the person should hear about, or null. */
export function sessionAttention(
  previous: SessionAttentionState | null,
  next: SessionAttentionState,
): 'question' | 'permission' | 'done' | 'failed' | null {
  if (!previous) return null;
  if (next.asking && next.asking !== previous.asking) return next.asking;
  if (next.failed && !previous.failed) return 'failed';
  if (previous.busy && !next.busy && !next.asking) return 'done';
  return null;
}

export const ATTENTION_LINES: Record<'question' | 'permission' | 'done' | 'failed', string> = {
  question: 'The agent asks you a question',
  permission: 'The agent waits for your approval',
  done: 'The agent is done',
  failed: 'The session could not start',
};
