import { afterEach, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import React from 'react';
// @ts-ignore -- this app has no @types/react-test-renderer
import { act, create } from 'react-test-renderer';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { configureKortix, type ChangeRequest, type ChangeRequestDiffResponse } from '@kortix/sdk';

// Drive-style Access Plan A6.9: an accept on the phone names the revision of
// the suggestion the person read: the one the diff on screen was read with,
// never one fetched at the tap. A git change request names none, and its
// merge body stays `{}`, byte for byte. A refusal that says the suggestion
// changed merged nothing: the diff and its revision are read again, and the
// toast says so in one sentence.

// `lib/projects/hooks.ts` imports React Native modules that cannot load under
// `bun test`: every module it imports is replaced, except the ones the diff
// read runs on.
const PROJECTS_DIR = join(import.meta.dir, '../projects');
const hooksSource = readFileSync(join(PROJECTS_DIR, 'hooks.ts'), 'utf8');
const realModules = new Set([
  'react',
  '@tanstack/react-query',
  '@kortix/sdk',
  '@kortix/sdk/react',
  '@/lib/review/use-review',
  '@/lib/session/session-pages',
  '@/lib/session/session-cache-write',
  '@/lib/session/session-tree',
  './poll-policy',
  './projects-client',
]);
for (const [, names, name] of hooksSource.matchAll(/import\s*\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]/gs)) {
  if (realModules.has(name)) continue;
  const values: Record<string, unknown> = {};
  for (const item of names.split(',')) {
    const key = item.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0];
    if (key) values[key] = () => null;
  }
  mock.module(name.startsWith('./') ? join(PROJECTS_DIR, name) : name, () => values);
}

const PERSON = '33333333-2222-4333-8444-555555555555';
const SENTENCE = 'This suggestion changed: review it again before you accept it.';

function cr(overrides: Partial<ChangeRequest>): ChangeRequest {
  return {
    cr_id: 'cr-git',
    project_id: 'p1',
    number: 5,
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
    created_at: '2026-12-12T08:00:00.000Z',
    updated_at: '2026-12-12T08:00:00.000Z',
    ...overrides,
  } as ChangeRequest;
}

const suggestionAt = (revision: number) =>
  cr({
    cr_id: 'cr-person',
    number: 7,
    head_ref: 'held:person',
    metadata: {
      held_change: { base: 'vc_base1', author: { kind: 'user', id: PERSON, label: 'member@example.test' }, reason: 'config_level_insufficient', revision },
    },
  });

const diffOf = (patch: string): ChangeRequestDiffResponse => ({
  cr_id: 'cr-person',
  base_ref: 'main',
  head_ref: 'held:person',
  base_sha: 'vc_base1',
  head_sha: '',
  merge_base: 'vc_base1',
  files: [{ path: 'agents/scout.yaml', status: 'modified', additions: 1, deletions: 0 } as ChangeRequestDiffResponse['files'][number]],
  files_changed: 1,
  additions: 1,
  deletions: 0,
  patch,
});

type Call = { method: string; path: string; body: string | undefined };
const calls: Call[] = [];
/** What the detail route answers; the diff route answers `patch`; the merge route answers `answer()`. */
let current: ChangeRequest = suggestionAt(2);
let patch = '+description: rev 1\n';
let answer: () => Response = () => Response.json({ ok: true });

configureKortix({ backendUrl: 'https://api.example.test/v1', getToken: async () => 'synthetic-token' });
const nativeFetch = globalThis.fetch;
beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      const method = init?.method ?? 'GET';
      calls.push({ method, path: url.pathname, body: typeof init?.body === 'string' ? init.body : undefined });
      if (method === 'POST') return answer();
      if (url.pathname.endsWith('/diff')) return Response.json(diffOf(patch));
      return Response.json({ change_request: current });
    },
    { preconnect: nativeFetch.preconnect },
  ) as typeof fetch;
});

let hooks: typeof import('../projects/hooks');
let review: typeof import('./use-review');
let meta: typeof import('./review-meta');
let verdicts: typeof import('./review-verdict');
beforeAll(async () => {
  hooks = await import('../projects/hooks');
  review = await import('./use-review');
  meta = await import('./review-meta');
  verdicts = await import('./review-verdict');
});

let tree: { unmount: () => void } | undefined;
beforeEach(() => {
  calls.length = 0;
  current = suggestionAt(2);
  patch = '+description: rev 1\n';
  answer = () => Response.json({ ok: true });
});
afterEach(async () => {
  if (tree) await act(async () => tree!.unmount());
  tree = undefined;
});

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
const reads = () => calls.filter((c) => c.method === 'GET').map((c) => c.path.split('/').slice(-2).join('/'));
const posts = () => calls.filter((c) => c.method === 'POST');

/** The review sheet's reads: the diff of `crId`, and the verdict mutation. */
async function mount(crId: string, headRef: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const errors: unknown[] = [];
  let shown: ChangeRequestDiffResponse | undefined;
  let verdict!: ReturnType<typeof review.useReviewVerdict>;
  let capture!: ReturnType<typeof review.useReviewedAccept>;
  function Sheet() {
    shown = hooks.useChangeRequestDiff('p1', crId, headRef).data;
    verdict = review.useReviewVerdict('p1', { onError: (error) => errors.push(error) });
    capture = review.useReviewedAccept('p1');
    return null;
  }
  await act(async () => {
    tree = create(React.createElement(QueryClientProvider, { client }, React.createElement(Sheet)));
  });
  await settle();
  /** The tap (or swipe) that starts the confirm or Undo window: it captures the revision on screen. */
  const decide = () => capture(`cr:${crId}`, 'approve');
  /** The send at the end of the window, with what the decision captured. */
  const send = (reviewed: ReturnType<typeof decide>) =>
    act(async () => {
      await verdict
        .mutateAsync({
          itemId: `cr:${crId}`,
          verdict: 'approve',
          kind: 'change',
          plan: verdicts.planReviewVerdict(`cr:${crId}`, 'approve', undefined, reviewed)!,
        })
        .catch(() => undefined);
    });
  const accept = () => send(decide());
  /** The diff read again, record first, as a refetch or an invalidation reads it. */
  const reread = async () => {
    await act(async () => {
      await client.refetchQueries({ queryKey: review.changeRequestDiffKey('p1', crId), exact: true });
    });
    await settle();
  };
  return { client, errors, shown: () => shown, accept, decide, send, reread, capture: () => capture };
}

describe('an accept on the phone', () => {
  test("flag off: a git change request reads its diff alone, and its merge body is `{}`, byte for byte", async () => {
    current = cr({});
    const view = await mount('cr-git', 'feature/x');
    expect(reads()).toEqual(['cr-git/diff']);
    expect(view.shown()?.patch).toBe('+description: rev 1\n');
    await view.accept();
    expect(posts()).toEqual([{ method: 'POST', path: '/v1/workspaces/p1/change-requests/cr-git/merge', body: '{}' }]);
  });

  test('a suggestion is read before its diff, and the accept names that revision', async () => {
    const view = await mount('cr-person', 'held:person');
    expect(reads()).toEqual(['change-requests/cr-person', 'cr-person/diff']);
    // Readers get the diff; the revision stays in the cache entry.
    expect(view.shown()?.patch).toBe('+description: rev 1\n');
    // The author writes again before the tap: nothing reads at the tap.
    current = suggestionAt(3);
    calls.length = 0;
    await view.accept();
    expect(reads().filter((r) => r !== 'review-items/p1')).not.toContain('change-requests/cr-person');
    expect(posts().map((c) => c.body)).toEqual(['{"expected_revision":2}']);
  });

  test('no diff read yet: the accept names no revision (the server asks for one; nothing unseen is accepted)', async () => {
    const view = await mount('cr-person', 'held:person');
    // Another suggestion, whose diff this phone never read.
    const reviewed = view.capture()('cr:cr-unread', 'approve');
    expect(reviewed).toEqual({ expectedRevision: undefined });
    // Only a change request's accept captures anything.
    expect(view.capture()('cr:cr-person', 'dismiss')).toBeUndefined();
    expect(view.capture()('rv-1', 'approve')).toBeUndefined();
    const plan = verdicts.planReviewVerdict('cr:cr-unread', 'approve', undefined, reviewed)!;
    calls.length = 0;
    await review.runReviewVerdictCall('p1', plan);
    expect(posts()).toEqual([{ method: 'POST', path: '/v1/workspaces/p1/change-requests/cr-unread/merge', body: '{}' }]);
  });

  test('a re-read of the diff inside the confirm or Undo window does not change the revision sent', async () => {
    const view = await mount('cr-person', 'held:person');
    // The person taps Merge (or swipes) on revision 2: the window starts.
    const reviewed = view.decide();
    expect(reviewed).toEqual({ expectedRevision: 2 });
    // Inside the window the author writes again and the diff is read again: revision 3.
    current = suggestionAt(3);
    patch = '+description: rev 2\n';
    await view.reread();
    expect(view.shown()?.patch).toBe('+description: rev 2\n');
    expect(review.reviewedRevision(view.client, 'p1', 'cr-person')).toBe(3);
    answer = () =>
      Response.json(
        { error: 'Change request #7 changed since revision 2: it is at revision 3. Nothing was merged.', code: 'suggestion_changed', revision: 3 },
        { status: 409 },
      );
    calls.length = 0;
    await view.send(reviewed);
    await settle();
    // The send names what the person saw, so the server refuses and nothing merges.
    expect(posts().map((c) => c.body)).toEqual(['{"expected_revision":2}']);
    expect(view.errors).toHaveLength(1);
    expect(meta.reviewVerdictError(view.errors[0])).toBe(SENTENCE);
  });

  test('a send with no capture never reads the cached revision: the body is `{}`', async () => {
    const view = await mount('cr-person', 'held:person');
    expect(review.reviewedRevision(view.client, 'p1', 'cr-person')).toBe(2);
    calls.length = 0;
    await view.send(undefined);
    expect(posts().map((c) => c.body)).toEqual(['{}']);
  });

  for (const [status, code] of [
    [409, 'suggestion_changed'],
    [400, 'expected_revision_required'],
  ] as const) {
    test(`${status} ${code}: nothing merged; the diff is read again with its record, the toast says so, and the next accept names the new revision`, async () => {
      const view = await mount('cr-person', 'held:person');
      current = suggestionAt(3);
      patch = '+description: rev 2\n';
      answer = () =>
        Response.json(
          { error: 'Change request #7 changed since revision 2: it is at revision 3. Nothing was merged.', code, revision: 3 },
          { status },
        );
      calls.length = 0;
      await view.accept();
      await settle();
      expect(posts().map((c) => c.body)).toEqual(['{"expected_revision":2}']);
      expect(view.errors).toHaveLength(1);
      expect(meta.reviewVerdictError(view.errors[0])).toBe(SENTENCE);
      const after = reads();
      expect(after.at(-1)).toBe('cr-person/diff');
      expect(after.at(-2)).toBe('change-requests/cr-person');
      expect(view.shown()?.patch).toBe('+description: rev 2\n');

      answer = () => Response.json({ ok: true });
      await view.accept();
      expect(posts().map((c) => c.body)).toEqual(['{"expected_revision":2}', '{"expected_revision":3}']);
    });
  }
});

describe('reviewVerdictError', () => {
  test('any other refusal shows the server sentence; no message falls back', () => {
    const refusal = Object.assign(new Error('Accepting this suggestion needs write on /Agents/scout.yaml.'), {
      status: 403,
      code: 'config_level_insufficient',
    });
    expect(meta.reviewVerdictError(refusal)).toBe('Accepting this suggestion needs write on /Agents/scout.yaml.');
    expect(meta.reviewVerdictError(undefined)).toBe('The review action failed');
  });
});
