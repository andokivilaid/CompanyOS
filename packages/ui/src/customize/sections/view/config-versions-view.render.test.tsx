/**
 * Config Volume Plan P5.1: Settings › Versions lists a served config's
 * versions newest first (message, author, age, the current one marked), the
 * agent changes that wait for a person with their reason and a Review link,
 * and says so when the workspace keeps its config in git.
 */

import { describe, expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { configureKortix, type ChangeRequest, type ConfigVersionEntry, type ConfigVersionList } from '@kortix/sdk';
import { changeRequestsKey, qk } from '@kortix/sdk/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import { PROJECT_ACTIONS } from '../../../internal/lib/project-actions';
import { UiProvider, type UiI18nHost } from '../../../providers/ui-provider';

const Passthrough = ({ children }: { children?: ReactNode }) => createElement('div', null, children);
mock.module('../../../primitives/hint', () => ({ default: Passthrough }));
mock.module('../../../internal/lib/use-project-can', () => ({
  useProjectCans: () => ({ [PROJECT_ACTIONS.PROJECT_FILE_WRITE]: { allowed: true } }),
}));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const { ConfigVersionsView } = await import('./config-versions-view');

const PROJECT = 'proj-versions';
const V = (n: number) => `vc_${String(n).padStart(26, '0')}`;
const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();

const version = (n: number, message: string, author: ConfigVersionEntry['author'], at: string): ConfigVersionEntry => ({
  id: V(n),
  parent_id: n > 1 ? V(n - 1) : null,
  author,
  message,
  created_at: at,
  paths: ['prompts/a.md'],
});

const page: ConfigVersionList = {
  versions: [
    version(3, 'Tighten the triage prompt\n\nLonger body.', { kind: 'person', id: 'user-1', label: 'Ada' }, hoursAgo(2)),
    version(2, 'Add the helper agent', { kind: 'agent', id: 'session-1', label: 'triage' }, hoursAgo(26)),
    version(1, 'Import the config', { kind: 'system', id: null, label: 'Kortix' }, hoursAgo(72)),
  ],
  next_cursor: null,
  head: V(3),
};

// A held config change (P4.4): `metadata.held_change` names why it waits.
const heldRequest = {
  cr_id: 'cr-held',
  number: 7,
  title: 'Give the helper agent a new skill',
  status: 'open',
  head_ref: 'held:session-1',
  metadata: { held_change: { base: V(3), author: { kind: 'agent', id: 'session-1', label: 'triage' }, reason: 'automerge', detail: null } },
} as unknown as ChangeRequest;
const checkedRequest = {
  cr_id: 'cr-checked',
  number: 9,
  title: 'Rename the workspace',
  status: 'open',
  head_ref: 'held:session-2',
  metadata: { held_change: { base: V(3), author: { kind: 'agent', id: 'session-2', label: 'sectioned' }, reason: 'settings_write', detail: 'Renaming the workspace needs workspace.settings.write.' } },
} as unknown as ChangeRequest;
// An open request from a git branch, held by auto-merge: not a held config change.
const openRequest = {
  cr_id: 'cr-open',
  number: 8,
  title: 'A branch request',
  status: 'open',
  head_ref: 'session-3',
  metadata: {},
  auto_merge: { status: 'held', code: 'CR_AUTOMERGE_NOT_PERMITTED', reason: 'held', agent: 'triage', head_commit_sha: null, checked_at: hoursAgo(1) },
} as unknown as ChangeRequest;

function render(state: { list?: ConfigVersionList; requests?: ChangeRequest[] }, i18n?: UiI18nHost) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const key = qk.project.configVersionPages(PROJECT, 20);
  if (state.list) client.setQueryData(key, { pages: [state.list], pageParams: [undefined] });
  client.setQueryData([...changeRequestsKey(PROJECT), 'open'], { change_requests: state.requests ?? [] });
  const view = (
    <QueryClientProvider client={client}>
      <ConfigVersionsView projectId={PROJECT} />
    </QueryClientProvider>
  );
  return renderToStaticMarkup(i18n ? <UiProvider i18n={i18n}>{view}</UiProvider> : view);
}

/**
 * The page against a fake API whose versions read answers `status` with
 * `body`. A cached error never renders statically (the SDK's query contract
 * fetches again on mount), so these cases run the real hooks to the end.
 */
async function renderAnswer(status: number, body: unknown): Promise<string> {
  const json = (value: unknown, code = 200) => new Response(JSON.stringify(value), { status: code, headers: { 'content-type': 'application/json' } });
  configureKortix({
    backendUrl: 'http://api.test/v1',
    getToken: async () => 'token',
    fetch: async (url) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith('/config/versions')) return json(body, status);
      if (path.endsWith('/change-requests')) return json({ change_requests: [] });
      return json({ error: 'not found' }, 404);
    },
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(
      <QueryClientProvider client={client}>
        <ConfigVersionsView projectId={PROJECT} />
      </QueryClientProvider>,
    );
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  const text = JSON.stringify(renderer.toJSON());
  await act(async () => renderer.unmount());
  client.clear();
  return text;
}

const catalog = (locale: string): UiI18nHost['messages'] =>
  JSON.parse(readFileSync(fileURLToPath(new URL(`../../../../../../apps/web/translations/${locale}.json`, import.meta.url)), 'utf8'));

describe('ConfigVersionsView', () => {
  test('lists the versions newest first: the first line of each message, its author and age; the current one is marked', () => {
    const html = render({ list: page });
    const order = ['Tighten the triage prompt', 'Add the helper agent', 'Import the config'].map((m) => html.indexOf(m));
    expect(order.every((i) => i > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(html).not.toContain('Longer body.');
    expect(html).toContain('Ada · 2h ago');
    expect(html).toContain('triage · ');
    expect(html.match(/>Current</g)?.length).toBe(1);
    expect(html).not.toContain('Show more');
  });

  test('a held agent change waits above the list with its agent, its reason and a Review link; a branch request does not', () => {
    const html = render({ list: page, requests: [heldRequest, checkedRequest, openRequest] });
    expect(html).toContain('Waiting for a person');
    expect(html).toContain('Give the helper agent a new skill');
    expect(html).toContain('triage · The agent may not apply config changes on its own.');
    expect(html).toContain('sectioned · Renaming the workspace needs workspace.settings.write.');
    expect(html).toContain('?id=cr:cr-held');
    expect(html).not.toContain('A branch request');
  });

  test('no held change: no waiting group', () => {
    expect(render({ list: page, requests: [openRequest] })).not.toContain('Waiting for a person');
  });

  test('more pages: Show more under the list', () => {
    expect(render({ list: { ...page, next_cursor: 'cursor-2' } })).toContain('Show more');
  });

  test('a workspace that keeps its config in git (409 config_volume_off): says so, no list', async () => {
    const text = await renderAnswer(409, { status: 'refused', http_status: 409, code: 'config_volume_off', error: 'This workspace keeps its config in git.' });
    expect(text).toContain('No versions here');
    expect(text).not.toContain('config-versions');
  });

  test('another failure: the error state with Try again', async () => {
    // A refusal the SDK does not send again (it retries a 503 GET), so the page settles at once.
    const text = await renderAnswer(400, { status: 'refused', http_status: 400, code: 'config_cursor_invalid', error: 'The cursor is not one this list gave.' });
    expect(text).toContain('Could not load versions');
    expect(text).toContain('Try again');
  });

  test('every locale has the page: German words from the German catalog', () => {
    const html = render({ list: page, requests: [heldRequest] }, { locale: 'de', messages: catalog('de') });
    expect(html).toContain('Alle Versionen');
    expect(html).toContain('Wartet auf eine Person');
    expect(html).toContain('>Aktuell<');
  });
});
