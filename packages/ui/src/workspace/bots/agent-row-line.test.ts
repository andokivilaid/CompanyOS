import { expect, test } from 'bun:test';

import { documentText, inHeldOrder, isQuiet, needsVerb } from './agent-row-line';

const now = Date.UTC(2026, 5, 30);
const days = (n: number) => new Date(now - n * 86_400_000).toISOString();
const bot = (patch: object) => ({ last_message: null, updated_at: days(1), status: 'idle', ...patch }) as unknown as Parameters<typeof isQuiet>[0];

test('an Agent is quiet after 30 days with nothing, never while something is new, runs or waits', () => {
  expect(isQuiet(bot({ updated_at: days(31) }), now)).toBe(true);
  expect(isQuiet(bot({ updated_at: days(31), last_message: { at: days(2) } }), now)).toBe(false);
  for (const live of [{ unread: true }, { working_count: 1 }, { needs_you_count: 1 }]) expect(isQuiet(bot({ updated_at: days(31), ...live }), now)).toBe(false);
});

test('rows keep the held order; a new one goes last', () => {
  expect(inHeldOrder(['c', 'n', 'a', 'b'], ['a', 'b', 'c'], (id) => id)).toEqual(['a', 'b', 'c', 'n']);
  expect(inHeldOrder(['b', 'a'], null, (id) => id)).toEqual(['b', 'a']);
});

test('the verb says what the person does', () => {
  expect(needsVerb('question')).toBe('answer');
  expect(needsVerb('approval')).toBe('approve');
  expect(needsVerb('change_request')).toBe('review');
});

test('a draft reads as one line, with its mentions', () => {
  const doc = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Ask ' }, { type: 'mention', attrs: { label: 'Ops' } }] }, { type: 'paragraph', content: [{ type: 'text', text: 'today' }] }] };
  expect(documentText(doc)).toBe('Ask @Ops today');
});
