import { expect, test } from 'bun:test';
import type { SessionLogMessage } from '@kortix/sdk';

import { findMatches, nextFind, onFindRequest, requestFind } from './transcript-find.ts';

const message = (id: string, text: string) =>
  ({ message_id: id, role: 'assistant', kind: 'turn', blocks: [{ type: 'text', text }] }) as unknown as SessionLogMessage;

test('matches are case-insensitive, newest first', () => {
  const messages = [message('m1', 'Deploy failed'), message('m2', 'all good'), message('m3', 'the deploy works now')];
  expect(findMatches(messages, 'DEPLOY')).toEqual(['m3', 'm1']);
  expect(findMatches(messages, '  ')).toEqual([]);
});

test('a new query starts at the newest match; the same one, or a bare /find, steps back and wraps', () => {
  const first = nextFind(null, 'deploy', 2);
  expect(first).toEqual({ query: 'deploy', index: 0 });
  const second = nextFind(first, '', 2);
  expect(second).toEqual({ query: 'deploy', index: 1 });
  expect(nextFind(second, 'deploy', 2)).toEqual({ query: 'deploy', index: 0 });
  expect(nextFind(second, 'other', 3)).toEqual({ query: 'other', index: 0 });
  expect(nextFind(null, 'x', 0)).toBeNull();
});

test('a request reaches only the transcript of its session', () => {
  const heard: string[] = [];
  const off = onFindRequest('s1', (query) => heard.push(query));
  expect(requestFind('s2', 'nope')).toBe(false);
  expect(requestFind('s1', 'deploy')).toBe(true);
  off();
  expect(requestFind('s1', 'again')).toBe(false);
  expect(heard).toEqual(['deploy']);
});
