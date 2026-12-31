/**
 * Drive-style Access Plan A6.9 in the terminal: an accept of a suggestion (a
 * held config change) names the revision the reviewer read, on both screens
 * that merge a change request: Review (`m`) and Approvals (`a`).
 *
 * The screens run their real data halves over the real SDK. The SDK talks to
 * a local `Bun.serve` that plays the API and records every request (the
 * `connector-sheet.test.tsx` pattern; `mock.module` would leak into other
 * test files). Synthetic data only.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { qk } from '@kortix/sdk/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { testRender } from '@opentui/react/test-utils';
import { act } from 'react';

import { initKortix, resetKortixForTest } from '../../kortix.ts';
import { ApprovalsScreen } from '../approvals/approvals-screen.tsx';
import { ReviewScreen } from './review-screen.tsx';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SIZE = { width: 110, height: 30 };
const WS = 'ws-synthetic';
const PERSON = '33333333-2222-4333-8444-555555555555';

interface Recorded {
  method: string;
  path: string;
  body: string;
}

let server: ReturnType<typeof Bun.serve>;
const requests: Recorded[] = [];
/** The suggestion's current revision: each GET of its record and diff answers it. */
let revision = 2;
/** What the merge route answers, given the request body. */
let mergeAnswer: (body: string) => Response;
/** While set, a diff read waits for it: the read lands when the test says so. */
let holdDiff: Promise<void> | null = null;

const base = {
  account_id: 'acc-synthetic',
  project_id: WS,
  description: '',
  base_ref: 'main',
  status: 'open',
  origin_session_id: null,
  created_by: PERSON,
  merged_by: null,
  merged_at: null,
  closed_by: null,
  closed_at: null,
  head_commit_sha: null,
  updated_at: '2026-12-12T08:00:00.000Z',
};

function heldRecord() {
  return {
    ...base,
    cr_id: 'cr-held',
    number: 12,
    title: 'Scout reads the pricing page',
    head_ref: 'held:person',
    created_at: '2026-12-12T08:00:00.000Z',
    metadata: {
      held_change: {
        base: 'vc_base1',
        author: { kind: 'person', id: PERSON, label: 'member@example.test' },
        reason: 'config_level_insufficient',
        detail: null,
        revision,
      },
    },
  };
}

function gitRecord() {
  return {
    ...base,
    cr_id: 'cr-git',
    number: 11,
    title: 'Add the changelog',
    head_ref: 'session/abc',
    created_at: '2026-12-12T07:00:00.000Z',
    metadata: {},
  };
}

/** The diff at the current revision: revision 3 adds a second file. */
function diffOf(crId: string) {
  const held = crId === 'cr-held';
  const files = held
    ? [
        { path: 'agents/scout.yaml', status: 'modified', additions: 1, deletions: 1 },
        ...(revision >= 3 ? [{ path: 'kortix.yaml', status: 'modified', additions: 1, deletions: 0 }] : []),
      ]
    : [{ path: 'CHANGELOG.md', status: 'added', additions: 1, deletions: 0 }];
  const patch = held
    ? [
        'diff --git a/agents/scout.yaml b/agents/scout.yaml',
        '--- a/agents/scout.yaml',
        '+++ b/agents/scout.yaml',
        '@@ -1 +1 @@',
        '-description: old',
        `+description: revision ${revision}`,
        ...(revision >= 3
          ? [
              'diff --git a/kortix.yaml b/kortix.yaml',
              '--- a/kortix.yaml',
              '+++ b/kortix.yaml',
              '@@ -1 +1,2 @@',
              ' name: synthetic',
              '+tools: all',
            ]
          : []),
        '',
      ].join('\n')
    : ['diff --git a/CHANGELOG.md b/CHANGELOG.md', '+++ b/CHANGELOG.md', '@@ -0,0 +1 @@', '+# Changelog', ''].join(
        '\n',
      );
  return {
    cr_id: crId,
    base_ref: 'main',
    head_ref: held ? 'held:person' : 'session/abc',
    base_sha: 'vc_base1',
    head_sha: '',
    merge_base: 'vc_base1',
    files,
    files_changed: files.length,
    additions: files.reduce((sum, f) => sum + f.additions, 0),
    deletions: files.reduce((sum, f) => sum + f.deletions, 0),
    patch,
  };
}

/** The review item the API adapts from a change request (`changeRequestToReviewItem`). */
function reviewItemOf(cr: ReturnType<typeof heldRecord> | ReturnType<typeof gitRecord>) {
  return {
    review_item_id: `cr:${cr.cr_id}`,
    account_id: cr.account_id,
    project_id: cr.project_id,
    origin_session_id: null,
    kind: 'change',
    status: 'needs_you',
    risk: 'medium',
    source: 'web',
    title: cr.title,
    summary: `#${cr.number} · ${cr.head_ref} → ${cr.base_ref}`,
    detail: {
      cr_id: cr.cr_id,
      number: cr.number,
      base_ref: cr.base_ref,
      head_ref: cr.head_ref,
      description: cr.description,
      requested_changes: [],
    },
    agent: '',
    created_by: cr.created_by,
    acted_by: null,
    acted_at: null,
    feedback: null,
    metadata: { source: 'change_request' },
    created_at: cr.created_at,
    updated_at: cr.updated_at,
  };
}

const merged = () =>
  Response.json({
    merge: { merge_commit_sha: 'fedcba9876543', fast_forward: true, base_sha_before: 'vc_base1', base_sha_after: 'vc_new' },
    change_request: { ...heldRecord(), status: 'merged' },
  });

const changed = () =>
  Response.json(
    {
      code: 'suggestion_changed',
      revision,
      error: `Change request #12 changed since revision 2: it is at revision ${revision}. Nothing was merged. Read it again before you merge it.`,
    },
    { status: 409 },
  );

const required = () =>
  Response.json(
    {
      code: 'expected_revision_required',
      error: 'Name the revision you reviewed: expected_revision.',
    },
    { status: 400 },
  );

/** The merge outlasts its request: the server runs it on. */
const running = () => Response.json({ code: 'CR_HELD_MERGE_BUSY', error: 'Change request #12 is still merging.' }, { status: 409 });

/** The server's rule with `path_access` on: no revision → 400; another revision → 409; this one merges. */
const serverRule = (body: string) => {
  const named = (JSON.parse(body || '{}') as { expected_revision?: number }).expected_revision;
  if (named === undefined) return required();
  return named === revision ? merged() : changed();
};

async function answer(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const body = await request.text();
  requests.push({ method: request.method, path, body });
  const prefix = `/v1/workspaces/${WS}`;
  if (request.method === 'POST' && path.endsWith('/merge')) return mergeAnswer(body);
  if (path === `${prefix}/change-requests`) {
    return Response.json({ change_requests: [heldRecord(), gitRecord()], next_cursor: null });
  }
  const diff = path.match(/\/change-requests\/([^/]+)\/diff$/);
  if (diff) {
    if (holdDiff) await holdDiff;
    return Response.json(diffOf(diff[1] as string));
  }
  const one = path.match(/\/change-requests\/([^/]+)$/);
  if (one) return Response.json({ change_request: one[1] === 'cr-held' ? heldRecord() : gitRecord() });
  if (path === `${prefix}/review/items`) {
    return Response.json({ review_items: [reviewItemOf(heldRecord()), reviewItemOf(gitRecord())], next_cursor: null });
  }
  if (path === `${prefix}/review/summary`) return Response.json({ needs_you_total: 2, needs_you_by_session: {} });
  return Response.json({ error: 'not found' }, { status: 404 });
}

beforeAll(() => {
  server = Bun.serve({ port: 0, fetch: answer });
  resetKortixForTest();
  initKortix({
    name: 'test',
    backendUrl: `http://127.0.0.1:${server.port}/v1`,
    token: 'test-token',
    accountId: 'acc-synthetic',
    userEmail: '',
    source: 'env',
  });
});

afterAll(() => {
  resetKortixForTest();
  server.stop(true);
});

beforeEach(() => {
  requests.length = 0;
  revision = 2;
  mergeAnswer = merged;
  holdDiff = null;
});

/** Every change request read and write, in order: `GET cr-held`, `GET cr-held/diff`, `POST cr-held/merge {…}`. */
function crTraffic(): string[] {
  return requests
    .filter((r) => /\/change-requests\/[^/]+/.test(r.path))
    .map((r) => {
      const tail = r.path.replace(/^.*\/change-requests\//, '');
      return r.method === 'POST' ? `POST ${tail} ${r.body}` : `GET ${tail}`;
    });
}

type Rendered = Awaited<ReturnType<typeof testRender>>;

async function settle(rendered: Rendered, ms = 80): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
  await rendered.flush();
}

async function press(rendered: Rendered, key: string): Promise<void> {
  await act(async () => {
    if (key === 'return') rendered.mockInput.pressEnter();
    else rendered.mockInput.pressKey(key);
  });
  await rendered.flush();
}

/** Waits until `check` holds: the SDK reads go over a real socket. */
async function until(rendered: Rendered, check: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 40; i += 1) {
    if (check()) return;
    await settle(rendered, 50);
  }
  throw new Error(`timed out waiting for ${what}; traffic: ${crTraffic().join(' | ')}`);
}

async function mountReview(toasts: string[]): Promise<Rendered> {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const rendered = await testRender(
    <QueryClientProvider client={client}>
      <ReviewScreen
        projectId={WS}
        focused
        width={SIZE.width}
        height={SIZE.height}
        onBack={() => {}}
        onOpenSession={() => {}}
        onToast={(message, kind) => toasts.push(`${kind ?? 'info'}: ${message}`)}
      />
    </QueryClientProvider>,
    SIZE,
  );
  await until(rendered, () => rendered.captureCharFrame().includes('#12 Scout reads'), 'the change request list');
  return rendered;
}

async function mountApprovals(
  toasts: string[],
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
): Promise<Rendered> {
  const rendered = await testRender(
    <QueryClientProvider client={client}>
      <ApprovalsScreen
        projectId={WS}
        focused
        width={SIZE.width}
        height={SIZE.height}
        webBaseUrl="http://127.0.0.1:9"
        onBack={() => {}}
        onOpenSession={() => {}}
        onToast={(message, kind) => toasts.push(`${kind ?? 'info'}: ${message}`)}
      />
    </QueryClientProvider>,
    SIZE,
  );
  await until(rendered, () => rendered.captureCharFrame().includes('Scout reads the pricing page'), 'the inbox');
  return rendered;
}

const posts = () => crTraffic().filter((line) => line.startsWith('POST'));

describe('Review screen: m merges a suggestion at the revision of the diff on screen', () => {
  test('the record is read before the diff, and the merge names its revision', async () => {
    const toasts: string[] = [];
    const rendered = await mountReview(toasts);

    await press(rendered, 'return');
    await until(rendered, () => rendered.captureCharFrame().includes('description: revision 2'), 'the diff');
    await press(rendered, 'm');
    await press(rendered, 'y');
    await until(rendered, () => posts().length === 1, 'the merge');

    expect(crTraffic()).toEqual(['GET cr-held', 'GET cr-held/diff', 'POST cr-held/merge {"expected_revision":2}']);
    expect(toasts).toContain('info: Merged #12 as fedcba9');
    rendered.renderer.destroy();
  });

  test('409 CR_HELD_MERGE_BUSY: the merge still runs, never an error', async () => {
    const toasts: string[] = [];
    const rendered = await mountReview(toasts);
    mergeAnswer = running;

    await press(rendered, 'return');
    await until(rendered, () => rendered.captureCharFrame().includes('description: revision 2'), 'the diff');
    await press(rendered, 'm');
    await press(rendered, 'y');
    await until(rendered, () => toasts.length === 1, 'the answer');

    expect(toasts).toEqual(['info: #12 is still merging. Refresh to see when it lands.']);
    rendered.renderer.destroy();
  });

  test('a git change request reads only its diff and merges with the body it always sent: {}', async () => {
    const toasts: string[] = [];
    const rendered = await mountReview(toasts);

    await press(rendered, 'j');
    await press(rendered, 'return');
    await until(rendered, () => rendered.captureCharFrame().includes('# Changelog'), 'the git diff');
    await press(rendered, 'm');
    await press(rendered, 'y');
    await until(rendered, () => posts().length === 1, 'the merge');

    expect(crTraffic()).toEqual(['GET cr-git/diff', 'POST cr-git/merge {}']);
    rendered.renderer.destroy();
  });

  test('409 suggestion_changed: one plain line, nothing merged, the open diff is read again', async () => {
    const toasts: string[] = [];
    const rendered = await mountReview(toasts);

    await press(rendered, 'return');
    await until(rendered, () => rendered.captureCharFrame().includes('description: revision 2'), 'the diff');
    // Someone else's write lands after the reviewer read revision 2.
    revision = 3;
    mergeAnswer = changed;
    await press(rendered, 'm');
    await press(rendered, 'y');
    await until(rendered, () => rendered.captureCharFrame().includes('description: revision 3'), 'the re-read diff');

    expect(toasts).toEqual([
      'error: #12 changed since you read it. Nothing was merged. Read the diff again, then merge.',
    ]);
    expect(crTraffic()).toEqual([
      'GET cr-held',
      'GET cr-held/diff',
      'POST cr-held/merge {"expected_revision":2}',
      'GET cr-held',
      'GET cr-held/diff',
    ]);

    // The next merge names the revision the reviewer now reads.
    mergeAnswer = merged;
    await press(rendered, 'm');
    await press(rendered, 'y');
    await until(rendered, () => posts().length === 2, 'the second merge');
    expect(posts()).toEqual(['POST cr-held/merge {"expected_revision":2}', 'POST cr-held/merge {"expected_revision":3}']);
    rendered.renderer.destroy();
  });

  test('m decides: a diff read that lands behind the confirm does not change the revision sent', async () => {
    const toasts: string[] = [];
    const rendered = await mountReview(toasts);
    mergeAnswer = serverRule;
    let release!: () => void;
    holdDiff = new Promise((resolve) => {
      release = resolve;
    });

    // Enter starts the read; m comes before any diff is on screen.
    await press(rendered, 'return');
    await until(rendered, () => crTraffic().includes('GET cr-held/diff'), 'the diff read');
    await press(rendered, 'm');
    expect(rendered.captureCharFrame()).toContain('Merge change request');
    // Revision 2 lands behind the confirm: the reviewer never saw it.
    release();
    holdDiff = null;
    await settle(rendered, 150);
    await press(rendered, 'y');
    await until(rendered, () => toasts.length === 1, 'the refusal');

    expect(posts()).toEqual(['POST cr-held/merge {}']);
    expect(toasts).toEqual(['error: #12 is a suggestion. Nothing was merged. Read its diff first (Enter), then merge.']);
    rendered.renderer.destroy();
  });

  test('400 expected_revision_required (no diff read yet): one plain line, nothing merged', async () => {
    const toasts: string[] = [];
    const rendered = await mountReview(toasts);
    mergeAnswer = required;

    await press(rendered, 'm');
    await press(rendered, 'y');
    await until(rendered, () => toasts.length === 1, 'the refusal');

    expect(posts()).toEqual(['POST cr-held/merge {}']);
    expect(toasts).toEqual(['error: #12 is a suggestion. Nothing was merged. Read its diff first (Enter), then merge.']);
    rendered.renderer.destroy();
  });
});

describe('Approvals screen: a approves a suggestion at the revision of the files it shows', () => {
  test('opening the item reads the record, then the diff; its files show; the merge names the revision', async () => {
    const toasts: string[] = [];
    const rendered = await mountApprovals(toasts);

    await press(rendered, 'return');
    await until(rendered, () => rendered.captureCharFrame().includes('agents/scout.yaml  +1 −1'), 'the files');
    expect(rendered.captureCharFrame()).toContain('held:person → main · +1 −1');
    await press(rendered, 'a');
    await press(rendered, 'y');
    await until(rendered, () => posts().length === 1, 'the merge');

    expect(crTraffic()).toEqual(['GET cr-held', 'GET cr-held/diff', 'POST cr-held/merge {"expected_revision":2}']);
    await until(rendered, () => toasts.includes('info: Change merged.'), 'the toast');
    rendered.renderer.destroy();
  });

  test('409 CR_HELD_MERGE_BUSY: the merge still runs, never an error', async () => {
    const toasts: string[] = [];
    const rendered = await mountApprovals(toasts);
    mergeAnswer = running;

    await press(rendered, 'return');
    await until(rendered, () => rendered.captureCharFrame().includes('agents/scout.yaml  +1 −1'), 'the files');
    await press(rendered, 'a');
    await press(rendered, 'y');
    await until(rendered, () => toasts.length === 1, 'the answer');

    expect(toasts).toEqual(['info: This change is still merging. Refresh to see when it lands.']);
    rendered.renderer.destroy();
  });

  test('a git change request reads only its diff and merges with {}', async () => {
    const toasts: string[] = [];
    const rendered = await mountApprovals(toasts);

    await press(rendered, 'j');
    await press(rendered, 'return');
    await until(rendered, () => rendered.captureCharFrame().includes('CHANGELOG.md  +1 −0'), 'the files');
    await press(rendered, 'a');
    await press(rendered, 'y');
    await until(rendered, () => posts().length === 1, 'the merge');

    expect(crTraffic()).toEqual(['GET cr-git/diff', 'POST cr-git/merge {}']);
    rendered.renderer.destroy();
  });

  test('a decides: a re-read of the files inside the confirm does not change the revision sent', async () => {
    const toasts: string[] = [];
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const rendered = await mountApprovals(toasts, client);
    mergeAnswer = serverRule;

    await press(rendered, 'return');
    await until(rendered, () => rendered.captureCharFrame().includes('agents/scout.yaml  +1 −1'), 'the files');
    await press(rendered, 'a');
    // Inside the confirm the author writes again, and the inbox is read again
    // (what a verdict on another item does): revision 3's files arrive.
    revision = 3;
    await act(async () => {
      await client.invalidateQueries({ queryKey: qk.project.reviewItemsScope(WS) });
    });
    await until(rendered, () => rendered.captureCharFrame().includes('kortix.yaml  +1 −0'), 'the re-read files');
    expect(rendered.captureCharFrame()).toContain('y confirm');
    await press(rendered, 'y');
    await until(rendered, () => toasts.length === 1, 'the refusal');

    // The approve names the revision decided on: the server refuses, nothing merged.
    expect(posts()).toEqual(['POST cr-held/merge {"expected_revision":2}']);
    expect(toasts).toEqual([
      'error: This suggestion changed since you opened it. Nothing was merged. Open it again, then approve.',
    ]);
    rendered.renderer.destroy();
  });

  test('409 suggestion_changed: one plain line, nothing merged; opening it again reads the new revision', async () => {
    const toasts: string[] = [];
    const rendered = await mountApprovals(toasts);

    await press(rendered, 'return');
    await until(rendered, () => rendered.captureCharFrame().includes('agents/scout.yaml  +1 −1'), 'the files');
    revision = 3;
    mergeAnswer = changed;
    await press(rendered, 'a');
    await press(rendered, 'y');
    await until(rendered, () => toasts.length === 1, 'the refusal');

    expect(toasts).toEqual([
      'error: This suggestion changed since you opened it. Nothing was merged. Open it again, then approve.',
    ]);

    mergeAnswer = merged;
    await press(rendered, 'return');
    await until(rendered, () => rendered.captureCharFrame().includes('kortix.yaml  +1 −0'), 'the new files');
    await press(rendered, 'a');
    await press(rendered, 'y');
    await until(rendered, () => posts().length === 2, 'the second merge');

    expect(posts()).toEqual(['POST cr-held/merge {"expected_revision":2}', 'POST cr-held/merge {"expected_revision":3}']);
    rendered.renderer.destroy();
  });
});
