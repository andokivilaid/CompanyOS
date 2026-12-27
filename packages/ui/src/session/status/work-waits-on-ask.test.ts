import { describe, expect, test } from 'bun:test';
import type { SessionAsk, SessionAuditAction } from '@kortix/sdk';

import { turnWaitsOnAsk } from './work-waits-on-ask';

const STARTED = '2026-12-01T10:00:00Z';
const DURING = '2026-12-01T10:01:00Z';
const BEFORE = '2026-12-01T09:59:00Z';
const call = (over: Partial<SessionAuditAction> = {}) =>
  ({ execution_id: 'call-1', status: 'pending_approval', at: DURING, resolved_at: null, ...over }) as SessionAuditAction;
const ask = (over: Partial<SessionAsk> = {}) =>
  ({ id: 'access:1', kind: 'access', session_id: 'mine', surface_session_id: 'mine', asked_at: DURING, ...over }) as SessionAsk;
const waits = (approvals: SessionAuditAction[], access: SessionAsk[] = [], startedAt: string | null = STARTED) =>
  turnWaitsOnAsk({ sessionId: 'mine', startedAt, approvals, access });

describe('turnWaitsOnAsk', () => {
  test('a turn waits on the approval or the access it asked for', () => {
    expect(waits([call()])).toBe('approval');
    expect(waits([], [ask()])).toBe('access');
    expect(waits([], [ask({ id: 'grant:1', kind: 'grant' })])).toBe('access');
    expect(waits([call()], [], null)).toBe('approval');
  });

  test('an answered or expired request holds nothing', () => {
    expect(waits([call({ status: 'ok', resolved_at: DURING })])).toBeNull();
    expect(waits([call({ resolved_at: DURING })])).toBeNull();
    expect(waits([call({ status: 'expired' })])).toBeNull();
    expect(waits([], [])).toBeNull();
  });

  test('a request of another session holds nothing, also when it shows on this page', () => {
    expect(waits([], [ask({ session_id: 'worker' })])).toBeNull();
  });

  test('a turn that began after the request is new work', () => {
    expect(waits([call({ at: BEFORE })], [ask({ asked_at: BEFORE })])).toBeNull();
  });
});
