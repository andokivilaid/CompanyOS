import { describe, expect, test } from 'bun:test';

import type { BotMessage, BotRun } from '@kortix/sdk';

import { replySessions } from './reply-sessions';

const T0 = Date.parse('2026-12-01T10:00:00Z');
const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString();
const id = (n: number) => `${n}`.repeat(8) + `-${n}${n}${n}${n}-4${n}${n}${n}-8${n}${n}${n}-` + `${n}`.repeat(12);
const link = (n: number, words = `Session ${n}`) => `[${words}](https://kortix.com/workspaces/${id(9)}/sessions/${id(n)})`;
const msg = (message_id: string, seconds: number, author: 'person' | 'agent', text = '') =>
  ({ message_id, author, text, source: author === 'person' ? 'person' : 'cli', session_id: author === 'agent' ? 'own' : null, thread_root_id: message_id === 'a' ? null : 'a', created_at: at(seconds) }) as unknown as BotMessage;
const child = (n: number, start: number, end: number | null, title = `Work ${n}`) =>
  ({ session_id: id(n), parent_session_id: 'own', trigger: 'child', title, created_at: at(start), finished_at: end === null ? null : at(end) }) as unknown as BotRun;

describe('replySessions', () => {
  test('lists the sessions a post links to, by the words of the link, so both say one name', () => {
    const map = replySessions([msg('a', 0, 'person'), msg('r', 9, 'agent', `${link(1)} and ${link(2)} and again ${link(1)}`)], [child(1, 500, null, 'Price page')]);
    expect(map.get('r')).toEqual([{ sessionId: id(1), title: 'Session 1' }, { sessionId: id(2), title: 'Session 2' }]);
  });

  test('adds the work that ended between the ask and the post; not older work, nor work that still runs', () => {
    const map = replySessions([msg('a', 10, 'person'), msg('r', 60, 'agent', 'Both are done.')], [child(1, 12, 40), child(2, 13, 50), child(3, 1, 5), child(4, 14, null)]);
    expect(map.get('r')?.map((session) => session.sessionId)).toEqual([id(1), id(2)]);
  });

  test('one session the text links to needs no line, and a later post of the same answer does not repeat it', () => {
    const messages = [msg('a', 0, 'person'), msg('one', 5, 'agent', link(1)), msg('two', 6, 'agent', `${link(1)} ${link(2)}`), msg('three', 7, 'agent', `${link(1)} ${link(2)}`)];
    expect([...replySessions(messages, []).keys()]).toEqual(['two']);
  });

  test('one piece of finished work stands under the reply by name', () => {
    const map = replySessions([msg('a', 10, 'person'), msg('r', 60, 'agent', 'Done.')], [child(1, 12, 40, 'Price page')]);
    expect(map.get('r')).toEqual([{ sessionId: id(1), title: 'Price page' }]);
  });

  test('work that outlasts a post stands under the post that started it, once, and under the one that brings the result', () => {
    const messages = [msg('a', 10, 'person'), msg('start', 20, 'agent', 'On it.'), msg('soon', 30, 'agent', 'Still going.'), msg('done', 60, 'agent', 'Done.'), msg('later', 70, 'agent', 'One more thing.')];
    expect([...replySessions(messages, [child(1, 12, 50)]).keys()]).toEqual(['start', 'done']);
  });

  test('a link to another page, or to the post\'s own session, is no session behind it', () => {
    expect(replySessions([msg('a', 0, 'person'), msg('r', 5, 'agent', `[x](https://example.com/a) ${link(1)}`)], []).size).toBe(0);
  });
});
