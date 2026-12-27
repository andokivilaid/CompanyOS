import { afterAll, afterEach, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import type { ReactNode } from 'react';

const win = new Window({ url: 'http://localhost/' });
const saved = new Map<string, PropertyDescriptor | undefined>();
for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'Event', 'MouseEvent', 'CustomEvent', 'MessageEvent', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'localStorage', 'customElements', 'DOMParser', 'IS_REACT_ACT_ENVIRONMENT']) {
  saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  const value = key === 'IS_REACT_ACT_ENVIRONMENT' ? true : Reflect.get(win, key);
  Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
}
const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
const { IntlTestProvider } = await import('../../test-utils/intl');
const { TestUiHost } = await import('../../test-utils/ui-host');
const { TooltipProvider } = await import('../../primitives/tooltip');
const { ProjectScope } = await import('../../internal/project-scope');
const { ShowTool } = await import('../tool/tools/show-tool');
const { configureKortix, platformConfig, toolCallBlock } = await import('@kortix/sdk');
const { useKortixComputerStore } = await import('../../internal/stores/kortix-computer-store');

// The parent session is the active computer (`parent-box`); the embedded
// child's own row points at `child-box`.
const previousConfig = platformConfig();
const previousComputerState = useKortixComputerStore.getState();
const traffic: string[] = [];
let childVolumeStatus: 200 | 404 | 503 = 404;
let childVolumeBox: 'none' | 'running' = 'none';
let childSandboxUrl: string | null = 'https://api.example.test/v1/p/child-box/8000';
configureKortix({
  backendUrl: 'https://api.example.test/v1',
  sandboxId: 'parent-box',
  getToken: async () => 'synthetic',
  fetch: async (input) => {
    const url = String(input);
    traffic.push(url);
    if (url.endsWith('/workspace-volume')) {
      if (childVolumeStatus === 200) return Response.json({ name: 'kws-child', mount: '/workspace', box: childVolumeBox, writable: childVolumeBox === 'none' });
      return Response.json(childVolumeStatus === 404 ? { error: 'no volume', code: 'no_workspace_volume' } : { error: 'volume refused' }, { status: childVolumeStatus });
    }
    if (url.includes('/workspace-volume/files/content?path=%2Fworkspace%2Fsite%2Fstyle.css')) return new Response('h1 { color: green; }', { headers: { 'content-type': 'text/css' } });
    if (url.includes('/workspace-volume/files/content')) return new Response('<link rel="stylesheet" href="style.css"><h1>Child volume report</h1>', { headers: { 'content-type': 'text/html' } });
    if (url.includes('/sessions/ses_child')) return Response.json({ session_id: 'ses_child', sandbox_url: childSandboxUrl });
    return new Response(null, { status: 404 });
  },
});
useKortixComputerStore.setState({ _activeSessionId: 'thr_parent', _activeProjectSessionId: 'ses_parent' });

const roots: ReturnType<typeof createRoot>[] = [];
async function mount(node: ReactNode) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => root.render(
    <QueryClientProvider client={new QueryClient()}>
      <IntlTestProvider locale="en" onError={() => {}}>
        <TooltipProvider>
          <TestUiHost params={{ id: 'proj_test', sessionId: 'ses_parent' }}>{node}</TestUiHost>
        </TooltipProvider>
      </IntlTestProvider>
    </QueryClientProvider>,
  ));
  return host;
}
async function frameSrc(host: HTMLElement, box: string) {
  // Up to 2 s: the frame waits on its fetches (volume lookup, preview config, child session),
  // and a fixed turn count ran out on a loaded runner. It returns as soon as the frame points at `box`.
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && !host.querySelector('iframe')?.getAttribute('src')?.includes(box)) {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  }
  return host.querySelector('iframe')?.getAttribute('src') ?? '';
}
function show(input: Record<string, unknown>) {
  return <ShowTool call={toolCallBlock({ id: 'show_test', sessionID: 'runtime_child', messageID: 'message_test', type: 'tool', tool: 'show', callID: 'show_test', state: { status: 'completed', input, output: '', title: 'show', metadata: {}, time: { start: 1, end: 2 } } })} />;
}
const LOCALHOST = { type: 'url', url: 'http://localhost:3000/', title: 'App' };
const HTML_FILE = { type: 'file', path: '/workspace/site/index.html', title: 'Page' };

afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  document.body.innerHTML = '';
  traffic.length = 0;
  childVolumeStatus = 404;
  childVolumeBox = 'none';
  childSandboxUrl = 'https://api.example.test/v1/p/child-box/8000';
});
afterAll(() => {
  configureKortix(previousConfig);
  useKortixComputerStore.setState(previousComputerState);
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
  win.happyDOM.abort();
});

test('an embedded child show card frames its localhost app from the child computer', async () => {
  const host = await mount(<ProjectScope projectId="proj_test" sessionId="ses_child">{show(LOCALHOST)}</ProjectScope>);
  const src = await frameSrc(host, 'child-box');
  expect(src).toBe('https://api.example.test/v1/p/child-box/3000/');
});

test('an embedded child show card frames its /workspace HTML file from the child computer', async () => {
  const host = await mount(<ProjectScope projectId="proj_test" sessionId="ses_child">{show(HTML_FILE)}</ProjectScope>);
  const src = await frameSrc(host, 'child-box');
  expect(src).toStartWith('https://api.example.test/v1/p/child-box/3211/');
  expect(src).toContain('site/index.html');
});

test('a child with no computer never frames the active parent computer', async () => {
  childSandboxUrl = null;
  const host = await mount(<ProjectScope projectId="proj_test" sessionId="ses_child">{show(LOCALHOST)}</ProjectScope>);
  // The card waits (no frame) rather than show the active session's app.
  expect(await frameSrc(host, 'parent-box')).toBe('');
});

test('a main-session show card keeps the active computer', async () => {
  const host = await mount(<ProjectScope projectId="proj_test" sessionId="ses_parent">{show(LOCALHOST)}</ProjectScope>);
  expect(await frameSrc(host, 'parent-box')).toBe('https://api.example.test/v1/p/parent-box/3000/');
  const html = await mount(show(HTML_FILE));
  expect(await frameSrc(html, 'parent-box')).toStartWith('https://api.example.test/v1/p/parent-box/3211/');
});


test.each(['none', 'running'] as const)('an embedded HTML file with box=%s renders from its own volume in an opaque frame', async (box) => {
  childVolumeStatus = 200;
  childVolumeBox = box;
  if (box === 'none') childSandboxUrl = null;
  const host = await mount(<ProjectScope projectId="proj_test" sessionId="ses_child">{show(HTML_FILE)}</ProjectScope>);
  const src = await frameSrc(host, 'blob:');
  expect(src).toStartWith('blob:');
  // The page's stylesheet is read from the same child volume and inlined: no server stands behind the frame.
  const framed = new DOMParser().parseFromString(await (await fetch(src)).text(), 'text/html');
  expect(framed.querySelector('h1')?.textContent).toBe('Child volume report');
  const css = framed.querySelector('link')?.getAttribute('href') ?? '';
  expect(Buffer.from(css.split(';base64,')[1] ?? '', 'base64').toString()).toBe('h1 { color: green; }');
  expect(traffic.filter((url) => url.includes('/workspace-volume/files/content')).every((url) => url.includes('/sessions/ses_child/'))).toBe(true);
  expect(host.querySelector('iframe')?.getAttribute('sandbox')).not.toContain('allow-same-origin');
  expect(traffic.filter((url) => url.includes('/sessions/') && !url.includes('/workspace-volume'))).toEqual([]);
});

test('an embedded HTML file with an ambiguous volume lookup never requests a sandbox preview', async () => {
  childVolumeStatus = 503;
  const host = await mount(<ProjectScope projectId="proj_test" sessionId="ses_child">{show(HTML_FILE)}</ProjectScope>);
  expect(await frameSrc(host, 'child-box')).toBe('');
  expect(traffic.filter((url) => url.includes('/sessions/') && !url.includes('/workspace-volume'))).toEqual([]);
});
