import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import type { ReactNode } from 'react';

const win = new Window({ url: 'http://localhost/' });
const saved = new Map<string, PropertyDescriptor | undefined>();
for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'Event', 'MouseEvent', 'CustomEvent', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'localStorage', 'customElements', 'IS_REACT_ACT_ENVIRONMENT']) {
  saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  const value = key === 'IS_REACT_ACT_ENVIRONMENT' ? true : Reflect.get(win, key);
  Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
}
const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
const { IntlTestProvider } = await import('../../test-utils/intl');
const { TestUiHost } = await import('../../test-utils/ui-host');
const { ProjectScope } = await import('../../internal/project-scope');
const { ReadTool } = await import('../tool/tools/read-tool');
const { ServicePreviewViewport, useProxyUrl, useServicePreview } = await import('../tool/shared/infrastructure-preview');
const { UnifiedMarkdown } = await import('../../markdown/unified-markdown');
const { MessageAttachments } = await import('../turn/user-message');
const { useSandboxImageSrc } = await import('../media/sandbox-image');
const { configureKortix, platformConfig, toolCallBlock } = await import('@kortix/sdk');
const { useFilePreviewStore } = await import('../../internal/stores/file-preview-store');
const { useSessionBrowserStore } = await import('../../internal/stores/session-browser-store');
const { useKortixComputerStore } = await import('../../internal/stores/kortix-computer-store');

const { useSessionFileSource } = await import('../../files/runtime/session-file-source');
const previousConfig = platformConfig();
const previousBrowserState = useSessionBrowserStore.getState();
const previousComputerState = useKortixComputerStore.getState();
const requests: string[] = [];
let childAvailable = true;
let childAsleep = false;
/** The child keeps /workspace on a Workspace Volume. */
let childVolume = false;
let childVolumeLookupStatus: number | null = null;
/** Holds the first text read, which then answers "asleep". */
let slowFirst: Promise<void> | null = null;
configureKortix({ backendUrl: 'https://api.example.test/v1', getToken: async () => 'synthetic', fetch: async (input) => {
  const url = String(input);
  requests.push(url);
  if (url.endsWith('/p/config')) return Response.json({});
  if (url.includes('/ses_child/start')) { childAsleep = false; return Response.json({ stage: 'ready', agent_name: 'a', retriable: false, sandbox: null }); }
  if (url.endsWith('/sessions/ses_child/workspace-volume') && childVolumeLookupStatus !== null) return Response.json({ error: 'Volume lookup refused' }, { status: childVolumeLookupStatus });
  if (url.endsWith('/sessions/ses_child/workspace-volume')) return childVolume ? Response.json({ name: 'kws-ses_child', region: null, mount: '/workspace', box: childAsleep ? 'stopped' : 'running', writable: childAsleep }) : Response.json({ error: 'no volume', code: 'no_workspace_volume' }, { status: 404 });
  if (childVolume && url.includes('/sessions/ses_child/workspace-volume/files/content')) return new Response('VOLUME CONTENT', { headers: { etag: '"v1"' } });
  if (slowFirst && url.includes('/file/content')) { const wait = slowFirst; slowFirst = null; await wait; return Response.json({ error: 'sandbox not ready (status: stopped)', code: 'sandbox_not_ready' }, { status: 503 }); }
  if (childAsleep && url.includes('/p/child-box/')) return Response.json({ error: 'sandbox not ready (status: stopped)', code: 'sandbox_not_ready' }, { status: 503 });
  if (url.endsWith('/sessions/ses_child/drives')) return Response.json({ drives: [{ driveId: 'drive_1', name: 'Agent', kind: 'project', mountPath: '/drives/agent', readOnly: false, subdir: '/Agents/pilot' }] });
  if (url.includes('/drives/drive_1/files/content')) return new Response('DRIVE CONTENT');
  if (url.includes('/sessions/')) return Response.json({ session_id: 'ses_child', sandbox_url: childAvailable ? 'https://stale-origin.example.test/v1/p/child-box/8000' : null });
  if (url.includes('/p/child-box/8000/file/content')) return Response.json({ type: 'text', content: 'CHILD CONTENT' });
  if (url.includes('/p/child-box/8000/file/raw')) return new Response('CHILD BYTES');
  if (url.includes('/p/child-box/8000/kortix/part/')) return new Response('CHILD ATTACHMENT', { headers: { 'content-type': 'text/plain' } });
  throw new Error(`Unexpected request: ${url}`);
} });
function Content() {
  const owner = useFilePreviewStore((s) => s.owner);
  return owner ? <OwnedContent owner={owner} /> : null;
}
function OwnedContent({ owner, asleep, path = PATH }: { owner: { projectId: string; sessionId: string }; asleep?: 'skip' | 'wake'; path?: string }) {
  const source = useSessionFileSource(owner, asleep);
  const text = source.useFileContent(path);
  const binary = source.useBinaryBlob(path);
  return <div data-content>{text.error instanceof Error ? text.error.message : text.data?.content}{binary.error ?? ''}<span data-binary>{binary.blob?.size}</span></div>;
}
const PATH = '/workspace/report.txt';
const roots: ReturnType<typeof createRoot>[] = [];
async function mount(node: ReactNode) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => root.render(<QueryClientProvider client={new QueryClient()}><IntlTestProvider locale="en" onError={() => {}}><TestUiHost params={{ id: 'proj_test', sessionId: 'ses_parent' }}>{node}</TestUiHost></IntlTestProvider></QueryClientProvider>));
  return host;
}
function read() {
  return <ReadTool call={toolCallBlock({ id: 'read_test', sessionID: 'runtime_child', messageID: 'message_test', type: 'tool', tool: 'read', callID: 'read_test', state: { status: 'completed', input: { filePath: PATH }, output: 'child contents', title: 'read', metadata: {}, time: { start: 1, end: 2 } } })} />;
}
beforeAll(() => {
  useSessionBrowserStore.getState().setActiveSessionId('thr_parent');
  useKortixComputerStore.setState({ _activeSessionId: 'thr_parent', _activeProjectSessionId: 'ses_parent' });
});
afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  document.body.innerHTML = '';
  requests.length = 0;
  childAvailable = true;
  childAsleep = false;
  childVolume = false;
  childVolumeLookupStatus = null;
  useSessionBrowserStore.setState({ fileOpenBySession: {} });
  useFilePreviewStore.getState().closePreview();
});
afterAll(() => {
  configureKortix(previousConfig);
  useSessionBrowserStore.setState(previousBrowserState);
  useKortixComputerStore.setState(previousComputerState);
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
  win.happyDOM.abort();
});
test('a child read opens a child-owned preview, never the active parent panel', async () => {
  const host = await mount(<ProjectScope projectId="proj_test" sessionId="ses_child">{read()}<Content /></ProjectScope>);
  const button = [...host.querySelectorAll<HTMLElement>('[role=button]')].find((node) => node.textContent?.includes('report.txt'));
  expect(button).toBeDefined();
  if (!button) throw new Error('File control missing.');
  await act(async () => button.click());
  expect(useSessionBrowserStore.getState().fileOpenBySession.thr_parent).toBeUndefined();
  expect(useFilePreviewStore.getState()).toMatchObject({ isOpen: true, filePath: PATH, owner: { projectId: 'proj_test', sessionId: 'ses_child' } });
  for (let i = 0; i < 10 && !host.querySelector('[data-content]')?.textContent?.includes('CHILD CONTENT'); i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  expect(host.querySelector('[data-content]')?.textContent).toContain('CHILD CONTENT');
  expect(requests.some((url) => url.includes('/p/child-box/8000/file/content'))).toBe(true);
  expect(requests.some((url) => url.includes('/p/child-box/8000/file/raw'))).toBe(true);
  expect(requests.some((url) => url.includes('parent-box'))).toBe(false);
  expect(useKortixComputerStore.getState()._activeProjectSessionId).toBe('ses_parent');
});
test("a file in the child's drive mount reads the drive, not the child's computer", async () => {
  const host = await mount(<OwnedContent owner={{ projectId: 'proj_test', sessionId: 'ses_child' }} path="/drives/agent/Files/critique.md" />);
  const content = () => host.querySelector('[data-content]')?.textContent;
  for (let i = 0; i < 20 && !content()?.includes('DRIVE CONTENT13'); i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  expect(content()).toContain('DRIVE CONTENT13');
  expect(requests.some((url) => url.includes('/p/child-box/'))).toBe(false);
});
test('the same main-session read still opens the ordinary active panel', async () => {
  const host = await mount(read());
  const button = [...host.querySelectorAll<HTMLElement>('[role=button]')].find((node) => node.textContent?.includes('report.txt'));
  expect(button).toBeDefined();
  if (!button) throw new Error('File control missing.');
  await act(async () => button.click());
  expect(useSessionBrowserStore.getState().fileOpenBySession.thr_parent?.path).toBe(PATH);
  expect(useFilePreviewStore.getState().isOpen).toBe(false);
});

test('a child attachment part previews its bytes, not a path on the parent computer', async () => {
  const src = '/kortix/part/thread/message/part';
  const host = await mount(
    <ProjectScope projectId="proj_test" sessionId="ses_child" embedded>
      <MessageAttachments attachments={[{ key: 'note', filename: 'notes.txt', mime: 'text/plain', src }]} />
    </ProjectScope>,
  );
  await act(async () => host.querySelector('button')!.click());
  for (let i = 0; i < 20 && !document.body.textContent?.includes('CHILD ATTACHMENT'); i++) {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  }
  expect(document.body.textContent).toContain('CHILD ATTACHMENT');
  expect(requests.filter((url) => url.includes('/kortix/part/'))).toEqual([`https://api.example.test/v1/p/child-box/8000${src}`]);
});

function AttachmentImage({ path }: { path: string }) {
  const { resolvedSrc } = useSandboxImageSrc(path);
  return <span data-image-url={resolvedSrc} />;
}

test('a child image attachment on disk uses the child file source', async () => {
  const host = await mount(
    <ProjectScope projectId="proj_test" sessionId="ses_child" embedded>
      <AttachmentImage path="/workspace/uploads/photo.png" />
    </ProjectScope>,
  );
  const src = () => host.querySelector('[data-image-url]')?.getAttribute('data-image-url');
  for (let i = 0; i < 20 && !src(); i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  expect(await (await fetch(src()!)).text()).toBe('CHILD BYTES');
  expect(requests.filter((url) => url.includes('/file/raw'))).toEqual(['https://api.example.test/v1/p/child-box/8000/file/raw?path=uploads%2Fphoto.png']);
});

function ServicePreview() {
  const preview = useServicePreview('http://localhost:3000/demo');
  return <ServicePreviewViewport preview={preview} />;
}

function PreviewTargets() {
  const url = useProxyUrl('http://localhost:3000/demo');
  return <><a data-service={url?.proxyUrl} /><UnifiedMarkdown trust="agent" content="[Demo](http://localhost:3000/demo)" /></>;
}

test('a child service preview and markdown link resolve the child’s address', async () => {
  const host = await mount(<ProjectScope projectId="proj_test" sessionId="ses_child" embedded><PreviewTargets /></ProjectScope>);
  const href = () => host.querySelector('a[href]')?.getAttribute('href');
  for (let i = 0; i < 20 && !href(); i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  expect(href()).toBe('https://api.example.test/v1/p/child-box/3000/demo');
  expect(host.querySelector('[data-service]')?.getAttribute('data-service')).toBe(href());
});

test('a child preview with no address never frames the parent or the viewer’s localhost', async () => {
  childAvailable = false;
  const host = await mount(<ProjectScope projectId="proj_test" sessionId="ses_child" embedded><ServicePreview /><PreviewTargets /></ProjectScope>);
  for (let i = 0; i < 20 && !host.querySelector('button'); i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  expect(host.querySelector('iframe')).toBeNull();
  expect(host.querySelector('a[href]')).toBeNull();
  expect(host.querySelector('button')).not.toBeNull();
  expect(requests.filter((url) => !url.endsWith('/p/config'))).toEqual(['https://api.example.test/v1/workspaces/proj_test/sessions/ses_child']);
});

test('an unavailable child never falls back to parent bytes', async () => {
  childAvailable = false;
  const host = await mount(<ProjectScope projectId="proj_test" sessionId="ses_child">{read()}<Content /></ProjectScope>);
  const button = [...host.querySelectorAll<HTMLElement>('[role=button]')].find((node) => node.textContent?.includes('report.txt'));
  if (!button) throw new Error('File control missing.');
  await act(async () => button.click());
  for (let i = 0; i < 10 && !host.querySelector('[data-content]')?.textContent?.includes('no available computer'); i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  expect(host.querySelector('[data-content]')?.textContent).toContain('no available computer');
  expect(requests.every((url) => !url.includes('/file/'))).toBe(true);
  expect(useSessionBrowserStore.getState().fileOpenBySession.thr_parent).toBeUndefined();
});

test('a sleeping computer: a preview leaves it asleep, and opening the file wakes it and reads it', async () => {
  const owner = { projectId: 'proj_test', sessionId: 'ses_child' };
  const settled = async (host: HTMLElement, text: string) => {
    for (let i = 0; i < 20 && !host.querySelector('[data-content]')?.textContent?.includes(text); i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    return host.querySelector('[data-content]')?.textContent;
  };
  childAsleep = true;
  expect(await settled(await mount(<OwnedContent owner={owner} asleep="skip" />), 'no available computer')).toContain('no available computer');
  expect(requests.some((url) => url.includes('/start'))).toBe(false);
  // Both at once: the opened file never joins the card's read, and the card draws once the computer is up.
  const both = await mount(<><OwnedContent owner={owner} asleep="skip" /><OwnedContent owner={owner} asleep="wake" /></>);
  const texts = () => [...both.querySelectorAll('[data-content]')].map((node) => node.textContent?.includes('CHILD CONTENT'));
  for (let i = 0; i < 40 && !texts().every(Boolean); i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  expect(texts()).toEqual([true, true]);
  expect(requests.some((url) => url.includes('/sessions/ses_child/start'))).toBe(true);
});

test('a card whose first read answers "asleep" only after the wake still draws', async () => {
  const owner = { projectId: 'proj_test', sessionId: 'ses_child' };
  let release = () => {};
  slowFirst = new Promise((resolve) => { release = resolve; });
  childAsleep = true;
  const host = await mount(<><OwnedContent owner={owner} asleep="skip" /><OwnedContent owner={owner} asleep="wake" /></>);
  const texts = () => [...host.querySelectorAll('[data-content]')].map((node) => node.textContent?.includes('CHILD CONTENT'));
  const tick = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  for (let i = 0; i < 40 && !texts()[1]; i++) await tick();
  release();
  for (let i = 0; i < 40; i++) await tick();
  expect(texts()).toEqual([true, true]);
});

test('a sleeping computer whose session keeps /workspace on a Workspace Volume: opening the file reads the volume and never wakes it', async () => {
  childAsleep = true;
  childVolume = true;
  const host = await mount(<OwnedContent owner={{ projectId: 'proj_test', sessionId: 'ses_child' }} asleep="wake" />);
  const drawn = () => host.querySelector('[data-content]')?.textContent ?? '';
  for (let i = 0; i < 40 && !(drawn().includes('VOLUME CONTENT') && host.querySelector('[data-binary]')?.textContent); i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  expect(drawn()).toContain('VOLUME CONTENT');
  expect(host.querySelector('[data-binary]')?.textContent).toBe(String('VOLUME CONTENT'.length));
  expect(requests.some((url) => url.includes('/start'))).toBe(false);
  expect(requests.some((url) => url.includes('/p/child-box/'))).toBe(false);
});


test.each([503, 404])('opening a child file when volume lookup returns HTTP %i shows the refusal without waking or contacting the box', async (status) => {
  childAsleep = true;
  childVolume = true;
  childVolumeLookupStatus = status;
  const host = await mount(<OwnedContent owner={{ projectId: 'proj_test', sessionId: 'ses_child' }} asleep="wake" />);
  const drawn = () => host.querySelector('[data-content]')?.textContent;
  for (const deadline = Date.now() + 1_000; !drawn()?.includes('Volume lookup refused') && Date.now() < deadline;) {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
  }
  expect(requests.filter((url) => !url.endsWith('/sessions/ses_child/workspace-volume'))).toEqual([]);
  expect(drawn()).toContain('Volume lookup refused');
});
