import { afterAll, beforeEach, expect, test } from 'bun:test';
import { configureKortix, isSuggestionReviewStale, type ChangeRequest } from '@kortix/sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, create } from 'react-test-renderer';

import { ProjectFilesProvider } from '../context';
import { changeRequestKeys, useChangeRequest, useChangeRequestDiff, useChangeRequestMergePreview, useMergeChangeRequest } from './use-change-requests';

// Drive-style Access Plan A6.9: with `path_access` on, an accept names the
// revision the reviewer read (`expected_revision`): the revision of the change
// request read BEFORE the diff on screen, never one read at the click. A git
// change request has no revision, and its merge body stays `{}`, byte for
// byte. A refusal that says the suggestion changed reads it again.

const PERSON = '33333333-2222-4333-8444-555555555555';
const base = {
  account_id: 'a1',
  project_id: 'p1',
  number: 7,
  title: 'Synthetic suggestion',
  description: '',
  base_ref: 'main',
  status: 'open',
  origin_session_id: null,
  created_by: PERSON,
  metadata: {},
  created_at: '2026-12-12T08:00:00.000Z',
  updated_at: '2026-12-12T08:00:00.000Z',
} as const;
const gitRequest = { ...base, cr_id: 'cr-git', head_ref: 'session/footer' } as unknown as ChangeRequest;
const suggestionAt = (revision: number) =>
  ({
    ...base,
    cr_id: 'cr-person',
    head_ref: 'held:person',
    metadata: {
      held_change: {
        base: 'vc_base1',
        author: { kind: 'person', id: PERSON, label: 'member@example.test' },
        reason: 'config_level_insufficient',
        detail: null,
        revision,
      },
    },
  }) as unknown as ChangeRequest;
const diffOf = (patch: string) => ({
  cr_id: 'cr',
  base_ref: 'main',
  head_ref: 'held:person',
  base_sha: 'vc_base1',
  head_sha: '',
  merge_base: 'vc_base1',
  files: [{ path: 'agents/scout.yaml', status: 'modified', additions: 1, deletions: 1 }],
  files_changed: 1,
  additions: 1,
  deletions: 1,
  patch,
});
const merged = {
  merge: { merge_commit_sha: 'vc_new', fast_forward: true, base_sha_before: 'vc_base1', base_sha_after: 'vc_new' },
};

const calls: Array<{ method: string; path: string; body: string | undefined }> = [];
/** What each GET of the change request answers, and what the diff shows. */
let current: ChangeRequest = gitRequest;
let patch = '+description: rev 1\n';
let preview = { is_up_to_date: false, can_merge: true, conflicts: [] as string[] };
let answer: () => Response = () => Response.json({ ...merged, change_request: current });
configureKortix({
  backendUrl: 'http://api.example.test/v1',
  getToken: async () => 'synthetic',
  fetch: async (input, init) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const method = (init?.method ?? 'GET').toUpperCase();
    calls.push({ method, path: url.pathname, body: typeof init?.body === 'string' ? init.body : undefined });
    if (method === 'POST') return answer();
    if (url.pathname.endsWith('/diff')) return Response.json(diffOf(patch));
    if (url.pathname.endsWith('/merge-preview')) return Response.json(preview);
    return Response.json({ change_request: current });
  },
});
afterAll(() => configureKortix({ backendUrl: '', getToken: async () => null }));
beforeEach(() => {
  calls.length = 0;
  patch = '+description: rev 1\n';
  preview = { is_up_to_date: false, can_merge: true, conflicts: [] };
  answer = () => Response.json({ ...merged, change_request: current });
});

type Merge = ReturnType<typeof useMergeChangeRequest>;

async function mount(crId: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let merge: Merge | undefined;
  let shown: string | undefined;
  function Probe() {
    useChangeRequest(crId);
    shown = useChangeRequestDiff(crId).data?.patch;
    merge = useMergeChangeRequest();
    return null;
  }
  let renderer: ReturnType<typeof create> | undefined;
  await act(async () => {
    renderer = create(
      <QueryClientProvider client={client}>
        <ProjectFilesProvider value={{ projectId: 'p1', ref: 'main' }}>
          <Probe />
        </ProjectFilesProvider>
      </QueryClientProvider>,
    );
  });
  await settle();
  return {
    client,
    merge: () => merge!,
    shown: () => shown,
    unmount: async () => {
      await act(async () => renderer?.unmount());
      client.clear();
    },
  };
}

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
const reads = () => calls.filter((c) => c.method === 'GET').map((c) => c.path.split('/').slice(-2).join('/'));
const posts = () => calls.filter((c) => c.method === 'POST');

test("flag off: a git change request's merge body is `{}`, byte for byte, as before", async () => {
  current = gitRequest;
  const view = await mount('cr-git');
  await act(async () => {
    await view.merge().mutateAsync('cr-git');
  });
  expect(posts()).toEqual([{ method: 'POST', path: '/v1/workspaces/p1/change-requests/cr-git/merge', body: '{}' }]);
  await view.unmount();
});

test('a suggestion is read before its diff, and its merge names that revision', async () => {
  current = suggestionAt(2);
  const view = await mount('cr-person');
  // The diff's own read of the record comes right before the diff (the detail query reads it too).
  expect(reads().slice(-2)).toEqual(['change-requests/cr-person', 'cr-person/diff']);
  expect(view.shown()).toBe('+description: rev 1\n');
  await act(async () => {
    await view.merge().mutateAsync('cr-person');
  });
  expect(posts()).toEqual([
    { method: 'POST', path: '/v1/workspaces/p1/change-requests/cr-person/merge', body: '{"expected_revision":2}' },
  ]);
  await view.unmount();
});

test('a later read of the change request (its 8 s poll) does not move the revision: the merge names the one paired with the diff on screen', async () => {
  current = suggestionAt(2);
  const view = await mount('cr-person');
  // The author writes again; the detail poll reads revision 3, the diff on screen still shows revision 2.
  current = suggestionAt(3);
  await act(async () => {
    await view.client.refetchQueries({ queryKey: changeRequestKeys.detail('p1', 'cr-person'), exact: true });
  });
  expect(view.client.getQueryData<{ change_request: ChangeRequest }>(changeRequestKeys.detail('p1', 'cr-person'))?.change_request).toEqual(suggestionAt(3));
  await act(async () => {
    await view.merge().mutateAsync('cr-person').catch(() => undefined);
  });
  expect(posts().map((c) => c.body)).toEqual(['{"expected_revision":2}']);
  await view.unmount();
});

test('409 suggestion_changed: nothing merged; the change request and then its diff are read again, and the next merge names the new revision', async () => {
  current = suggestionAt(2);
  const view = await mount('cr-person');
  current = suggestionAt(3);
  patch = '+description: rev 2\n';
  answer = () =>
    Response.json(
      { error: 'Change request #7 changed since revision 2: it is at revision 3. Nothing was merged.', code: 'suggestion_changed', revision: 3 },
      { status: 409 },
    );
  calls.length = 0;
  let error: unknown;
  await act(async () => {
    error = await view.merge().mutateAsync('cr-person').then(() => undefined, (err: unknown) => err);
  });
  await settle();
  expect(isSuggestionReviewStale(error)).toBe(true);
  expect(posts().map((c) => c.body)).toEqual(['{"expected_revision":2}']);
  // Read again, record first: the new pair is revision 3 with the diff that shows it.
  const after = reads();
  expect(after.at(-1)).toBe('cr-person/diff');
  expect(after.at(-2)).toBe('change-requests/cr-person');
  expect(view.shown()).toBe('+description: rev 2\n');

  answer = () => Response.json({ ...merged, change_request: current });
  await act(async () => {
    await view.merge().mutateAsync('cr-person');
  });
  expect(posts().map((c) => c.body)).toEqual(['{"expected_revision":2}', '{"expected_revision":3}']);
  await view.unmount();
});

test('400 expected_revision_required reads the suggestion again too', async () => {
  current = suggestionAt(1);
  const view = await mount('cr-person');
  answer = () =>
    Response.json(
      { error: 'Change request #7 is a suggestion at revision 1: name the revision you read (expected_revision). Nothing was merged.', code: 'expected_revision_required', revision: 1 },
      { status: 400 },
    );
  calls.length = 0;
  await act(async () => {
    await view.merge().mutateAsync('cr-person').catch(() => undefined);
  });
  await settle();
  expect(reads()).toContain('cr-person/diff');
  await view.unmount();
});

test('a revision captured earlier (the swipe deck, at the swipe) wins over a later read of the diff', async () => {
  current = suggestionAt(2);
  const view = await mount('cr-person');
  // During the Undo window a refetch reads revision 3; the reviewer saw revision 2.
  current = suggestionAt(3);
  await act(async () => {
    await view.client.refetchQueries({ queryKey: changeRequestKeys.diff('p1', 'cr-person'), exact: true });
  });
  await act(async () => {
    await view.merge().mutateAsync({ crId: 'cr-person', expectedRevision: 2 }).catch(() => undefined);
  });
  expect(posts()).toEqual([
    { method: 'POST', path: '/v1/workspaces/p1/change-requests/cr-person/merge', body: '{"expected_revision":2}' },
  ]);
  await view.unmount();
});

test('a capture with no revision (a git change request, or no diff read at the swipe) sends `{}`, never the cached one', async () => {
  current = suggestionAt(2);
  const view = await mount('cr-person');
  await act(async () => {
    await view.merge().mutateAsync({ crId: 'cr-person', expectedRevision: undefined }).catch(() => undefined);
  });
  expect(posts()).toEqual([{ method: 'POST', path: '/v1/workspaces/p1/change-requests/cr-person/merge', body: '{}' }]);
  await view.unmount();
});

/** The merge preview as a surface reads it, and the merge beside it. */
async function mountPreview() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let merge: Merge | undefined;
  let conflicts: string[] | undefined;
  function Probe() {
    conflicts = useChangeRequestMergePreview('cr-held').data?.conflicts;
    merge = useMergeChangeRequest();
    return null;
  }
  let renderer: ReturnType<typeof create> | undefined;
  await act(async () => {
    renderer = create(
      <QueryClientProvider client={client}>
        <ProjectFilesProvider value={{ projectId: 'p1', ref: 'main' }}>
          <Probe />
        </ProjectFilesProvider>
      </QueryClientProvider>,
    );
  });
  await settle();
  return {
    client,
    merge: (crId: string) => merge?.mutateAsync(crId).catch(() => undefined),
    conflicts: () => conflicts,
    unmount: async () => {
      await act(async () => renderer?.unmount());
      client.clear();
    },
  };
}

test('a change that read as ready and is refused for a conflict: the preview is read again, so the surface shows the conflict', async () => {
  const view = await mountPreview();
  expect(view.conflicts()).toEqual([]);
  preview = { is_up_to_date: false, can_merge: false, conflicts: ['skills/notes/SKILL.md'] };
  answer = () => Response.json({ error: 'conflict', code: 'MERGE_CONFLICT', conflicts: preview.conflicts }, { status: 409 });
  await act(async () => {
    await view.merge('cr-held');
  });
  await settle();
  expect(view.conflicts()).toEqual(['skills/notes/SKILL.md']);
  await view.unmount();
});

test('a conflict is read again on a timer until it is resolved; a ready change is not', async () => {
  const interval = (view: Awaited<ReturnType<typeof mountPreview>>) => {
    const query = view.client.getQueryCache().find({ queryKey: changeRequestKeys.preview('p1', 'cr-held') });
    const every = query?.observers[0]?.options.refetchInterval;
    return query && typeof every === 'function' ? every(query) : every;
  };
  const ready = await mountPreview();
  expect(interval(ready)).toBe(false);
  await ready.unmount();
  preview = { is_up_to_date: false, can_merge: false, conflicts: ['skills/notes/SKILL.md'] };
  const conflicted = await mountPreview();
  expect(interval(conflicted)).toBe(8_000);
  await conflicted.unmount();
});
