/** A file or an artifact of a chat over the page: beside its session's chat, with full screen to the right panel. */
import { afterEach, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
const win = new Window({ width: 1440, height: 900, url: 'http://localhost/' });
const globals = globalThis as Record<string, unknown>;
for (const key of ['document', 'navigator', 'location', 'history', 'localStorage', 'customElements']) globals[key] = Reflect.get(win, key);
globals.window = win;
globals.getComputedStyle = win.getComputedStyle.bind(win);
globals.requestAnimationFrame = (cb: () => void) => setTimeout(cb, 0);
globals.cancelAnimationFrame = (id: number) => clearTimeout(id);
for (const key of Object.getOwnPropertyNames(win)) {
  if (/^[A-Z]/.test(key) && !(key in globals)) globals[key] = Reflect.get(win, key);
}
for (const key of ['Event', 'CustomEvent', 'FocusEvent', 'KeyboardEvent', 'MouseEvent', 'PointerEvent']) globals[key] = Reflect.get(win, key);

const { configureKortix } = await import('@kortix/sdk');
const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
const { IntlTestProvider } = await import('../test-utils/intl');
const { TestUiHost } = await import('../test-utils/ui-host');
const { OpensInPanelProvider } = await import('../files/viewer/over-page');
const { ProjectScope } = await import('../internal/project-scope');
const { registerChatSidePanel, useChatSidePanelStore } = await import('../internal/stores/chat-side-panel-store');
const { closeFileOverPage, openArtifactOverPage, postedSession, registerFileOverPageHost, useFileOverPageStore } = await import('../internal/stores/file-over-page-store');
const { useFilePreview, useFilePreviewStore } = await import('../internal/stores/file-preview-store');
const { FileOverPage } = await import('./file-over-page');

configureKortix({
  backendUrl: 'http://api.example.test/v1',
  getToken: async () => 'synthetic',
  fetch: async (input) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.endsWith('/sessions/s1')) return Response.json({ session_id: 's1', project_id: 'p1', status: 'running', agent_name: 'pilot' });
    if (url.endsWith('/sessions/s1/prompts')) return Response.json({ prompts: [], sent: [] });
    if (url.includes('/sessions/s1/')) return Response.json({ error: 'missing', code: 'session_log_missing' }, { status: 404 });
    return Response.json({});
  },
});

const OWNER = { projectId: 'p1', sessionId: 's1' };
const NOTES = '/workspace/critique.md';
const shown = () => useFileOverPageStore.getState().shown;
const panel = () => useChatSidePanelStore.getState().target;
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });

let unmount: (() => Promise<void>) | undefined;
async function render(node: ReactNode) {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => root.render(
    <QueryClientProvider client={client}>
      <IntlTestProvider><TestUiHost>{node}</TestUiHost></IntlTestProvider>
    </QueryClientProvider>,
  ));
  await settle();
  unmount = async () => {
    await act(async () => root.unmount());
    client.clear();
    host.remove();
  };
}

afterEach(async () => {
  await unmount?.();
  unmount = undefined;
  win.happyDOM.setViewport({ width: 1440, height: 900 });
  useFileOverPageStore.setState({ projectId: null, shown: null });
  useChatSidePanelStore.setState({ hosts: 0, target: null });
  useFilePreviewStore.getState().closePreview();
});

function Chip({ panel: straight = false }: { panel?: boolean }) {
  const { openPreview, openInPanel } = useFilePreview();
  return <button type="button" data-chip onClick={() => (straight ? openInPanel : openPreview)(NOTES)} />;
}
const click = () => act(async () => document.querySelector<HTMLElement>('[data-chip]')!.click());

test('a file in a chat opens over the page with the session it came from; the panel stays closed', async () => {
  registerChatSidePanel();
  registerFileOverPageHost('p1');
  await render(<ProjectScope {...OWNER} embedded><Chip /></ProjectScope>);
  await click();
  expect(shown()).toMatchObject({ target: { kind: 'file', path: NOTES, owner: OWNER }, from: OWNER });
  expect(panel()).toBeNull();
});

test.each([
  ['with no such window on the page', async () => {}, () => <Chip />],
  ['on a narrow screen', async () => { registerFileOverPageHost('p1'); win.happyDOM.setViewport({ width: 900, height: 900 }); }, () => <Chip />],
  ['from inside the right panel', async () => { registerFileOverPageHost('p1'); }, () => <OpensInPanelProvider><Chip /></OpensInPanelProvider>],
  ['asked for by name', async () => { registerFileOverPageHost('p1'); }, () => <Chip panel />],
])('%s a file opens in the right panel, as before', async (_name, prepare, chip) => {
  registerChatSidePanel();
  await prepare();
  await render(<ProjectScope {...OWNER} embedded>{chip()}</ProjectScope>);
  await click();
  expect(shown()).toBeNull();
  expect(panel()).toMatchObject({ kind: 'file', path: NOTES });
});

test('an artifact link opens over the page only from a chat of the same workspace', () => {
  const PROJECT = '11111111-1111-4111-8111-111111111111';
  const link = (project: string) => `http://localhost/workspaces/${project}/artifacts/22222222-2222-4222-8222-222222222222`;
  registerFileOverPageHost(PROJECT);
  const loose = document.createElement('a');
  expect(openArtifactOverPage(loose, link(PROJECT))).toBe(false);
  const chat = document.createElement('div');
  for (const [name, value] of Object.entries(postedSession('s1'))) chat.setAttribute(name, value!);
  chat.append(loose);
  expect(openArtifactOverPage(loose, link('33333333-3333-4333-8333-333333333333'))).toBe(false);
  expect(openArtifactOverPage(loose, link(PROJECT))).toBe(true);
  expect(shown()).toEqual({ target: { kind: 'artifact', url: link(PROJECT) }, from: { projectId: PROJECT, sessionId: 's1' }, toPanel: undefined });
});

test('the window has one close control, and full screen closes it and opens the file in the right panel', async () => {
  registerChatSidePanel();
  let closed = 0;
  await render(<FileOverPage item={{ target: { kind: 'file', path: NOTES, owner: OWNER }, from: OWNER }} onClose={() => { closed += 1; closeFileOverPage(); }} />);
  const named = (name: string) => [...document.querySelectorAll<HTMLElement>(`[data-testid="file-over-page"] button[aria-label="${name}"]`)];
  expect(named('Close')).toHaveLength(1);
  const [full, ...others] = named('Open in right panel');
  expect(others).toEqual([]);
  await act(async () => full!.click());
  expect(closed).toBe(1);
  expect(panel()).toMatchObject({ kind: 'file', path: NOTES, owner: OWNER });
});
