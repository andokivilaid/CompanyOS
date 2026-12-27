import { describe, expect, test } from 'bun:test';

import { notifyIfAway, sessionAttention } from './attention.ts';

function renderer() {
  const listeners: Record<string, Array<() => void>> = {};
  const sent: Array<{ title?: string; message: string }> = [];
  return {
    sent,
    emit: (event: 'focus' | 'blur') => listeners[event]?.forEach((listener) => listener()),
    on: (event: 'focus' | 'blur', listener: () => void) => void (listeners[event] ??= []).push(listener),
    triggerNotification: (message: string, title?: string) => (sent.push({ title, message }), true),
  };
}

describe('notifications only while the terminal is away (OpenCode rule)', () => {
  test('unknown focus: none; blurred: one; focused again: none', () => {
    const r = renderer();
    expect(notifyIfAway(r, 'Kortix', 'done')).toBe(false);
    r.emit('blur');
    expect(notifyIfAway(r, 'Fix the login bug', 'The agent is done')).toBe(true);
    r.emit('focus');
    expect(notifyIfAway(r, 'Kortix', 'again')).toBe(false);
    expect(r.sent).toEqual([{ title: 'Fix the login bug', message: 'The agent is done' }]);
  });
});

describe('what a session change is worth', () => {
  const idle = { busy: false, asking: null, failed: false } as const;
  const busy = { busy: true, asking: null, failed: false } as const;
  test('a turn that ends is done; an ask is a question or a permission; a failed start says so', () => {
    expect(sessionAttention(busy, idle)).toBe('done');
    expect(sessionAttention(busy, { ...busy, asking: 'permission' })).toBe('permission');
    expect(sessionAttention(idle, { ...idle, asking: 'question' })).toBe('question');
    expect(sessionAttention(idle, { ...idle, failed: true })).toBe('failed');
  });

  test('the first look and no change are nothing', () => {
    expect(sessionAttention(null, idle)).toBeNull();
    expect(sessionAttention(idle, idle)).toBeNull();
    expect(sessionAttention(busy, busy)).toBeNull();
    expect(sessionAttention({ ...busy, asking: 'question' }, { ...busy, asking: 'question' })).toBeNull();
  });
});
