import { describe, expect, test } from 'bun:test';
import type { ChangeRequest, ReviewItem } from '@kortix/sdk';

import {
  anchorChangeRequests,
  canRevertChangeRequest,
  changeRequestStatusLabel,
  sessionChangeRequests,
  summarizeSessionChanges,
  type ChangeItem,
} from './session-change-requests';

function change(id: string, over: Partial<ReviewItem> & { number?: number } = {}): ReviewItem {
  const { number, ...rest } = over;
  return {
    id,
    kind: 'change',
    status: 'needs_you',
    title: `CR ${id}`,
    createdAt: '2026-09-27T10:00:00.000Z',
    sessionId: 'ps-1',
    detail: { crId: id.slice(3), number, whatChanged: [], impact: '', verification: [] },
    ...rest,
  } as ReviewItem;
}

describe('sessionChangeRequests', () => {
  test('keeps only this session’s change requests, oldest first', () => {
    const items = [
      change('cr:b', { createdAt: '2026-09-27T12:00:00.000Z' }),
      change('cr:other', { sessionId: 'ps-2' }),
      { ...change('rv-1'), kind: 'approval' } as ReviewItem,
      change('cr:a', { createdAt: '2026-09-27T09:00:00.000Z' }),
    ];
    expect(sessionChangeRequests(items, 'ps-1').map((item) => item.id)).toEqual(['cr:a', 'cr:b']);
  });

  test('no project session or no items → none', () => {
    expect(sessionChangeRequests([change('cr:a')], undefined)).toEqual([]);
    expect(sessionChangeRequests(undefined, 'ps-1')).toEqual([]);
  });
});

describe('changeRequestStatusLabel', () => {
  test('names the number and the state, in web’s words', () => {
    expect(changeRequestStatusLabel(change('cr:a', { number: 8 }))).toBe('Change request #8 · Waiting for you');
    expect(changeRequestStatusLabel(change('cr:a', { number: 8, status: 'approved' }))).toBe('Change request #8 · Applied');
    expect(changeRequestStatusLabel(change('cr:a', { number: 8, status: 'rejected' }))).toBe('Change request #8 · Closed');
    expect(changeRequestStatusLabel(change('cr:a', { status: 'changes_requested' }))).toBe('Change request · Changes requested');
  });
});

// Config Volume P1.8: the row reads the request's `merge_mode`, `auto_merge` and `revert`.
function record(over: Partial<ChangeRequest>): ChangeRequest {
  return { cr_id: 'a', number: 8, status: 'open', base_ref: 'main', ...over } as ChangeRequest;
}
const autoMerge = (status: 'held' | 'checking', reason: string | null): ChangeRequest['auto_merge'] => ({
  status,
  code: status === 'held' ? 'CR_AUTOMERGE_NOT_PERMITTED' : null,
  reason,
  agent: 'kortix',
  head_commit_sha: null,
  checked_at: '2026-12-04T08:01:00.000Z',
});
const revert = { commit_sha: '9f8e7d6c5b4a3210', reverted_by: 'u-1', reverted_at: '2026-12-04T09:00:00.000Z' };

describe('changeRequestStatusLabel with the request', () => {
  const approved = change('cr:a', { number: 8, status: 'approved' });

  test('a request auto-merge merged reads "Merged automatically"', () => {
    expect(changeRequestStatusLabel(approved, record({ status: 'merged', merge_mode: 'auto' }))).toBe(
      'Change request #8 · Merged automatically',
    );
  });

  test('a reverted request reads "Reverted" with the revert commit', () => {
    expect(changeRequestStatusLabel(approved, record({ status: 'merged', merge_mode: 'auto', revert }))).toBe(
      'Change request #8 · Reverted in commit 9f8e7d6',
    );
  });

  test('a held request names the reason, in the CLI’s words', () => {
    expect(
      changeRequestStatusLabel(change('cr:a', { number: 8 }), record({ auto_merge: autoMerge('held', 'Needs a person.') })),
    ).toBe('Change request #8 · Waits for a person to review and merge it. Needs a person.');
  });

  test('a held request says what happens next, as the CLI and web do', () => {
    const held = (reason: string, over: { code?: string; retryable?: boolean }) =>
      changeRequestStatusLabel(change('cr:a', { number: 8 }), record({ auto_merge: { ...autoMerge('held', reason)!, ...over } }));
    expect(held('The check could not run.', { retryable: true })).toBe(
      'Change request #8 · Not merged yet. It is checked again on the next push. The check could not run.',
    );
    expect(held('kortix.yaml does not parse.', { code: 'MANIFEST_INVALID' })).toBe(
      'Change request #8 · Not merged. Fix it and push: the push checks it again. kortix.yaml does not parse.',
    );
    expect(held('Two edits meet.', { code: 'MERGE_CONFLICT' })).toBe(
      'Change request #8 · Not merged. Fix it and push: the push checks it again. Two edits meet.',
    );
    expect(held('A key is in the diff.', { code: 'CR_SECRET_DETECTED' })).toBe(
      'Change request #8 · Not merged. Fix it and push: the push checks it again. A key is in the diff.',
    );
  });

  test('a request a run checks now reads "Checking"', () => {
    expect(changeRequestStatusLabel(change('cr:a', { number: 8 }), record({ auto_merge: autoMerge('checking', null) }))).toBe(
      'Change request #8 · Checking',
    );
  });

  test('a request a person merged keeps the plain word', () => {
    expect(changeRequestStatusLabel(approved, record({ status: 'merged' }))).toBe('Change request #8 · Applied');
  });
});

describe('canRevertChangeRequest', () => {
  test('only a merged, not reverted request, to a viewer who may merge', () => {
    const merged = record({ status: 'merged', merge_mode: 'auto' });
    expect(canRevertChangeRequest(merged, true)).toBe(true);
    expect(canRevertChangeRequest(merged, false)).toBe(false);
    expect(canRevertChangeRequest({ ...merged, revert }, true)).toBe(false);
    expect(canRevertChangeRequest(record({}), true)).toBe(false);
    expect(canRevertChangeRequest(undefined, true)).toBe(false);
  });
});

describe('anchorChangeRequests', () => {
  const at = (iso: string) => Date.parse(iso);
  const turns = [
    { key: 't1', startedAt: at('2026-09-27T10:00:00.000Z') },
    { key: 't2', startedAt: at('2026-09-27T11:00:00.000Z') },
    { key: 't3', startedAt: at('2026-09-27T12:00:00.000Z') },
  ];

  test('anchors each change request to the turn that was running when it opened (web anchor-outcomes)', () => {
    const items = [
      change('cr:a', { createdAt: '2026-09-27T10:30:00.000Z' }),
      change('cr:b', { createdAt: '2026-09-27T11:05:00.000Z' }),
      change('cr:c', { createdAt: '2026-09-27T11:10:00.000Z' }),
    ];
    const byTurn = anchorChangeRequests(sessionChangeRequests(items, 'ps-1'), turns);
    expect(byTurn.get('t1')?.map((item) => item.id)).toEqual(['cr:a']);
    expect(byTurn.get('t2')?.map((item) => item.id)).toEqual(['cr:b', 'cr:c']);
    // The newest turn did not open one: no card follows the thread to its end.
    expect(byTurn.has('t3')).toBe(false);
  });

  test('nothing is dropped: before the first turn → first, after the last → last', () => {
    const items = [
      change('cr:early', { createdAt: '2026-09-27T09:00:00.000Z' }),
      change('cr:late', { createdAt: '2026-09-27T13:00:00.000Z' }),
    ];
    const byTurn = anchorChangeRequests(sessionChangeRequests(items, 'ps-1'), turns);
    expect(byTurn.get('t1')?.map((item) => item.id)).toEqual(['cr:early']);
    expect(byTurn.get('t3')?.map((item) => item.id)).toEqual(['cr:late']);
  });

  test('turn order does not matter, and a turn with no start time is skipped', () => {
    const items = [change('cr:a', { createdAt: '2026-09-27T11:30:00.000Z' })];
    const byTurn = anchorChangeRequests(sessionChangeRequests(items, 'ps-1'), [turns[2], { key: 'x', startedAt: null }, turns[1], turns[0]]);
    expect(byTurn.get('t2')?.map((item) => item.id)).toEqual(['cr:a']);
  });

  test('no turns → no anchors', () => {
    expect(anchorChangeRequests(sessionChangeRequests([change('cr:a')], 'ps-1'), []).size).toBe(0);
  });
});

describe('summarizeSessionChanges', () => {
  const item = (id: string, status: ReviewItem['status'] = 'needs_you') => change(`cr:${id}`, { status }) as ChangeItem;
  const ids = (items: ChangeItem[] | undefined) => items?.map((entry) => entry.detail.crId);

  test('no change request → nothing to show', () => {
    expect(summarizeSessionChanges([])).toBeNull();
  });

  test('puts what waits on the viewer first, both lists newest first', () => {
    const summary = summarizeSessionChanges([item('old'), item('merged', 'approved'), item('new'), item('closed', 'rejected')]);
    expect(ids(summary?.needsYou)).toEqual(['new', 'old']);
    expect(ids(summary?.others)).toEqual(['closed', 'merged']);
    expect(summary?.state).toBe('needs_you');
  });

  test('one that auto-merge checks waits on nobody yet', () => {
    const checking = (crId: string) => (crId === 'a' ? record({ auto_merge: autoMerge('checking', null) }) : undefined);
    const summary = summarizeSessionChanges([item('a')], checking);
    expect(summary?.needsYou).toEqual([]);
    expect(summary?.state).toBe('checking');
    expect(summarizeSessionChanges([item('a'), item('b')], checking)?.state).toBe('needs_you');
  });

  test('else an open one names the state, then the newest outcome', () => {
    const state = (...items: ChangeItem[]) => summarizeSessionChanges(items)?.state;
    expect(state(item('a', 'waiting'), item('b', 'approved'))).toBe('open');
    expect(state(item('a', 'changes_requested'), item('b', 'approved'))).toBe('changes_requested');
    expect(state(item('a', 'rejected'), item('b', 'approved'))).toBe('applied');
    expect(state(item('a', 'approved'), item('b', 'dismissed'))).toBe('closed');
  });
});
