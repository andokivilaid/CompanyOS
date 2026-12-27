import { afterAll, expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';
import { createRoot } from 'react-dom/client';

import type { SessionMemoryUsage } from '@kortix/sdk';

const browser = new Window({ url: 'http://localhost' });
const originals = new Map<string, PropertyDescriptor | undefined>();
for (const [key, value] of Object.entries({
  window: browser,
  document: browser.document,
  navigator: browser.navigator,
  getComputedStyle: browser.getComputedStyle.bind(browser),
  MutationObserver: browser.MutationObserver,
  IS_REACT_ACT_ENVIRONMENT: true,
})) {
  originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, key, { configurable: true, value });
}

// Memory v2 store rows and a v1 Company row share the same chip.
const usage: SessionMemoryUsage = {
  loaded_at: '2026-12-22T00:00:00.000Z',
  layers: [
    {
      layer_key: 'agent:engineering',
      scope: 'company',
      name: 'Engineering memory',
      store: { kind: 'agent', agent: 'engineering' },
      pages: [{ page_id: 'p-gotcha', type: 'other', title: 'Flaky DB suite', name: 'flaky-db-suite', path: '/Project/Memory/agents/engineering/notes/Flaky DB.md' }],
    },
    { layer_key: 'company', scope: 'company', name: 'Wiki', store: { kind: 'workspace', agent: null }, pages: [{ page_id: 'p-wiki', type: 'decisions', title: 'Wiki plan', path: '/Project/Memory/wiki.md' }] },
    { layer_key: 'memory-me', scope: 'dm', name: 'Only me', store: { kind: 'me', agent: null }, pages: [{ page_id: 'p-me', type: 'other', title: 'My note', path: '/Users/me/Memory/personal.md' }] },
    { layer_key: 'company-legacy', scope: 'company', name: 'Company', pages: [{ page_id: 'p-1', type: 'decisions', title: 'Trunk branch' }] },
  ],
};
const listReads: { key: string; enabled: boolean }[] = [];
const react = await import('@kortix/sdk/react');
mock.module('@kortix/sdk/react', () => ({
  ...react,
  useSessionMemoryUsage: () => ({ data: usage }),
  useProjectMemoryPages: (_p: string, key: string, options: { enabled: boolean }) => {
    listReads.push({ key, enabled: options.enabled });
    return { data: [{ page_id: 'p-1' }], refetch: async () => {} };
  },
}));
mock.module('./memory-href', () => ({
  useMemoryPageHref: () => (_layer: unknown, pageId: string) => `/legacy/${pageId}`,
}));

const { UsedMemoryChip } = await import('./used-memory-chip');
const { TestUiHost } = await import('../../test-utils/ui-host');
const { IntlTestProvider } = await import('../../test-utils/intl');
const { defaultUiMessages } = await import('../../i18n');

const host = document.createElement('div');
document.body.append(host);
const root = createRoot(host);
afterAll(async () => {
  await act(async () => root.unmount());
  for (const [key, descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

test('a Memory v2 store page links to the exact Markdown file in Files and reads no legacy list', async () => {
  await act(async () =>
    root.render(
      <IntlTestProvider locale="en" messages={defaultUiMessages} onError={() => {}}>
        <TestUiHost params={{ id: 'p-1' }}>
          <UsedMemoryChip projectId="p-1" sessionId="s-1" ready />
        </TestUiHost>
      </IntlTestProvider>,
    ),
  );
  const trigger = host.querySelector('button');
  expect(trigger?.textContent).toContain('Engineering memory');
  await act(async () => trigger?.click());
  await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  const links = Array.from(document.querySelectorAll('a')).map((a) => [a.textContent, a.getAttribute('href')]);
  expect(links).toContainEqual(['Flaky DB suite', '/workspaces/p-1/drive?path=Project/Memory/agents/engineering/notes&file=Flaky+DB.md']);
  expect(links).toContainEqual(['Wiki plan', '/workspaces/p-1/drive?path=Project/Memory&file=wiki.md']);
  expect(links).toContainEqual(['My note', '/workspaces/p-1/drive?path=Users/me/Memory&file=personal.md']);
  expect(links).toContainEqual(['Trunk branch', '/legacy/p-1']);
  expect(new Set(listReads.filter((read) => read.enabled).map((read) => read.key))).toEqual(new Set(['company-legacy']));
});
