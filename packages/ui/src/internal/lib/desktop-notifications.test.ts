import { describe, expect, test } from 'bun:test';
import type { SessionAsk } from '@kortix/sdk';

import { askOf, planDesktopNotification, sendAskAnswer, type DesktopNotificationCopy } from './desktop-notifications';

const words: DesktopNotificationCopy = {
  needsOk: (agent) => `${agent} needs your OK`,
  hasQuestion: (agent) => `${agent} has a question`,
  finished: (agent) => `${agent} finished`,
  stopped: (agent) => `${agent} stopped with an error`,
  allow: 'Allow',
  deny: 'Deny',
  reply: 'Reply',
  notSent: 'Not sent',
  notSentBody: 'Open the chat',
};
const ask = (over: Partial<SessionAsk>): SessionAsk =>
  ({ id: 'permission:1', kind: 'permission', session_id: 's1', surface_session_id: 'root', session_title: null, request_id: 'r1', title: 'Send the email', asked_at: '', expires_at: null, ...over }) as SessionAsk;
const question = (over: Record<string, unknown> = {}) =>
  ask({ id: 'question:1', kind: 'question', question: { questions: [{ question: 'Which list?', header: '', options: [{ label: 'Team' }, { label: 'All' }], ...over }] } });
const plan = (type: 'permission' | 'question' | 'completion', one: SessionAsk | null) =>
  planDesktopNotification({ type, title: 'old', body: 'old body', sessionId: 's1', entityLabel: 'October letter' }, { ask: one, agent: 'Nova', words });

describe('what a notification says', () => {
  test('an approval says who needs it and for what, with the two answers', () => {
    expect(plan('permission', ask({}))).toMatchObject({ title: 'Nova needs your OK', body: 'Send the email', actions: ['Allow', 'Deny'], reply: undefined });
  });

  test('nobody allows from here what they cannot read whole, or standing access', () => {
    expect(plan('permission', ask({ title: 'x'.repeat(141) })).actions).toEqual([]);
    expect(plan('permission', ask({ kind: 'grant' })).answer).toBeNull();
    expect(plan('permission', ask({ kind: 'access' })).actions).toEqual([]);
  });

  test('a question offers its answers, and a reply unless only those count', () => {
    expect(plan('question', question())).toMatchObject({ body: 'Which list?', actions: ['Team', 'All'], reply: 'Reply' });
    expect(plan('question', question({ custom: false })).reply).toBeUndefined();
    expect(plan('question', question({ multiple: true })).answer).toBeNull();
  });

  test('a finished turn names the agent and the work', () => {
    expect(plan('completion', null)).toMatchObject({ title: 'Nova finished', body: 'October letter', actions: [] });
  });
});

test('finds the ask by the session that asked or the one that shows it, of the right kind', () => {
  const asks = [question(), ask({})];
  expect(askOf(asks, { type: 'permission', sessionId: 'root' })?.id).toBe('permission:1');
  expect(askOf(asks, { type: 'question', sessionId: 's1' })?.id).toBe('question:1');
  expect(askOf(asks, { type: 'question', sessionId: 'other' })).toBeNull();
  expect(askOf(asks, { type: 'completion', sessionId: 's1' })).toBeNull();
});

test('an unknown button decides nothing', async () => {
  for (const index of [2, -1, undefined as unknown as number]) {
    await expect(sendAskAnswer('p1', { ask: ask({}), options: [] }, { type: 'action', index })).rejects.toThrow('Unknown answer');
  }
  await expect(sendAskAnswer('p1', { ask: ask({}), options: [] }, { type: 'reply', text: 'yes' })).rejects.toThrow('Only a question');
});
