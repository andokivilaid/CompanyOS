import { afterAll, afterEach, expect, spyOn, test } from 'bun:test';
import { configureKortix } from '@kortix/sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Window } from 'happy-dom';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

/** The folder picker of an agent's access names a folder as Drive does, and says when Drive did not load. */

const browser = new Window({ url: 'http://localhost/workspaces/p1' });
for (const [key, value] of Object.entries({
  window: browser, document: browser.document, navigator: browser.navigator, HTMLElement: browser.HTMLElement, Element: browser.Element, Node: browser.Node,
  Event: browser.Event, CustomEvent: browser.CustomEvent, NodeFilter: browser.NodeFilter, MutationObserver: browser.MutationObserver, ResizeObserver: browser.ResizeObserver,
  localStorage: browser.localStorage, getComputedStyle: browser.getComputedStyle.bind(browser), requestAnimationFrame: browser.requestAnimationFrame.bind(browser),
  cancelAnimationFrame: browser.cancelAnimationFrame.bind(browser), IS_REACT_ACT_ENVIRONMENT: true,
})) Object.defineProperty(globalThis, key, { configurable: true, value });

let listing: () => Response;
const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(async (input: RequestInfo | URL) => {
  const { pathname } = new URL(input instanceof Request ? input.url : String(input));
  if (pathname === '/drives') return Response.json({ drives: [{ driveId: 'd1', personalFolder: '/Users/ana' }] });
  if (pathname === '/drives/d1/files') return listing();
  if (pathname === '/drives/d1/agents/editor/mounts') return Response.json({ mounts: [], skipped: [], slots: 5 });
  if (pathname === '/drives/d1/access') return Response.json({ path: '/', access: 'manage', grants: [] });
  return Response.json({ project_id: 'p1', experimental: { drives: true } });
}, { preconnect: () => {} }));
configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });
const { IntlTestProvider } = await import('../../test-utils/intl');
const { TestUiHost } = await import('../../test-utils/ui-host');
const { AgentDrivesSection } = await import('./agent-drives-section');

let root: Root | undefined;
afterEach(async () => { await act(async () => root?.unmount()); });
afterAll(() => fetchSpy.mockRestore());
/** Renders until the page shows what the test looks for: a busy machine takes longer than any fixed wait. */
async function until(done: () => unknown) {
  for (const deadline = Date.now() + 4_000; !done() && Date.now() < deadline;) {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
  }
}
/** Presses a button once it is there, and waits for the text that answers it. */
const press = async (label: string, answer: string) => {
  const button = () => Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.includes(label));
  await until(button);
  if (!button()) throw new Error(`No button "${label}" in: ${document.body.textContent}`);
  await act(async () => button()?.click());
  await until(() => document.body.textContent?.includes(answer));
  expect(document.body.textContent).toContain(answer);
};

test('a folder list that fails says so, never "no folders"; Try again shows the project folder by its one name', async () => {
  listing = () => Response.json({ error: 'Not found' }, { status: 404 });
  const host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => root?.render(
    <IntlTestProvider><TestUiHost viewerId="user-1"><QueryClientProvider client={client}><AgentDrivesSection projectId="p1" agentName="editor" ownRow={<span />} /></QueryClientProvider></TestUiHost></IntlTestProvider>,
  ));
  await press('Add folder', "Couldn't load Drive");
  expect(document.body.textContent).not.toContain('No folders here.');

  listing = () => Response.json({ entries: ['Project', 'Workspace', 'Users'].map((name) => ({ name, path: `/${name}`, type: 'dir' })), access: 'manage' });
  await press('Try again', 'Project files');
  const rows = Array.from(document.querySelectorAll('li button'), (b) => b.textContent);
  expect(rows).toEqual(['Project files/drives/project', 'Workspace (folder)']);
  await press('Project files', 'Add Project files');
  expect(document.querySelector('nav')?.textContent).toBe('All filesProject files');
});
