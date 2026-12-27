/**
 * Drive-style Access Plan A6.3 and A6.4 in Settings › Versions, against a fake
 * API with the real hooks:
 *  - a person's suggestion opens with its author, what accepting it needs, its
 *    files; Accept names the revision of the diff on screen; a 409
 *    `suggestion_changed` keeps the dialog open with one line and reloads the
 *    diff; Reject closes the change request;
 *  - a version's file opens that file's history, each version with its author.
 */
import { afterAll, afterEach, expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';
import type { Root } from 'react-dom/client';
import { configureKortix, type ConfigVersionList } from '@kortix/sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import { PROJECT_ACTIONS } from '../../../internal/lib/project-actions';

const win = new Window({ width: 1280, height: 900 });
const previous = new Map<string, PropertyDescriptor | undefined>();
for (const key of ['window', 'document', 'navigator', 'getComputedStyle', 'HTMLElement', 'HTMLInputElement', 'HTMLButtonElement', 'Node', 'NodeFilter', 'MutationObserver', 'ResizeObserver', 'Event', 'CustomEvent', 'FocusEvent', 'KeyboardEvent', 'MouseEvent', 'PointerEvent', 'IS_REACT_ACT_ENVIRONMENT']) {
  previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, key, {
    configurable: true,
    writable: true,
    value: key === 'window' ? win : key === 'IS_REACT_ACT_ENVIRONMENT' ? true : key === 'getComputedStyle' ? win.getComputedStyle.bind(win) : Reflect.get(win, key),
  });
}
// The diff renderer is a web component happy-dom cannot build; the stub reads the same diff query and prints it.
const { useChangeRequestDiff } = await import('../../../files/project/hooks/use-change-requests');
mock.module('../../../files/project/components/change-files', () => ({
  ChangeFiles: ({ crId }: { crId: string }) => {
    const diff = useChangeRequestDiff(crId).data;
    return <pre data-testid="change-files">{diff ? `${diff.files.map((f) => f.path).join('\n')}\n${diff.patch}` : ''}</pre>;
  },
}));
mock.module('../../../internal/lib/use-project-can', () => ({
  useProjectCans: () => ({ [PROJECT_ACTIONS.PROJECT_FILE_WRITE]: { allowed: true } }),
}));
const { createRoot } = await import('react-dom/client');
const { ConfigVersionsView } = await import('./config-versions-view');

const PROJECT = 'proj-synthetic';
const PERSON = '33333333-2222-4333-8444-555555555555';
const V = (n: number) => `vc_${String(n).padStart(26, '0')}`;
const list: ConfigVersionList = {
  versions: [
    { id: V(2), parent_id: V(1), author: { kind: 'person', id: PERSON, label: 'writer@example.test' }, message: 'Tighten the scout prompt', created_at: '2026-12-12T08:00:00.000Z', paths: ['agents/scout.yaml'] },
    { id: V(1), parent_id: null, author: { kind: 'system', id: null, label: 'Kortix' }, message: 'Import the config', created_at: '2026-12-11T08:00:00.000Z', paths: ['agents/scout.yaml'] },
  ],
  next_cursor: null,
  head: V(2),
};
const suggestion = (revision: number) => ({
  cr_id: 'cr-person',
  account_id: 'a1',
  project_id: PROJECT,
  number: 7,
  title: 'Give scout the mail connector',
  description: '',
  base_ref: 'main',
  head_ref: 'held:person',
  status: 'open',
  origin_session_id: null,
  created_by: PERSON,
  created_at: '2026-12-12T09:00:00.000Z',
  updated_at: '2026-12-12T09:00:00.000Z',
  metadata: {
    held_change: {
      base: V(2),
      author: { kind: 'person', id: PERSON, label: 'writer@example.test' },
      reason: 'config_level_insufficient',
      detail: 'Changing connectors needs manage on /Config/agents/scout.yaml.',
      revision,
      requires: { paths: [{ tree: '/Config/agents/scout.yaml', need: 'manage' }], actions: [], agents: ['scout'], skills: [] },
    },
  },
});
const diffOf = (line: string) => ({
  cr_id: 'cr-person',
  base_ref: 'main',
  head_ref: 'held:person',
  base_sha: V(2),
  head_sha: '',
  merge_base: V(2),
  files: [{ path: 'agents/scout.yaml', status: 'modified', additions: 1, deletions: 0 }],
  files_changed: 1,
  additions: 1,
  deletions: 0,
  patch: `diff --git a/agents/scout.yaml b/agents/scout.yaml\n--- a/agents/scout.yaml\n+++ b/agents/scout.yaml\n@@ -1,1 +1,2 @@\n name: scout\n+${line}\n`,
});
const versionDiff = {
  version: list.versions[0],
  files: [{ path: 'agents/scout.yaml' }],
  files_truncated: false,
  diff: [{ path: 'agents/scout.yaml', status: 'changed', patch: '@@ -1 +1 @@\n-prompt: old\n+prompt: new\n', patch_omitted: null }],
};

let revision = 2;
let line = 'connectors: [mail]';
let mergeAnswer: () => Response = () => Response.json({ merge: { merge_commit_sha: V(3) }, change_request: { ...suggestion(revision), status: 'merged' } });
let open = true;
const calls: Array<{ method: string; path: string; body?: string }> = [];
configureKortix({
  backendUrl: 'http://api.example.test/v1',
  getToken: async () => 'synthetic-token',
  fetch: async (input, init) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const method = (init?.method ?? 'GET').toUpperCase();
    const path = url.pathname;
    calls.push({ method, path: `${path}${url.search}`, body: typeof init?.body === 'string' ? init.body : undefined });
    if (method === 'POST' && path.endsWith('/merge')) return mergeAnswer();
    if (method === 'POST' && path.endsWith('/close')) {
      open = false;
      return Response.json({ ...suggestion(revision), status: 'closed' });
    }
    if (path.endsWith('/config/versions')) return Response.json(list);
    if (path.endsWith(`/config/versions/${V(2)}`)) return Response.json(versionDiff);
    if (path.endsWith('/files/history')) {
      return Response.json({
        commits: list.versions.map((v) => ({ hash: v.id, short_hash: v.id.slice(0, 10), author_name: v.author.label, author_email: '', authored_at: v.created_at, subject: v.message })),
        hasMore: false,
      });
    }
    if (path.endsWith('/cr-person/diff')) return Response.json(diffOf(line));
    if (path.endsWith('/change-requests/cr-person')) return Response.json({ change_request: suggestion(revision) });
    if (path.endsWith('/change-requests')) return Response.json({ change_requests: open ? [suggestion(revision)] : [] });
    // The suggestion dialog and file history are Drive-style access: the workspace runs with `path_access` on.
    if (path.endsWith(`/workspaces/${PROJECT}`)) return Response.json({ project_id: PROJECT, experimental: { config_volume: true, path_access: true } });
    return Response.json({ error: 'not found' }, { status: 404 });
  },
});

let root: Root | undefined;
let client: QueryClient | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  client?.clear();
  document.body.innerHTML = '';
  calls.length = 0;
  revision = 2;
  line = 'connectors: [mail]';
  open = true;
  mergeAnswer = () => Response.json({ merge: { merge_commit_sha: V(3) }, change_request: { ...suggestion(revision), status: 'merged' } });
});
afterAll(() => {
  for (const [key, descriptor] of previous) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
  configureKortix({ backendUrl: '', getToken: async () => null });
  void win.happyDOM.close();
});

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
const text = () => document.body.textContent ?? '';
const button = (label: string) => {
  const found = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === label);
  if (!found) throw new Error(`No button "${label}" in: ${text().slice(0, 400)}`);
  return found;
};
const click = async (element: Element) => {
  await act(async () => {
    element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await settle();
};
const posts = () => calls.filter((c) => c.method === 'POST');

async function mount() {
  client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(
    <QueryClientProvider client={client!}>
      <ConfigVersionsView projectId={PROJECT} />
    </QueryClientProvider>,
  ));
  await settle();
}

async function openSuggestion() {
  await mount();
  const row = document.querySelector('[data-testid="suggestion-7"]');
  expect(row).not.toBeNull();
  expect(row!.textContent).toContain('Suggested by writer@example.test · Changing connectors needs manage on /Config/agents/scout.yaml.');
  expect(row!.textContent).toContain('Accepting it needs manage on /Config/agents/scout.yaml');
  await click(row!);
  const modal = document.querySelector('[data-testid="suggestion-modal"]');
  expect(modal).not.toBeNull();
  expect(modal!.textContent).toContain('agents/scout.yaml');
}

test('Accept names the revision of the diff on screen, closes the dialog and reads the list again', async () => {
  await openSuggestion();
  await click(button('Accept suggestion'));
  expect(posts()).toEqual([{ method: 'POST', path: `/v1/workspaces/${PROJECT}/change-requests/cr-person/merge`, body: '{"expected_revision":2}' }]);
  expect(document.querySelector('[data-testid="suggestion-modal"]')).toBeNull();
});

test('409 suggestion_changed: nothing accepted, the dialog stays with one line and the new diff; the next accept names the new revision', async () => {
  await openSuggestion();
  revision = 3;
  line = 'connectors: [mail, crm]';
  mergeAnswer = () =>
    Response.json({ error: 'Change request #7 changed since revision 2: it is at revision 3. Nothing was merged.', code: 'suggestion_changed', revision: 3 }, { status: 409 });
  await click(button('Accept suggestion'));
  await settle();
  expect(document.querySelector('[data-testid="suggestion-notice"]')?.textContent).toBe(
    'This suggestion changed after you opened it. Nothing was accepted. Review the new version below, then accept it.',
  );
  expect(document.querySelector('[data-testid="suggestion-modal"]')?.textContent).toContain('crm');

  mergeAnswer = () => Response.json({ merge: { merge_commit_sha: V(3) }, change_request: { ...suggestion(3), status: 'merged' } });
  await click(button('Accept suggestion'));
  expect(posts().map((c) => c.body)).toEqual(['{"expected_revision":2}', '{"expected_revision":3}']);
  expect(document.querySelector('[data-testid="suggestion-modal"]')).toBeNull();
});

test('Reject closes the change request, and the suggestion leaves the list', async () => {
  await openSuggestion();
  await click(button('Reject suggestion'));
  await settle();
  expect(posts().map((c) => c.path)).toEqual([`/v1/workspaces/${PROJECT}/change-requests/cr-person/close`]);
  expect(document.querySelector('[data-testid="suggestion-modal"]')).toBeNull();
  expect(document.querySelector('[data-testid="suggestion-7"]')).toBeNull();
});

test("A6.4: a version's file opens that file's history, each version with its author; back lists every version", async () => {
  await mount();
  const tighten = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('Tighten the scout prompt'));
  await click(tighten!);
  await click(button('File history'));
  const history = document.querySelector('[data-testid="config-file-history"]');
  expect(history).not.toBeNull();
  expect(history!.textContent).toContain('History of agents/scout.yaml');
  expect(history!.textContent).toContain('Tighten the scout prompt');
  expect(history!.textContent).toContain('writer@example.test · ');
  expect(history!.textContent).toContain('Kortix · ');
  expect(calls.some((c) => c.path === `/v1/workspaces/${PROJECT}/files/history?path=agents%2Fscout.yaml&limit=50`)).toBe(true);
  await click(button('Show all versions'));
  expect(document.querySelector('[data-testid="config-file-history"]')).toBeNull();
  expect(text()).toContain('All versions');
});
