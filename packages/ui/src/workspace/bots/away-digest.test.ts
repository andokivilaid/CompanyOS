import { expect, test } from 'bun:test';
import type { BotMessage, BotRun } from '@kortix/sdk';

import { awaySince } from './away-digest';

const at = (h: number) => new Date(Date.UTC(2026, 0, 1, h)).toISOString();
const msg = (id: string, h: number, author: 'person' | 'agent', source: string = author) => ({ message_id: id, author, source, created_at: at(h) }) as unknown as BotMessage;
const run = (h: number | null, status: string, trigger = 'child') => ({ status, trigger, finished_at: h === null ? null : at(h) }) as unknown as BotRun;

test('the first answer after the reader left, and the tasks that ended since', () => {
  const messages = [msg('a', 1, 'agent'), msg('n', 5, 'agent', 'notice'), msg('p', 6, 'person'), msg('b', 7, 'agent'), msg('c', 8, 'agent')];
  const runs = [run(2, 'done'), run(7, 'done'), run(8, 'done'), run(8, 'failed'), run(null, 'running'), run(8, 'done', 'thread')];
  expect(awaySince(messages, runs, Date.parse(at(4)))).toEqual({ messageId: 'b', done: 2 });
  expect(awaySince(messages, runs, Date.parse(at(9)))).toBeNull();
  // The reader came back before the answer landed: they saw it arrive.
  expect(awaySince(messages, runs, Date.parse(at(4)), Date.parse(at(4)) + 1)).toBeNull();
});
