import { describe, expect, test } from 'bun:test';
import type { ChangeRequest } from '@kortix/sdk';

import { canRevertChangeRequest, changeRequestOutcome, heldMessageKey } from './change-request-outcome';

function cr(over: Partial<ChangeRequest>): ChangeRequest {
  return {
    cr_id: 'cr-1',
    number: 4,
    title: 'Tidy the footer',
    status: 'open',
    base_ref: 'main',
    head_ref: 'session/footer',
    created_at: '2026-12-04T08:00:00.000Z',
    ...over,
  } as ChangeRequest;
}

const held = (
  reason: string | null,
  over: { code?: string | null; retryable?: boolean } = {},
): ChangeRequest['auto_merge'] => ({
  status: 'held',
  code: 'CR_AUTOMERGE_NOT_PERMITTED',
  reason,
  agent: 'kortix',
  head_commit_sha: null,
  checked_at: '2026-12-04T08:01:00.000Z',
  retryable: false,
  ...over,
});

describe('changeRequestOutcome', () => {
  test('a request merged by auto-merge is "merged automatically"', () => {
    expect(changeRequestOutcome(cr({ status: 'merged', merge_mode: 'auto' }))).toEqual({ kind: 'merged', auto: true });
  });

  test('a request a person merged is merged, not automatic', () => {
    expect(changeRequestOutcome(cr({ status: 'merged', merge_mode: 'manual' }))).toEqual({ kind: 'merged', auto: false });
    expect(changeRequestOutcome(cr({ status: 'merged' }))).toEqual({ kind: 'merged', auto: false });
  });

  test('a reverted request names its revert commit, whatever merged it', () => {
    const revert = { commit_sha: 'abcdef1234567890', reverted_by: 'u-1', reverted_at: '2026-12-04T09:00:00.000Z' };
    expect(changeRequestOutcome(cr({ status: 'merged', merge_mode: 'auto', revert }))).toEqual({
      kind: 'reverted',
      commitSha: 'abcdef1234567890',
    });
  });

  test('an open request auto-merge holds carries the reason, the code and whether a push retries it', () => {
    expect(changeRequestOutcome(cr({ auto_merge: held('The agent may not merge config.') }))).toEqual({
      kind: 'held',
      reason: 'The agent may not merge config.',
      code: 'CR_AUTOMERGE_NOT_PERMITTED',
      retryable: false,
    });
    expect(changeRequestOutcome(cr({ auto_merge: held(null, { code: null, retryable: true }) }))).toEqual({
      kind: 'held',
      reason: null,
      code: null,
      retryable: true,
    });
  });

  // The CLI's `crOutcomeLine` (apps/cli/src/commands/cr.ts) says what happens
  // next; the cards say the same sentence.
  test('a held request says what happens next, as `kortix cr show` does', () => {
    const next = (over: { code?: string | null; retryable?: boolean }) => {
      const outcome = changeRequestOutcome(cr({ auto_merge: held('why', over) }));
      if (outcome.kind !== 'held') throw new Error(`not held: ${outcome.kind}`);
      return heldMessageKey(outcome);
    };
    // A retryable hold is checked again on the next push, whatever its code.
    expect(next({ retryable: true })).toBe('heldRetry');
    expect(next({ retryable: true, code: 'MERGE_CONFLICT' })).toBe('heldRetry');
    // The author clears these by pushing a fix.
    expect(next({ code: 'MANIFEST_INVALID' })).toBe('heldFix');
    expect(next({ code: 'MERGE_CONFLICT' })).toBe('heldFix');
    expect(next({ code: 'CR_SECRET_DETECTED' })).toBe('heldFix');
    // Any other hold, and a hold with no code, waits for a person.
    expect(next({ code: 'CR_AUTOMERGE_NOT_PERMITTED' })).toBe('held');
    expect(next({ code: null })).toBe('held');
  });

  test('an open request a run checks now is "checking"', () => {
    const checking = { ...held(null)!, status: 'checking' as const, code: null };
    expect(changeRequestOutcome(cr({ auto_merge: checking }))).toEqual({ kind: 'checking' });
  });

  test('an open request auto-merge never touched, and a closed one, keep their plain state', () => {
    expect(changeRequestOutcome(cr({}))).toEqual({ kind: 'open' });
    expect(changeRequestOutcome(cr({ status: 'closed', auto_merge: held('stale') }))).toEqual({ kind: 'closed' });
  });
});

describe('canRevertChangeRequest', () => {
  const merged = cr({ status: 'merged', merge_mode: 'auto' });

  test('a person who may merge can revert a merged request', () => {
    expect(canRevertChangeRequest(merged, true)).toBe(true);
  });

  test('a reader who may not merge gets no Revert', () => {
    expect(canRevertChangeRequest(merged, false)).toBe(false);
  });

  test('an already reverted, an open or a closed request offers no Revert', () => {
    const revert = { commit_sha: 'abcdef1', reverted_by: 'u-1', reverted_at: '2026-12-04T09:00:00.000Z' };
    expect(canRevertChangeRequest({ ...merged, revert }, true)).toBe(false);
    expect(canRevertChangeRequest(cr({}), true)).toBe(false);
    expect(canRevertChangeRequest(cr({ status: 'closed' }), true)).toBe(false);
  });
});
