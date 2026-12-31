/** A file or an artifact of a chat over the page: beside its session's chat, with everything that session made one click away. */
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
    if (/\/p1\/artifacts(\?|$)/.test(url)) return Response.json({ artifacts: MADE });
    if (url.includes('/artifacts/')) return Response.json({ error: 'missing' }, { status: 404 });
    if (url.endsWith('/sessions/s1')) return Response.json({ session_id: 's1', project_id: 'p1', status: 'running', agent_name: 'pilot' });
    if (url.endsWith('/sessions/s1/prompts')) return Response.json({ prompts: [], sent: [] });
    if (url.includes('/sessions/s1/')) return Response.json({ error: 'missing', code: 'session_log_missing' }, { status: 404 });
    return Response.json({});
  },
});

const made = (n: number) => ({ artifact_id: `${n}2222222-2222-4222-8222-222222222222`, project_id: '11111111-1111-4111-8111-111111111111', title: `Hero ${n}`, type: 'html', kind: 'page', created_at: `2030-01-0${n}T00:00:00Z`, updated_at: `2030-01-0${n}T00:00:00Z` });
// The API answers newest change first.
const MADE = [made(2), made(1)];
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

test('the window has one close control, and its toolbar moves the file to the right panel', async () => {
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

test('back and forward walk everything the session made, and the ends stay put', async () => {
  registerFileOverPageHost('p1');
  function Host() {
    const item = useFileOverPageStore((s) => s.shown);
    return <FileOverPage item={item} onClose={closeFileOverPage} />;
  }
  useFileOverPageStore.setState({ shown: { target: { kind: 'file', path: NOTES, owner: OWNER }, from: OWNER } });
  await render(<Host />);
  const bar = () => document.querySelector<HTMLElement>('[data-testid="file-over-page-bar"]')!;
  const press = async (name: string) => { await act(async () => bar().querySelector<HTMLElement>(`button[aria-label="${name}"]`)!.click()); await settle(); };
  const place = () => bar().querySelector('[data-testid="made-position"]')?.textContent;
  // A file the log no longer names still has its place: first.
  expect(place()).toBe('1 of 3');
  await press('Previous artifact');
  expect(place()).toBe('1 of 3');
  await press('Next artifact');
  expect(place()).toBe('1 of 2');
  expect(bar().querySelector('h2')!.textContent).toBe('Hero 1');
  await press('Next artifact');
  await press('Next artifact');
  expect(place()).toBe('2 of 2');
  expect(bar().querySelector('h2')!.textContent).toBe('Hero 2');
  await press('Previous artifact');
  expect(place()).toBe('1 of 2');
});

test('full screen hides the chat until asked for, and Escape leaves it before it closes the window', async () => {
  let closed = 0;
  await render(<FileOverPage item={{ target: { kind: 'file', path: NOTES, owner: OWNER }, from: OWNER }} onClose={() => { closed += 1; }} />);
  const page = () => document.querySelector<HTMLElement>('[data-testid="file-over-page"]')!;
  const press = (name: string) => act(async () => page().querySelector<HTMLElement>(`button[aria-label="${name}"]`)!.click());
  const chat = () => !page().querySelector('aside')!.classList.contains('hidden');
  const escape = () => act(async () => { page().dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }) as unknown as Event); });
  expect(chat()).toBe(true);
  await press('Full screen');
  expect(page().hasAttribute('data-full')).toBe(true);
  expect(chat()).toBe(false);
  await act(async () => [...page().querySelectorAll<HTMLElement>('button')].find((b) => b.textContent === 'Chat')!.click());
  expect(chat()).toBe(true);
  await escape();
  expect(page().hasAttribute('data-full')).toBe(false);
  expect(closed).toBe(0);
  await escape();
  expect(closed).toBe(1);
});

test('the toolbar hides, and stays hidden for the next file', async () => {
  const item = { target: { kind: 'file' as const, path: NOTES, owner: OWNER }, from: OWNER };
  await render(<FileOverPage item={item} onClose={() => {}} />);
  const hide = () => document.querySelector<HTMLElement>('button[aria-label="Hide toolbar"]');
  await act(async () => hide()!.click());
  expect(hide()).toBeNull();
  await unmount?.();
  await render(<FileOverPage item={item} onClose={() => {}} />);
  await act(async () => document.querySelector<HTMLElement>('button[aria-label="Show toolbar"]')!.click());
  expect(hide()).not.toBeNull();
});
