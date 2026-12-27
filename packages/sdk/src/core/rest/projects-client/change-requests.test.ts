import { beforeEach, expect, mock, test } from 'bun:test';
import { configureKortix } from '../../http/config';
import {
  closeChangeRequest,
  getChangeRequest,
  getChangeRequestDiffWithRevision,
  listChangeRequests,
  openChangeRequest,
  replyToChangeRequest,
  revertChangeRequest,
  setChangeRequestRisk,
  updateChangeRequest,
  type ChangeRequest,
} from './change-requests';

let calls: { url: string; method: string; body: unknown }[] = [];
let nextResponse: { status: number; body: unknown } = { status: 200, body: {} };

beforeEach(() => {
  calls = [];
  globalThis.fetch = mock(async (url: unknown, opts: { method?: string; body?: string } = {}) => {
    calls.push({ url: String(url), method: opts.method ?? 'GET', body: opts.body ? JSON.parse(opts.body) : undefined });
    return new Response(JSON.stringify(nextResponse.body), {
      status: nextResponse.status,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
});

configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });

test('updateChangeRequest PATCHes the title and description and returns the change request', async () => {
  nextResponse = { status: 200, body: { cr_id: 'cr-1', title: 'New title', description: 'Body' } };
  const cr = await updateChangeRequest('P1', 'cr-1', { title: 'New title', description: 'Body' });
  expect(calls[0]).toEqual({
    url: 'http://test.local/workspaces/P1/change-requests/cr-1',
    method: 'PATCH',
    body: { title: 'New title', description: 'Body' },
  });
  expect(cr.title).toBe('New title');
});

test('updateChangeRequest throws when the change request is not open', async () => {
  nextResponse = { status: 409, body: { error: 'Cannot edit a merged change request' } };
  await expect(updateChangeRequest('P1', 'cr-1', { title: 'x' })).rejects.toThrow('Cannot edit a merged change request');
});

// KRTX-2316: the list is one page; `cursor` continues it.
test('listChangeRequests sends limit and cursor and returns next_cursor', async () => {
  nextResponse = { status: 200, body: { change_requests: [], next_cursor: '51' } };
  const page = await listChangeRequests('P1', 'all', { limit: 100, cursor: '101' });
  expect(calls[0].url).toBe('http://test.local/workspaces/P1/change-requests?status=all&limit=100&cursor=101');
  expect(page.next_cursor).toBe('51');
});

test('listChangeRequests narrows to one agent', async () => {
  nextResponse = { status: 200, body: { change_requests: [] } };
  await listChangeRequests('P1', 'all', { agent: 'builder' });
  expect(calls[0].url).toBe('http://test.local/workspaces/P1/change-requests?status=all&agent=builder');
});

// Config Volume P1.3: a change request an agent opens may merge by itself.
// The response says how it merged, or why it stays open.
test('openChangeRequest returns the auto-merge outcome typed: merge_mode and auto_merge', async () => {
  const autoMerge: NonNullable<ChangeRequest['auto_merge']> = {
    status: 'held',
    code: 'MANIFEST_INVALID',
    reason: 'kortix.yaml is invalid. It stays open for a person to review and merge.',
    agent: 'builder',
    head_commit_sha: 'abc123',
    checked_at: '2026-12-02T00:00:00.000Z',
  };
  nextResponse = { status: 201, body: { cr_id: 'cr-2', status: 'open', auto_merge: autoMerge } };
  const held = await openChangeRequest('P1', { title: 'Change', head_ref: 'session-1' });
  const heldStatus: 'merged' | 'held' | 'checking' | undefined = held.auto_merge?.status;
  expect(heldStatus).toBe('held');
  expect(held.auto_merge?.code).toBe('MANIFEST_INVALID');
  expect(held.merge_mode).toBeUndefined();

  nextResponse = {
    status: 201,
    body: { cr_id: 'cr-3', status: 'merged', merge_mode: 'auto', auto_merge: { ...autoMerge, status: 'merged', code: null, reason: null, head_commit_sha: null } },
  };
  const merged = await openChangeRequest('P1', { title: 'Change', head_ref: 'session-2' });
  const mode: 'manual' | 'auto' | undefined = merged.merge_mode;
  expect(mode).toBe('auto');
  expect(merged.auto_merge?.reason).toBeNull();
});

// Config Volume P1.5: an agent session that opens again while its request is
// open updates that request (200, `updated: true`); a new one answers 201.
test('openChangeRequest says when it updated the open request instead of writing one: updated', async () => {
  nextResponse = { status: 200, body: { cr_id: 'cr-4', number: 4, status: 'open', title: 'Second title', updated: true } };
  const again = await openChangeRequest('P1', { title: 'Second title', head_ref: 'session-4' });
  const updated: boolean | undefined = again.updated;
  expect(updated).toBe(true);
  expect(again.cr_id).toBe('cr-4');

  nextResponse = { status: 201, body: { cr_id: 'cr-5', number: 5, status: 'open', title: 'New' } };
  const created = await openChangeRequest('P1', { title: 'New', head_ref: 'session-5' });
  expect(created.updated).toBeUndefined();
});

// Config Volume P1.6: one call undoes a merged request on its base branch.
test('revertChangeRequest POSTs the revert route and returns the revert record', async () => {
  const record = { commit_sha: 'c3', reverted_by: 'user-1', reverted_at: '2026-12-04T00:00:00.000Z' };
  nextResponse = {
    status: 200,
    body: {
      change_request: { cr_id: 'cr-1', status: 'merged', revert: record },
      revert: { commit_sha: 'c3', merge_commit_sha: 'c2', base_sha_before: 'c2', base_sha_after: 'c3' },
      also_reverted: [{ cr_id: 'cr-0', number: 4 }],
    },
  };
  const result = await revertChangeRequest('P1', 'cr-1');
  expect(calls[0]).toEqual({
    url: 'http://test.local/workspaces/P1/change-requests/cr-1/revert',
    method: 'POST',
    body: {},
  });
  const reverted: { commit_sha: string; reverted_by: string; reverted_at: string } | undefined =
    result.change_request.revert;
  expect(reverted).toEqual(record);
  expect(result.revert.merge_commit_sha).toBe('c2');
  expect(result.revert.base_sha_after).toBe('c3');
  expect(result.also_reverted).toEqual([{ cr_id: 'cr-0', number: 4 }]);

  await revertChangeRequest('P1', 'cr-1', { allow_secrets: true });
  expect(calls[1].body).toEqual({ allow_secrets: true });
});

test('revertChangeRequest throws the server error when the request was already reverted', async () => {
  nextResponse = {
    status: 409,
    body: { error: 'Change request #4 is already reverted.', code: 'CR_ALREADY_REVERTED' },
  };
  await expect(revertChangeRequest('P1', 'cr-1')).rejects.toThrow('Change request #4 is already reverted.');
});

// Type fixtures: `pnpm --filter @kortix/sdk typecheck` rejects this file when
// `ChangeRequest.auto_merge` lacks the `checking` state or `retryable`.
const checkingFixture: NonNullable<ChangeRequest['auto_merge']> = {
  status: 'checking',
  code: null,
  reason: null,
  agent: 'builder',
  head_commit_sha: null,
  checked_at: '2026-12-02T00:00:00.000Z',
};
const transientFixture: NonNullable<ChangeRequest['auto_merge']> = {
  status: 'held',
  code: 'CR_HEAD_NOT_PUSHED',
  reason: 'The pushed commit 0123456789ab is not on branch "session-3".',
  agent: 'builder',
  head_commit_sha: null,
  checked_at: '2026-12-02T00:00:00.000Z',
  retryable: true,
};
void checkingFixture;
void transientFixture;

// Review system C5: a change the review policy dismissed says when and after how many days.
test('getChangeRequest returns auto_dismissed on the change request', async () => {
  nextResponse = {
    status: 200,
    body: { change_request: { cr_id: 'cr-1', status: 'closed', auto_dismissed: { at: '2026-12-08T09:00:00.000Z', after_days: 7 } } },
  };
  const res = await getChangeRequest('P1', 'cr-1');
  const dismissed: { at: string; after_days: number } | null | undefined = res.change_request.auto_dismissed;
  expect(dismissed).toEqual({ at: '2026-12-08T09:00:00.000Z', after_days: 7 });
});

test('replyToChangeRequest POSTs /reply with mode, text and anchors and returns the prompt', async () => {
  nextResponse = { status: 200, body: { sent: true, session_id: 's-1', prompt_id: 'p-1', deduped: false } };
  const res = await replyToChangeRequest('P1', 'cr-1', {
    mode: 'changes',
    text: 'Use net revenue',
    anchors: [{ path: 'data.xlsx', sheet: 'Q1', cell: 'B4', note: 'Gross here' }],
  });
  expect(calls[0]).toEqual({
    url: 'http://test.local/workspaces/P1/change-requests/cr-1/reply',
    method: 'POST',
    body: { mode: 'changes', text: 'Use net revenue', anchors: [{ path: 'data.xlsx', sheet: 'Q1', cell: 'B4', note: 'Gross here' }] },
  });
  expect(res).toEqual({ sent: true, session_id: 's-1', prompt_id: 'p-1', deduped: false });
});

test('replyToChangeRequest throws CR_NO_SESSION when the change has no session', async () => {
  nextResponse = { status: 409, body: { error: 'This change has no session to reply to.', code: 'CR_NO_SESSION' } };
  await expect(replyToChangeRequest('P1', 'cr-1', { mode: 'ask', text: 'Why?' })).rejects.toThrow('no session');
});

test('closeChangeRequest sends the dismiss reason and returns the closed change request', async () => {
  nextResponse = { status: 200, body: { cr_id: 'cr-1', status: 'closed' } };
  const res = await closeChangeRequest('P1', 'cr-1', { reason: 'agent_could_merge', note: 'docs only' });
  expect(calls[0]).toEqual({
    url: 'http://test.local/workspaces/P1/change-requests/cr-1/close',
    method: 'POST',
    body: { reason: 'agent_could_merge', note: 'docs only' },
  });
  expect(res.status).toBe('closed');
});

test('closeChangeRequest without a reason still sends an empty body', async () => {
  nextResponse = { status: 200, body: { cr_id: 'cr-1', status: 'closed' } };
  const res = await closeChangeRequest('P1', 'cr-1');
  expect(calls[0]?.body).toEqual({});
  expect(res.cr_id).toBe('cr-1');
});

test('setChangeRequestRisk PATCHes /risk and throws the refusal', async () => {
  nextResponse = { status: 200, body: { review_item: { review_item_id: 'cr:cr-1', risk: 'high' } } };
  const res = await setChangeRequestRisk('P1', 'cr-1', { level: 'high', note: 'payroll' });
  expect(calls[0]).toEqual({
    url: 'http://test.local/workspaces/P1/change-requests/cr-1/risk',
    method: 'PATCH',
    body: { level: 'high', note: 'payroll' },
  });
  expect(res.review_item.risk).toBe('high');
  nextResponse = { status: 409, body: { error: 'Only a change to documents can be lowered.', code: 'CR_RISK_OVERRIDE_REFUSED', reason: 'not_content' } };
  await expect(setChangeRequestRisk('P1', 'cr-1', { level: 'low' })).rejects.toThrow('can be lowered');
});

// A chat link reads the change request it names: a reader without access gets a plain link, not an error toast.
test('showErrors: false keeps a refused read of a change request and its diff quiet', async () => {
  const errors: unknown[] = [];
  configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok', onError: (error) => errors.push(error) });
  try {
    nextResponse = { status: 403, body: { error: 'Forbidden' } };
    await expect(getChangeRequest('P1', 'cr-1', { showErrors: false })).rejects.toThrow();
    await expect(getChangeRequestDiffWithRevision('P1', 'cr-1', { showErrors: false })).rejects.toThrow();
    await expect(getChangeRequestDiffWithRevision('P1', 'cr-1', { head_ref: 'branch', showErrors: false })).rejects.toThrow();
    expect(errors).toEqual([]);
    await expect(getChangeRequest('P1', 'cr-1')).rejects.toThrow();
    expect(errors).toHaveLength(1);
  } finally {
    configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });
  }
});
