/**
 * The agent's chat message while it is written (`kortix.chat.draft`): one
 * draft per post, drawn until the stored message that carries it lands. The
 * message then takes the draft's place, so the chat draws it once.
 */
import { describe, expect, test } from 'bun:test';

import type { BotMessage } from '../rest/projects-client/bots';
import { adoptChatDrafts, applyChatDraft, dropChatDrafts, NO_CHAT_DRAFTS, type BotChatDrafts } from './chat-drafts';

const AT = '2026-12-23T10:00:00.000Z';
const post = (id: string, text: string, over: Partial<BotMessage> = {}) =>
  ({ message_id: id, seq: 1, author: 'agent', source: 'cli', session_id: 's1', thread_root_id: 'r1', text, created_at: AT, ...over }) as BotMessage;
const frame = (state: 'writing' | 'sent' | 'failed', text: string, draftId = 'd1') => ({ draftId, state, text });
const write = (state: BotChatDrafts, text: string, messages: BotMessage[] = [], draftId = 'd1') => applyChatDraft(state, 's1', frame('writing', text, draftId), messages, AT);

describe('applyChatDraft', () => {
  test('one draft grows in place and keeps the time it started', () => {
    const first = write(NO_CHAT_DRAFTS, 'Hel');
    const later = applyChatDraft(first, 's1', frame('writing', 'Hello'), [], '2026-12-23T10:00:05.000Z');
    expect(later.drafts).toHaveLength(1);
    expect(later.drafts[0]).toMatchObject({ draftId: 'd1', sessionId: 's1', state: 'writing', text: 'Hello', startedAt: AT });
    expect(applyChatDraft(later, 's1', frame('writing', 'Hello'), [], AT)).toBe(later);
  });

  test('a failed post goes away, and an end with no beginning draws nothing', () => {
    expect(applyChatDraft(write(NO_CHAT_DRAFTS, 'Hi'), 's1', frame('failed', 'Hi'), [], AT).drafts).toEqual([]);
    // The reader joined after the post was written: the stored message is read as it is.
    expect(applyChatDraft(NO_CHAT_DRAFTS, 's1', frame('sent', 'Hi'), [], AT)).toBe(NO_CHAT_DRAFTS);
  });
});

describe('adoptChatDrafts', () => {
  test('the stored message takes the place of its draft', () => {
    const drafts = write(NO_CHAT_DRAFTS, 'Hello');
    const next = adoptChatDrafts(drafts, [post('m1', 'Hello')]);
    expect(next.drafts).toEqual([]);
    expect(next.adopted.get('m1')).toBe('d1');
    expect(adoptChatDrafts(next, [post('m1', 'Hello')])).toBe(next);
    // A late frame of the same post never draws it a second time.
    expect(applyChatDraft(next, 's1', frame('sent', 'Hello'), [], AT)).toBe(next);
    expect(write(next, 'Hello')).toBe(next);
  });

  test('nothing changes while the message is not there', () => {
    const drafts = write(NO_CHAT_DRAFTS, 'Hello');
    expect(adoptChatDrafts(drafts, [])).toBe(drafts);
    for (const other of [post('m1', 'Hello', { session_id: 's2' }), post('m1', 'Hello', { author: 'person' }), post('m1', 'Something else')]) {
      expect(adoptChatDrafts(drafts, [other])).toBe(drafts);
    }
  });

  test('a sent post whose stored text differs is the first new one of its session', () => {
    const old = post('m0', 'An older post');
    const sent = applyChatDraft(write(NO_CHAT_DRAFTS, 'It costs', [old]), 's1', frame('sent', 'It costs'), [old], AT);
    expect(adoptChatDrafts(sent, [old])).toBe(sent);
    const next = adoptChatDrafts(sent, [old, post('m1', 'It costs $5.')]);
    expect(next.adopted.get('m1')).toBe('d1');
    expect(next.adopted.has('m0')).toBe(false);
  });

  test('two posts in a row each find their own', () => {
    let state = applyChatDraft(write(NO_CHAT_DRAFTS, 'First'), 's1', frame('sent', 'First'), [], AT);
    state = write(state, 'Second', [], 'd2');
    state = adoptChatDrafts(state, [post('m1', 'First')]);
    expect(state.adopted.get('m1')).toBe('d1');
    expect(state.drafts.map((draft) => draft.draftId)).toEqual(['d2']);
  });

  test('the same words said twice are two messages', () => {
    const old = post('m0', 'Done.');
    const drafts = write(NO_CHAT_DRAFTS, 'Done.', [old]);
    expect(adoptChatDrafts(drafts, [old])).toBe(drafts);
    expect(adoptChatDrafts(drafts, [old, post('m1', 'Done.')]).adopted.get('m1')).toBe('d1');
  });
});

test('dropChatDrafts takes away what will never land', () => {
  const state = applyChatDraft(write(write(NO_CHAT_DRAFTS, 'a'), 'b', [], 'd2'), 's1', frame('sent', 'a'), [], AT);
  expect(dropChatDrafts(state, (draft) => draft.state === 'writing').drafts.map((draft) => draft.draftId)).toEqual(['d1']);
  expect(dropChatDrafts(state, () => false)).toBe(state);
});
