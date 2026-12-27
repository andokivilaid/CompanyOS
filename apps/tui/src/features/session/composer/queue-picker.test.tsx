import { expect, test } from 'bun:test';
import type { SessionPrompt } from '@kortix/sdk';
import { testRender } from '@opentui/react/test-utils';
import { act } from 'react';

import { type QueueAction, QueuePicker, queueKeyAction, queueRow } from './queue-picker.tsx';

const prompt = (id: string, text: string, extra: Partial<SessionPrompt> = {}): SessionPrompt =>
  ({ prompt_id: id, client_message_id: id, message_id: id, state: 'queued', reason: 'turn_active', text, attempts: 0, last_error: null, ...extra }) as SessionPrompt;

test('rows show the prompt on one line and why it waits', () => {
  expect(queueRow(prompt('p1', 'fix\nthe   login'))).toEqual({ label: 'fix the login', right: 'waiting' });
  expect(queueRow(prompt('p2', 'x', { reason: 'held' }))).toEqual({ label: 'x', right: 'held' });
  expect(queueRow(prompt('p3', 'short', { full_text: 'the whole long text' })).label).toBe('the whole long text');
});

test('n sends now, e edits, d deletes; modified keys are not actions', () => {
  expect(queueKeyAction({ name: 'n' } as never)).toBe('send-now');
  expect(queueKeyAction({ name: 'e' } as never)).toBe('edit');
  expect(queueKeyAction({ name: 'd' } as never)).toBe('delete');
  expect(queueKeyAction({ name: 'd', ctrl: true } as never)).toBeNull();
});

test('a key runs its action on the selected prompt; Enter edits', async () => {
  const calls: [string, QueueAction][] = [];
  const setup = await testRender(
    <QueuePicker
      prompts={[prompt('p1', 'first queued'), prompt('p2', 'second queued')]}
      width={60}
      onAction={(p, action) => calls.push([p.prompt_id, action])}
      onClose={() => {}}
    />,
    { width: 60, height: 12 },
  );
  await setup.renderOnce();
  expect(setup.captureCharFrame()).toContain('2 queued prompts');
  expect(setup.captureCharFrame()).toContain('second queued');
  await act(async () => setup.mockInput.pressArrow('down'));
  await act(async () => setup.mockInput.pressKey('n'));
  await act(async () => setup.mockInput.pressKey('d'));
  await act(async () => setup.mockInput.pressEnter());
  expect(calls).toEqual([
    ['p2', 'send-now'],
    ['p2', 'delete'],
    ['p2', 'edit'],
  ]);
  setup.renderer.destroy();
});
