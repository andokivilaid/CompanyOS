/**
 * `/queue`: the prompts waiting in this session's inbox, oldest first, above
 * the input. OpenCode's queued-prompts list, on the server's durable inbox
 * (`useSessionPrompts`), so it is the same list on every device.
 *
 *   n       send it now, ahead of older waiting prompts (`interrupt`)
 *   e/Enter take it back into the input to edit (it leaves the queue)
 *   d       delete it
 *   Esc     close
 */

import type { SessionPrompt } from '@kortix/sdk';
import type { KeyEvent } from '@opentui/core';
import { useMemo } from 'react';

import { InlinePicker } from '../pickers/inline-picker.tsx';

export const QUEUE_HINT = 'n send now · e edit · d delete · Esc';

export type QueueAction = 'send-now' | 'edit' | 'delete';

/** The action a key asks for on the selected prompt, or null. */
export function queueKeyAction(key: Pick<KeyEvent, 'name' | 'ctrl' | 'meta' | 'option'>): QueueAction | null {
  if (key.ctrl || key.meta || key.option) return null;
  if (key.name === 'n') return 'send-now';
  if (key.name === 'e') return 'edit';
  if (key.name === 'd') return 'delete';
  return null;
}

/** One row: the prompt's text on one line, and why it waits. */
export function queueRow(prompt: SessionPrompt): { label: string; right: string } {
  const text = (prompt.full_text ?? prompt.text).replace(/\s+/g, ' ').trim() || '(files only)';
  const right = prompt.state === 'failed' ? 'failed' : prompt.reason === 'held' ? 'held' : 'waiting';
  return { label: text, right };
}

export function QueuePicker({
  prompts,
  width,
  onAction,
  onClose,
}: {
  prompts: readonly SessionPrompt[];
  width: number;
  onAction(prompt: SessionPrompt, action: QueueAction): void;
  onClose(): void;
}) {
  const byId = useMemo(() => new Map(prompts.map((prompt) => [prompt.prompt_id, prompt])), [prompts]);
  const items = useMemo(
    () => prompts.map((prompt) => ({ id: prompt.prompt_id, glyph: '·', ...queueRow(prompt) })),
    [prompts],
  );
  return (
    <InlinePicker
      title={prompts.length === 1 ? '1 queued prompt' : `${prompts.length} queued prompts`}
      items={items}
      width={width}
      hint={QUEUE_HINT}
      onClose={onClose}
      onPick={(item) => {
        const prompt = byId.get(item.id);
        if (prompt) onAction(prompt, 'edit');
      }}
      onKey={(key, item) => {
        const prompt = byId.get(item.id);
        const action = queueKeyAction(key);
        if (!prompt || !action) return false;
        onAction(prompt, action);
        return true;
      }}
    />
  );
}
