import { describe, expect, test } from 'bun:test';
import type { MessageReactionGroup } from '../core/rest/projects-client';
import { qk } from './query-keys';
import { reactionsAfterToggle } from './use-message-reactions';

const group = (over: Partial<MessageReactionGroup>): MessageReactionGroup => ({
  session_id: 's1',
  message_key: 'root',
  emoji: '👍',
  count: 1,
  user_ids: ['u1'],
  option: null,
  ...over,
});

describe('reactionsAfterToggle', () => {
  test('an add joins the group of the same emoji, or starts one', () => {
    const before = [group({})];
    expect(reactionsAfterToggle(before, { sessionId: 's1', messageKey: 'root', emoji: '👍', viewerId: 'u2', add: true })).toEqual([
      group({ count: 2, user_ids: ['u1', 'u2'] }),
    ]);
    expect(reactionsAfterToggle(before, { sessionId: 's1', messageKey: 'root', emoji: '🎉', viewerId: 'u2', add: true })).toEqual([
      group({}),
      group({ emoji: '🎉', user_ids: ['u2'] }),
    ]);
  });

  test('a second add by the same person changes nothing', () => {
    const before = [group({})];
    expect(reactionsAfterToggle(before, { sessionId: 's1', messageKey: 'root', emoji: '👍', viewerId: 'u1', add: true })).toEqual(before);
  });

  test('a remove leaves the group, and drops it when it empties', () => {
    const before = [group({ count: 2, user_ids: ['u1', 'u2'] })];
    expect(reactionsAfterToggle(before, { sessionId: 's1', messageKey: 'root', emoji: '👍', viewerId: 'u2', add: false })).toEqual([group({})]);
    expect(reactionsAfterToggle([group({})], { sessionId: 's1', messageKey: 'root', emoji: '👍', viewerId: 'u1', add: false })).toEqual([]);
  });

  test('a pick group (an answer or a vote) is never touched by a plain toggle', () => {
    const pick = group({ message_key: 'question:q1', emoji: '☑️', option: 'Yes' });
    expect(reactionsAfterToggle([pick], { sessionId: 's1', messageKey: 'question:q1', emoji: '☑️', viewerId: 'u1', add: false })).toEqual([pick]);
  });

  test('no list yet stays no list', () => {
    expect(reactionsAfterToggle(undefined, { sessionId: 's1', messageKey: 'root', emoji: '👍', viewerId: 'u1', add: true })).toBeUndefined();
  });
});

test('the reactions of a set of threads have one key per set, under the project scope', () => {
  expect(qk.project.reactions('P1', ['s2', 's1'])).toEqual(qk.project.reactions('P1', ['s1', 's2']));
  expect(qk.project.reactions('P1', ['s1']).slice(0, qk.project.reactionsScope('P1').length)).toEqual([...qk.project.reactionsScope('P1')]);
});
