import { expect, test } from 'bun:test';
import type { BotMessage } from '@kortix/sdk';

import { chatFiles, chatMatches } from './chat-search';

const msg = (id: string, author: 'person' | 'agent', text: string, files: string[] = []) =>
  ({ message_id: id, author, text, source: author, created_at: '2026-01-01T00:00:00Z', files: files.map((path) => ({ path, kind: 'file' })) }) as unknown as BotMessage;

test('messages: the match in its line, newest first, whatever the case', () => {
  const messages = [msg('1', 'person', 'Check the Budget totals'), msg('2', 'agent', 'The **budget** is done'), msg('3', 'person', 'Thanks')];
  expect(chatMatches(messages, 'budget').map((hit) => [hit.messageId, hit.before, hit.match, hit.after])).toEqual([
    ['2', 'The ', 'budget', ' is done'],
    ['1', 'Check the ', 'Budget', ' totals'],
  ]);
  expect(chatMatches(messages, 'b')).toEqual([]);
});

test('files: what the Agent handed over, once per path at its newest message', () => {
  const messages = [msg('1', 'agent', '', ['/w/plan.md', '/w/budget.csv']), msg('2', 'person', '', ['/w/mine.png']), msg('3', 'agent', '', ['/w/plan.md'])];
  expect(chatFiles(messages, '').map((hit) => [hit.messageId, hit.before])).toEqual([['3', 'plan.md'], ['1', 'budget.csv']]);
  expect(chatFiles(messages, 'BUDG').map((hit) => hit.messageId)).toEqual(['1']);
});

test('a long message: the line opens on a whole word', () => {
  const [hit] = chatMatches([msg('1', 'person', 'We should look at every single number again and then check the budget')], 'budget');
  expect(hit!.before).toBe('…again and then check the ');
});
