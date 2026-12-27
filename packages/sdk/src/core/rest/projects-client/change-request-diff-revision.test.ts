// Drive-style Access Plan A6.9: an accept names the revision the reviewer read
// (`expected_revision`), and that revision is the one paired with the diff the
// reviewer saw. `getChangeRequestDiffWithRevision` reads the change request
// before its diff, so the revision is never newer than the diff: a merge with
// it accepts what the diff shows, or answers 409 `suggestion_changed`.
// `isSuggestionReviewStale` names the two refusals that mean "read it again".
import { beforeEach, expect, mock, test } from 'bun:test';
import { ApiError } from '../../http/api-client';
import { configureKortix } from '../../http/config';
import {
  getChangeRequestDiffWithRevision,
  isSuggestionReviewStale,
  mergeChangeRequest,
  type ChangeRequest,
  type ChangeRequestDiffResponse,
  type ChangeRequestDiffWithRevision,
} from './change-requests';

const W = 'W1';
const PERSON = '33333333-2222-4333-8444-555555555555';

function cr(over: Partial<ChangeRequest>): ChangeRequest {
  return {
    cr_id: 'cr-0',
    account_id: 'A1',
    project_id: W,
    number: 1,
    title: 'Synthetic change',
    description: '',
    base_ref: 'main',
    head_ref: 'feature/x',
    status: 'open',
    head_commit_sha: null,
    base_commit_sha: null,
    origin_session_id: null,
    created_by: PERSON,
    merged_at: null,
    merged_by: null,
    merge_commit_sha: null,
    closed_at: null,
    closed_by: null,
    metadata: {},
    created_at: '2026-12-12T10:00:00.000Z',
    updated_at: '2026-12-12T10:00:00.000Z',
    ...over,
  };
}

const record = (revision: number) => ({
  base: 'vc_base1',
  author: { kind: 'person', id: PERSON, label: 'member@example.test' },
  reason: 'config_level_insufficient',
  detail: null,
  revision,
});
const suggestionAt = (revision: number) =>
  cr({ cr_id: 'cr-person', number: 7, head_ref: 'held:person', metadata: { held_change: record(revision) } });
const gitRequest = cr({ cr_id: 'cr-git', number: 5, head_ref: 'feature/x' });

const diff: ChangeRequestDiffResponse = {
  cr_id: 'cr-person',
  base_ref: 'main',
  head_ref: 'held:person',
  base_sha: 'vc_base1',
  head_sha: '',
  merge_base: 'vc_base1',
  files: [{ path: 'agents/scout.yaml', status: 'modified', additions: 1, deletions: 1 } as ChangeRequestDiffResponse['files'][number]],
  files_changed: 1,
  additions: 1,
  deletions: 1,
  patch: '--- a/agents/scout.yaml\n+++ b/agents/scout.yaml\n',
};

let calls: { url: string; method: string; body: string | undefined }[] = [];
/** The change request each detail read answers; the diff route answers `diff`. */
let current: ChangeRequest = suggestionAt(2);

beforeEach(() => {
  calls = [];
  current = suggestionAt(2);
  globalThis.fetch = mock(async (url: unknown, opts: { method?: string; body?: string } = {}) => {
    const href = String(url);
    calls.push({ url: href, method: opts.method ?? 'GET', body: opts.body });
    const body = href.endsWith('/diff') ? diff : { change_request: current };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
});

configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });

const DETAIL = (id: string) => `http://test.local/workspaces/${W}/change-requests/${id}`;
const DIFF = (id: string) => `${DETAIL(id)}/diff`;

test("with no record, it reads the change request first and then its diff: the revision is the one read before the diff", async () => {
  const read: ChangeRequestDiffWithRevision = await getChangeRequestDiffWithRevision(W, 'cr-person');
  expect(calls.map((c) => c.url)).toEqual([DETAIL('cr-person'), DIFF('cr-person')]);
  expect(read).toEqual({ diff, revision: 2 });
});

test('with the record the caller read before, it reads only the diff and pairs that record\'s revision', async () => {
  // A later write moved the suggestion to revision 3; the caller's record is at 2.
  current = suggestionAt(3);
  const read = await getChangeRequestDiffWithRevision(W, 'cr-person', { change_request: suggestionAt(2) });
  expect(calls.map((c) => c.url)).toEqual([DIFF('cr-person')]);
  expect(read.revision).toBe(2);
});

test('a git change request has no revision: no `revision` key, so a merge with it names none', async () => {
  expect(await getChangeRequestDiffWithRevision(W, 'cr-git', { change_request: gitRequest })).toEqual({ diff });
  expect(calls.map((c) => c.url)).toEqual([DIFF('cr-git')]);
});

test('a head_ref with no held prefix reads no change request; a held one does', async () => {
  expect(await getChangeRequestDiffWithRevision(W, 'cr-git', { head_ref: 'feature/x' })).toEqual({ diff });
  expect(calls.map((c) => c.url)).toEqual([DIFF('cr-git')]);

  calls = [];
  expect(await getChangeRequestDiffWithRevision(W, 'cr-person', { head_ref: 'held:person' })).toEqual({ diff, revision: 2 });
  expect(calls.map((c) => c.url)).toEqual([DETAIL('cr-person'), DIFF('cr-person')]);
});

test('an empty head_ref (a review item that lacks one) is unknown: the change request is read first', async () => {
  expect(await getChangeRequestDiffWithRevision(W, 'cr-person', { head_ref: '' })).toEqual({ diff, revision: 2 });
  expect(calls.map((c) => c.url)).toEqual([DETAIL('cr-person'), DIFF('cr-person')]);
});

test('a held change with no revision (path_access off) pairs none', async () => {
  const { revision: _none, ...unrevised } = record(1);
  current = cr({ cr_id: 'cr-person', head_ref: 'held:person', metadata: { held_change: unrevised } });
  expect(await getChangeRequestDiffWithRevision(W, 'cr-person')).toEqual({ diff });
});

test('a merge with the revision it paired names it; with none, the body is `{}` as before', async () => {
  const paired = await getChangeRequestDiffWithRevision(W, 'cr-person');
  await mergeChangeRequest(W, 'cr-person', paired.revision === undefined ? undefined : { expected_revision: paired.revision });
  expect(calls.at(-1)).toEqual({ url: `${DETAIL('cr-person')}/merge`, method: 'POST', body: '{"expected_revision":2}' });

  const git = await getChangeRequestDiffWithRevision(W, 'cr-git', { change_request: gitRequest });
  await mergeChangeRequest(W, 'cr-git', git.revision === undefined ? undefined : { expected_revision: git.revision });
  expect(calls.at(-1)).toEqual({ url: `${DETAIL('cr-git')}/merge`, method: 'POST', body: '{}' });
});

test('isSuggestionReviewStale: 409 suggestion_changed and 400 expected_revision_required; no other error', () => {
  const stale = [
    new ApiError('Change request #7 changed since revision 2: it is at revision 3.', { status: 409, code: 'suggestion_changed', details: { revision: 3 } }),
    new ApiError('Change request #7 is a suggestion at revision 3: name the revision you read (expected_revision).', { status: 400, code: 'expected_revision_required', details: { revision: 3 } }),
  ];
  for (const error of stale) expect(isSuggestionReviewStale(error)).toBe(true);
  const other = [
    new ApiError('Another write changed agents/writer.yaml.', { status: 409, code: 'MERGE_CONFLICT' }),
    new ApiError('A person is merging change request #7 right now.', { status: 409, code: 'CR_HELD_MERGE_BUSY' }),
    new ApiError('Self merge', { status: 403, code: 'CR_SELF_MERGE_REFUSED' }),
    new Error('suggestion_changed'),
    { code: 'not_a_refusal' },
    null,
    undefined,
  ];
  for (const error of other) expect(isSuggestionReviewStale(error)).toBe(false);
});
