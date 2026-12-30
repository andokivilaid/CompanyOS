import type { BotMessage, BotMessageOrigin } from '@kortix/sdk';
import { expect, test } from 'bun:test';

import { dmItem } from './bot-conversation-dm';
import { originsOnce, runPartCorners, type ConversationItem } from './bot-conversation-items';
import { messageSource, triggerWords } from './message-source';

const post = (key: string, origin?: BotMessage['origin']): ConversationItem => ({ kind: 'bot', key, text: 'Done.', at: '2026-01-01T10:00:00.000Z', streaming: false, post: 'stored', ...(origin ? { origin } : {}) });
const task = (id: string) => ({ kind: 'task' as const, id, label: `Task ${id}` });
const shown = (items: readonly ConversationItem[]) => items.map((item) => (item.kind === 'bot' ? (item.origin?.id ?? null) : null));

test('a stored message carries its origin to its row; an answer to the person carries none', () => {
  const message = { message_id: 'm1', author: 'agent', text: 'Done.', files: [], source: 'cli', created_at: '2026-01-01T10:00:00.000Z' } as unknown as BotMessage;
  expect(dmItem({ ...message, origin: task('a') })).toMatchObject({ origin: task('a') });
  expect('origin' in dmItem({ ...message, origin: null })).toBe(false);
});

test('messages in a row from one origin name it once; another origin, or an answer between, names it again', () => {
  expect(shown(originsOnce([post('1', task('a')), post('2', task('a')), post('3', task('b')), post('4'), post('5', task('b'))]))).toEqual(['a', null, 'b', null, 'b']);
});

test('a message that names its source starts a new stack, and the next one from the same source joins it', () => {
  expect(runPartCorners([post('1'), post('2', task('a'))], 'start')).toEqual([['rounded-2xl'], ['rounded-2xl']]);
  expect(runPartCorners([post('1', task('a')), post('2')], 'start')).toEqual([['rounded-2xl rounded-bl-md'], ['rounded-2xl rounded-tl-md']]);
});

test('every origin has a source; one this build does not know reads as a plain trigger, a plain channel or nothing', () => {
  const source = (kind: string, id: string | null = null, trigger_type?: string) => messageSource({ kind: kind as BotMessageOrigin['kind'], id, trigger_type });
  expect(['cron', 'webhook', 'monitor', 'event', 'app', 'log', 'change_request'].map((type) => source('trigger', 'a', type))).toEqual(['schedule', 'webhook', 'monitor', 'event', 'event', 'event', 'changeRequest']);
  expect([source('trigger', 'a'), source('trigger', 'a', 'manual'), source('trigger', 'a', 'constructor')]).toEqual(['trigger', 'trigger', 'trigger']);
  expect(['slack', 'email', 'telegram', 'teams', 'discord', 'phone', 'imessage', 'new-channel'].map((id) => source('channel', id))).toEqual(['slack', 'email', 'telegram', 'teams', 'discord', 'phone', 'imessage', 'channel']);
  expect([source('task'), source('reminder'), source('change_request'), source('suggestions'), source('later')]).toEqual(['task', 'reminder', 'changeRequest', null, null]);
});

test('a trigger slug reads as words', () => {
  expect([triggerWords('morning-report'), triggerWords('failed_payments'), triggerWords('---')]).toEqual(['Morning report', 'Failed payments', '---']);
});
