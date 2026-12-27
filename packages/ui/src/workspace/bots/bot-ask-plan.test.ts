import { describe, expect, test } from 'bun:test';
import type { NeedsYouItem, SessionAsk } from '@kortix/sdk';

import { auditMissesApproval, botAskPlan, finishedWork, workWaitsOnAsk } from './bot-ask-plan';

const item = (id: string, kind: NeedsYouItem['kind'], over: Partial<NeedsYouItem> = {}): NeedsYouItem => ({
  id,
  kind,
  title: id,
  detail: null,
  agent_name: 'ledger',
  bot_id: 'ledger',
  session_id: 'other',
  created_at: '2026-12-01T10:00:00Z',
  resolved_at: null,
  href: '/sessions/other',
  ...over,
});
const ask = (id: string, kind: SessionAsk['kind'], over: Partial<SessionAsk> = {}): SessionAsk =>
  ({ id, kind, session_id: 'other', surface_session_id: 'other', session_title: null, request_id: id, title: id, asked_at: '2026-12-01T10:00:00Z', expires_at: null, ...over }) as SessionAsk;
const roots = new Map([['worker', 'root-1']]);

describe('botAskPlan', () => {
  test('every decision is answered in the chat, from a thread or from any other session; only pages link', () => {
    const plan = botAskPlan({
      botId: 'ledger',
      roots,
      asks: [ask('grant:1', 'grant'), ask('access:2', 'access')],
      items: [
        item('ask:grant:1', 'grant'),
        item('ask:access:2', 'access'),
        item('call:3', 'approval', { session_id: 'task', href: '/review?id=call:3' }),
        item('ask:question:4', 'question', { session_id: 'worker', href: '/bot/ledger' }),
        item('ask:permission:5', 'permission', { session_id: 'worker', href: '/bot/ledger' }),
        item('review:6', 'review', { href: '/review?id=6' }),
        item('review:10', 'review', { href: '/review?id=10', review_kind: 'output' }),
        item('cr:11', 'change_request', { href: '/review?id=cr:11' }),
        item('ask:grant:7', 'grant', { session_id: null, href: '/settings/access' }),
        item('task:8', 'task_ready'),
        item('ask:question:9', 'question', { bot_id: 'someone-else' }),
      ],
    });
    expect(plan.sessions.map((s) => [s.sessionId, s.root, s.item.id])).toEqual([
      ['worker', 'root-1', 'ask:question:4'],
      ['task', null, 'call:3'],
    ]);
    expect(plan.access.map((a) => a.id)).toEqual(['grant:1', 'access:2']);
    expect(plan.pages.map((p) => p.id)).toEqual(['review:6', 'ask:grant:7']);
    expect(finishedWork(plan.work)).toEqual({ outputs: [{ id: '10', title: 'review:10' }], requests: [{ cr_id: '11', title: 'cr:11' }] });
    expect(plan.missing).toEqual([]);
  });

  test('an access request the asks list lacks draws nothing and is reported', () => {
    const plan = botAskPlan({ botId: 'ledger', roots, asks: [], items: [item('ask:grant:1', 'grant')] });
    expect(plan).toEqual({ sessions: [], access: [], work: [], pages: [], missing: ['ask:grant:1'] });
  });

  test('the asks of a session the chat draws itself are not drawn twice', () => {
    const plan = botAskPlan({
      botId: 'ledger',
      roots: new Map(),
      drawnSessionId: 'dm',
      asks: [ask('grant:1', 'grant', { session_id: 'child', surface_session_id: 'dm' }), ask('grant:2', 'grant')],
      items: [item('ask:question:3', 'question', { session_id: 'dm' }), item('ask:grant:1', 'grant', { session_id: 'child' }), item('ask:grant:2', 'grant')],
    });
    expect(plan.sessions).toEqual([]);
    expect(plan.access.map((a) => a.id)).toEqual(['grant:2']);
  });
});

describe('auditMissesApproval', () => {
  test('an audit read for the last approval does not hold the next one', () => {
    const second = item('call:2', 'approval');
    expect(auditMissesApproval(second, [{ execution_id: '1' }])).toBe(true);
    expect(auditMissesApproval(second, [{ execution_id: '2' }, { execution_id: '1' }])).toBe(false);
    // Not read yet: that read holds it. A question is not in the audit.
    expect(auditMissesApproval(second, undefined)).toBe(false);
    expect(auditMissesApproval(item('ask:question:2', 'question'), [])).toBe(false);
  });
});

describe('workWaitsOnAsk', () => {
  const work = { kind: 'working' as const, key: 'working', at: '', rootId: 'root-2', sessionId: 'worker-2' };
  const access = { sessions: [], access: [ask('access:2', 'access')] };
  test('an access ask hides the work it came after, not work sent later or a named line of another session', () => {
    expect(workWaitsOnAsk(work, access, '2026-12-01T09:59:00Z')).toBe(true);
    expect(workWaitsOnAsk(work, access, '2026-12-01T10:01:00Z')).toBe(false);
    expect(workWaitsOnAsk({ ...work, about: 'Report' }, access, null)).toBe(false);
    expect(workWaitsOnAsk({ ...work, about: 'Report', workSessionId: 'other' }, access, '2026-12-01T10:01:00Z')).toBe(true);
  });
});
