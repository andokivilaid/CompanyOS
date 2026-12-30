/**
 * KRTX-5823: a cold Review pane for a git change reads its diff right away.
 * The Review item already carries the change's `head_ref`; the pane passes it
 * to the diff read, so the diff does not wait on a second read of the change
 * request. The pane's own detail read and merge check still run.
 *
 * Runs the real pane and the real data hooks against `happy-dom`; only the
 * network is fake. Every change request read is held open until the test
 * releases it, so "the diff started before any record answered" is observable.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });

const win = new Window({ width: 1440, height: 900 });
const globals = globalThis as Record<string, unknown>;
globals.window = win;
globals.document = win.document;
globals.navigator = win.navigator;
globals.location = win.location;
globals.history = win.history;
globals.localStorage = win.localStorage;
// The file list is behind Details; this reader left it open.
win.localStorage.setItem('kortix:review-details-open', '1');
globals.customElements = win.customElements;
globals.getComputedStyle = win.getComputedStyle.bind(win);
globals.requestAnimationFrame = (cb: () => void) => setTimeout(cb, 0);
globals.cancelAnimationFrame = (id: number) => clearTimeout(id);
for (const key of Object.getOwnPropertyNames(win)) {
  if (/^[A-Z]/.test(key) && !(key in globals)) globals[key] = Reflect.get(win, key);
}
for (const key of ['Event', 'CustomEvent', 'FocusEvent', 'KeyboardEvent', 'MouseEvent', 'PointerEvent']) {
  globals[key] = Reflect.get(win, key);
}

const { configureKortix } = await import('@kortix/sdk');
const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
const { ProjectFilesProvider } = await import('../../files/project/context');
const { changeRequestKeys } = await import('../../files/project/hooks/use-change-requests');
const { fileContentKeys } = await import('../../files/project/hooks/use-file-content');
const { MOCK_ITEMS } = await import('./mock-data');
const { ReviewDetail } = await import('./review-detail');
type ReviewItem = (typeof MOCK_ITEMS)[number];
type QueryClientT = InstanceType<typeof QueryClient>;

const PERSON = '33333333-2222-4333-8444-555555555555';
const recordOf = (headRef: string, revision?: number) => ({
  cr_id: 'cr-1',
  account_id: 'a1',
  project_id: 'p1',
  number: 7,
  title: 'Tidy the footer',
  description: '',
  base_ref: 'main',
  head_ref: headRef,
  status: 'open',
  origin_session_id: null,
  created_by: PERSON,
  metadata:
    revision === undefined
      ? {}
      : {
          held_change: {
            base: 'vc_base1',
            author: { kind: 'person', id: PERSON, label: 'member@example.test' },
            reason: 'config_level_insufficient',
            detail: null,
            revision,
          },
        },
  created_at: '2026-12-04T08:00:00.000Z',
  updated_at: '2026-12-04T08:00:00.000Z',
});
const DIFF = {
  cr_id: 'cr-1',
  base_ref: 'main',
  head_ref: 'session/footer',
  base_sha: 'b'.repeat(40),
  head_sha: 'c'.repeat(40),
  merge_base: 'b'.repeat(40),
  files: [{ path: 'site/footer-links.tsx', status: 'modified', additions: 2, deletions: 1 }],
  files_changed: 1,
  additions: 2,
  deletions: 1,
  patch:
    'diff --git a/site/footer-links.tsx b/site/footer-links.tsx\n--- a/site/footer-links.tsx\n+++ b/site/footer-links.tsx\n@@ -1 +1,2 @@\n-old footer\n+new footer\n+second line\n',
};
const PREVIEW = { can_merge: true, is_up_to_date: false, conflicts: [], files_changed: 1 };

/** Every request the pane made, in order, as `<last two path segments>`. */
const calls: string[] = [];
/** What a read of the change request answers. */
let record = recordOf('session/footer');
/** Lines the diff route says the file adds. */
let additions = 2;
/** What the diff route answers. */
let diffStatus = 200;
/** The diff route answers this held change instead: an edited skill, whose files no version holds. */
let heldDiff: (typeof DIFF & { files_ref?: string }) | null = null;
/** A `files_ref` a later write left behind. */
let movedRef = '';
/** The `ref` of every file read. */
const fileRefs: (string | null)[] = [];
/** This many more reads of the change request answer 500 (`Infinity`: every read). */
let detailFailuresLeft = 0;
/** Change request reads wait on this until the test calls `release()`. */
let release: () => void = () => {};
let held: Promise<void> = Promise.resolve();

configureKortix({
  backendUrl: 'http://api.example.test/v1',
  getToken: async () => 'synthetic',
  fetch: async (input, init) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const method = (init?.method ?? 'GET').toUpperCase();
    const path = url.pathname.split('/').slice(-2).join('/');
    calls.push(`${method} ${path}`);
    if (method !== 'GET') throw new Error(`unexpected ${method} ${url.pathname}`);
    if (path === 'files/content') {
      const ref = url.searchParams.get('ref');
      fileRefs.push(ref);
      // The change moved: the earlier diff's ref names nothing now.
      if (ref === movedRef) return Response.json({ error: 'File not found' }, { status: 404 });
      return Response.json({ path: url.searchParams.get('path'), ref, content: ref === heldDiff?.files_ref ? 'Proposed line' : 'Current line', revision: 'r1' });
    }
    if (path === 'cr-1/diff' && heldDiff) {
      const answer = Response.json(heldDiff);
      // The write that moves the change lands right after this diff was read.
      if (heldDiff.files_ref === movedRef) heldDiff = { ...heldDiff, files_ref: 'held:cr-1:2c3d' };
      return answer;
    }
    if (path === 'cr-1/diff') {
      return diffStatus === 200
        ? Response.json(additions > 2 ? { ...DIFF, files: [{ ...DIFF.files[0], path: 'docs/report.md', additions }] } : DIFF)
        : Response.json({ error: 'Branch not found' }, { status: diffStatus });
    }
    if (path === 'cr-1/merge-preview') return Response.json(PREVIEW);
    if (path === 'change-requests/cr-1') {
      await held;
      return detailFailuresLeft-- > 0
        ? Response.json({ error: 'Internal error' }, { status: 500 })
        : Response.json({ change_request: record });
    }
    return Response.json({});
  },
});

const base = MOCK_ITEMS.find((item) => item.id === 'rv-change-1') as Extract<ReviewItem, { kind: 'change' }>;
const itemWith = (headRef: string) =>
  ({
    ...base,
    id: 'cr:cr-1',
    status: 'needs_you',
    detail: {
      ...base.detail,
      crId: 'cr-1',
      number: 7,
      filesChanged: 1,
      advanced: { ...base.detail.advanced, headRef, headSha: '', files: [], additions: 0, deletions: 0 },
    },
  }) as ReviewItem;

let root: Root | null = null;
let host: HTMLElement | null = null;
let client: QueryClientT;

beforeEach(() => {
  calls.length = 0;
  record = recordOf('session/footer');
  diffStatus = 200;
  additions = 2;
  detailFailuresLeft = 0;
  heldDiff = null;
  movedRef = '';
  fileRefs.length = 0;
  held = new Promise((resolve) => {
    release = resolve;
  });
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(async () => {
  release();
  await act(async () => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  client.clear();
  document.body.innerHTML = '';
});

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

async function mount(headRef: string) {
  host = document.createElement('div');
  document.body.appendChild(host);
  const mounted = createRoot(host);
  root = mounted;
  await act(async () => {
    mounted.render(
      <QueryClientProvider client={client}>
        <ProjectFilesProvider value={{ projectId: 'p1', ref: '', defaultBranch: 'main' }}>
          <ReviewDetail
            item={itemWith(headRef)}
            actions={{ resolve() {}, decideAction() {}, connected: true, allows: () => true }}
            onBack={() => {}}
            onResolved={() => {}}
          />
        </ProjectFilesProvider>
      </QueryClientProvider>,
    );
  });
  await settle();
}

/** Mounts with the web app's retries for a 5xx (`apps/web/src/lib/query-retry.ts`: three more tries, here with no
 * wait), releases the reads, and waits until the diff and the record settle. */
async function mountWithRetries(headRef: string) {
  client = new QueryClient({ defaultOptions: { queries: { retry: (failures) => failures < 3, retryDelay: 0 } } });
  await mount(headRef);
  release();
  const settled = (key: readonly unknown[]) => {
    const state = client.getQueryState(key);
    return state !== undefined && state.status !== 'pending' && state.fetchStatus === 'idle';
  };
  const deadline = Date.now() + 3_000;
  while (
    !(settled(changeRequestKeys.diff('p1', 'cr-1')) && settled(changeRequestKeys.detail('p1', 'cr-1'))) &&
    Date.now() < deadline
  )
    await settle();
}

const count = (path: string) => calls.filter((c) => c === `GET ${path}`).length;
const text = () => host?.textContent ?? '';
/** The pane's merge control: the one button bound to the M shortcut. */
const mergeButton = () => host?.querySelector<HTMLButtonElement>('button[aria-keyshortcuts="M"]');
/** The text the patch preview paints: Pierre draws it in each `diffs-container` shadow root. */
const patchText = () =>
  [...(host?.querySelectorAll('diffs-container') ?? [])].map((c) => c.shadowRoot?.textContent ?? '').join('\n');
/** Pierre highlights the patch asynchronously: wait until it paints `line`. */
async function patchShows(line: string) {
  const deadline = Date.now() + 3_000;
  while (!patchText().includes(line) && Date.now() < deadline) await settle();
  return patchText();
}
const diffEntry = () =>
  client.getQueryData<{ diff: unknown; revision?: number }>(changeRequestKeys.diff('p1', 'cr-1'));

describe('a cold Review pane for a change', () => {
  test('a git change: the diff starts while the one detail read is still open', async () => {
    await mount('session/footer');
    // The pane's own detail read is in flight; the diff did not wait for a second one.
    expect(count('change-requests/cr-1')).toBe(1);
    expect(count('cr-1/diff')).toBe(1);
    expect(count('cr-1/merge-preview')).toBe(1);
    // The diff answers with that record read, which it joined: a failed one fails it.
    expect(text()).not.toContain('footer-links.tsx');

    release();
    await settle();
    expect(count('change-requests/cr-1')).toBe(1);
    // Body, counts and file list share one diff read.
    expect(count('cr-1/diff')).toBe(1);
    // The file list and the counts both come from that diff (the item itself reports no files).
    expect(text()).toContain('footer-links.tsx');
    expect(text()).toContain('1 file+2−1');
    // The patch preview renders the lines that diff read; the merge control stays.
    const patch = await patchShows('second line');
    expect(patch).toContain('old footer');
    expect(patch).toContain('new footer');
    expect(patch).toContain('second line');
    expect(mergeButton()?.textContent).toBe('Merge');
    expect(mergeButton()?.disabled).toBe(false);
    expect(diffEntry()).toEqual({ diff: DIFF });
  });

  test('a git change whose record read fails: the diff fails with it and the pane shows no files', async () => {
    detailFailuresLeft = Infinity;
    await mount('session/footer');
    release();
    await settle();
    expect(count('change-requests/cr-1')).toBe(1);
    expect(client.getQueryState(changeRequestKeys.diff('p1', 'cr-1'))?.status).toBe('error');
    expect(text()).not.toContain('footer-links.tsx');
    expect(patchText()).toBe('');
  });

  test('a git change whose record read keeps failing, with retries on: the diff starts no second retry budget', async () => {
    detailFailuresLeft = Infinity;
    await mountWithRetries('session/footer');
    expect(client.getQueryState(changeRequestKeys.diff('p1', 'cr-1'))?.status).toBe('error');
    // The pane's 4 tries, which the diff's first try joins, then one record read for each later diff try.
    // On dev, before the head ref hint: 8 (the pane's 4, and the diff's own read on each of its 4 tries).
    expect(count('change-requests/cr-1')).toBe(7);
    expect(count('cr-1/diff')).toBe(1);
    expect(text()).not.toContain('footer-links.tsx');
  });

  test('a git change whose record read fails until the pane gives up: the next diff try reads it and shows the files', async () => {
    detailFailuresLeft = 4;
    await mountWithRetries('session/footer');
    expect(client.getQueryState(changeRequestKeys.diff('p1', 'cr-1'))?.status).toBe('success');
    // The pane's 4 failed tries, then the diff's second try: the record, then the diff.
    expect(count('change-requests/cr-1')).toBe(5);
    expect(count('cr-1/diff')).toBe(2);
    expect(text()).toContain('footer-links.tsx');
    expect(await patchShows('new footer')).toContain('new footer');
  });

  test('a suggestion: its record is read before the diff, and the diff pairs that revision', async () => {
    record = recordOf('held:person', 4);
    await mount('held:person');
    expect(count('cr-1/diff')).toBe(0);
    expect(count('change-requests/cr-1')).toBe(2);

    release();
    await settle();
    expect(calls.indexOf('GET cr-1/diff')).toBeGreaterThan(calls.indexOf('GET change-requests/cr-1'));
    expect(count('cr-1/diff')).toBe(1);
    expect(diffEntry()?.revision).toBe(4);
  });

  test('a suggestion whose revision moved since the item loaded pairs the newer revision', async () => {
    record = recordOf('held:person', 9);
    await mount('held:person');
    release();
    await settle();
    expect(diffEntry()?.revision).toBe(9);
  });

  test('an unknown head ref: the record is read before the diff', async () => {
    await mount('');
    expect(count('cr-1/diff')).toBe(0);
    expect(count('change-requests/cr-1')).toBe(2);

    release();
    await settle();
    expect(count('cr-1/diff')).toBe(1);
    expect(text()).toContain('footer-links.tsx');
    expect(await patchShows('new footer')).toContain('new footer');
  });

  test('a cached record keeps its precedence: a cached git detail reads the diff alone', async () => {
    client.setQueryData(changeRequestKeys.detail('p1', 'cr-1'), { change_request: recordOf('session/footer') });
    await mount('session/footer');
    expect(count('change-requests/cr-1')).toBe(0);
    expect(count('cr-1/diff')).toBe(1);
    expect(text()).toContain('footer-links.tsx');
    expect(await patchShows('new footer')).toContain('new footer');
  });

  test('a cached held record beats a git head ref on the item: the record is read first', async () => {
    record = recordOf('held:person', 6);
    client.setQueryData(changeRequestKeys.detail('p1', 'cr-1'), { change_request: recordOf('held:person', 5) });
    await mount('session/footer');
    expect(count('cr-1/diff')).toBe(0);

    release();
    await settle();
    expect(count('cr-1/diff')).toBe(1);
    expect(diffEntry()?.revision).toBe(6);
  });

  test('a missing branch: the diff read fails once, the pane shows no files and still offers Merge', async () => {
    diffStatus = 404;
    await mount('session/gone');
    release();
    await settle();
    expect(count('cr-1/diff')).toBe(1);
    expect(client.getQueryState(changeRequestKeys.diff('p1', 'cr-1'))?.status).toBe('error');
    expect(text()).not.toContain('footer-links.tsx');
    expect(mergeButton()?.textContent).toBe('Merge');
    expect(mergeButton()?.disabled).toBe(false);
  });
});

test('Details left open does not open a large diff by itself, of any file kind', async () => {
  additions = 500;
  await mount('session/footer');
  release();
  await settle();
  const diff = () => host!.querySelector('[data-pane-part="changes"]');
  expect(host!.querySelector('[data-testid="change-details"]')?.getAttribute('aria-expanded')).toBe('true');
  expect(diff()?.outerHTML.slice(0, 600)).toBeUndefined();
  const open = [...host!.querySelectorAll('button')].find((button) => button.textContent === 'Open full diff')!;
  await act(async () => open.click());
  expect(diff() !== null).toBe(true);
});

describe('the preview of a held change', () => {
  const HELD = { ...DIFF, head_ref: 'held:person', head_sha: '', files: [{ path: 'skills/outreach/SKILL.md', status: 'modified', additions: 1, deletions: 1 }] };
  const shows = async (line: string, selector = 'body') => {
    const deadline = Date.now() + 3_000;
    while (!document.querySelector(selector)?.textContent?.includes(line) && Date.now() < deadline) await settle();
    return document.querySelector(selector)?.textContent ?? '';
  };
  const open = async () => {
    record = recordOf('held:person', 4);
    await mount('held:person');
    release();
    await settle();
  };

  test('the tile and the full-size preview show the file as the change proposes it', async () => {
    heldDiff = { ...HELD, files_ref: 'held:cr-1:0a1b' };
    await open();
    expect(await shows('Proposed line')).toContain('Proposed line');

    client.removeQueries({ queryKey: fileContentKeys.all });
    fileRefs.length = 0;
    await act(async () => host!.querySelector<HTMLButtonElement>('[data-output-expand]')!.click());
    expect(await shows('Proposed line', '[role="dialog"]')).toContain('Proposed line');
    expect(new Set(fileRefs)).toEqual(new Set(['held:cr-1:0a1b']));
    expect(document.body.textContent).not.toContain('Current line');
  });

  test('a write that joined the change after its diff was read: the diff is read again, and the tile shows the new files', async () => {
    movedRef = 'held:cr-1:0a1b';
    heldDiff = { ...HELD, files_ref: movedRef };
    await open();
    expect(await shows('Proposed line')).toContain('Proposed line');
    expect(fileRefs).toEqual(['held:cr-1:0a1b', 'held:cr-1:2c3d']);
    expect(count('cr-1/diff')).toBe(2);
  });

  test('a server that names no proposed files: nothing is previewed, never the current file', async () => {
    heldDiff = HELD;
    await open();
    expect(text()).toContain('SKILL.md');
    expect(host!.querySelector('[data-output-hero]') === null).toBe(true);
    expect(fileRefs).toEqual([]);
  });
});
