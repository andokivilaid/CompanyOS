/**
 * A video in a session's Drive mount (`/drives/project/…`, KRTX-6340). The chat
 * card and the side panel used to read the whole file before the player
 * mounted, and a mount lookup that failed sent the read to the session's
 * computer. Here the real card, the real preview and the real file client run
 * over a synthetic backend whose whole-file read never finishes.
 */
import { configureKortix, platformConfig } from '@kortix/sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterAll, afterEach, beforeEach, expect, jest, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { setSessionDriveFilesScope } from '../../../internal/files/session-drive-files';
import { useFilePreviewStore } from '../../../internal/stores/file-preview-store';
import { useKortixComputerStore } from '../../../internal/stores/kortix-computer-store';
import { TooltipProvider } from '../../../primitives/tooltip';
import { SessionIdsProvider } from '../../../providers/session-ids';
import { UiProvider } from '../../../providers/ui-provider';
import { FilePreview } from '../../../session/panel/easy/file-preview';
import { ShowFileActions } from '../../../session/tool/shared/show-helpers';
import { IntlTestProvider } from '../../../test-utils/intl';
import { FilePreviewDialog } from '../../file-preview-dialog';
import { ShowContentRenderer } from '../../renderers/show-content-renderer';
import { DRIVE_PROBE_TIMEOUT_MS } from './use-media-stream';

const API = 'https://api.example.test/v1';
const PATH = '/drives/project/demos/clip.mp4';
const ROUTE = '/api/drive-media/drive-1?path=%2FProject%2Fdemos%2Fclip.mp4';
const STREAM = `${ROUTE}&v=%22v1%22`;
const LINK = '/workspaces/p1/drive?path=Project/demos&file=clip.mp4';

/** What the same-origin media route answers next, and the mounts of the session. */
let media: () => Response | Promise<Response>;
let mounts: () => Response;
const ranges: string[] = [];
/** Requests to the API: the SDK's own client. */
const api: string[] = [];
/** Any file read that is not Drive's: the session's computer, or its Workspace Volume (whose description, `/workspace-volume`, is no file). */
const sandboxReads = () => api.filter((url) => !/\/drives(\/|$)|\/workspace-volume$/.test(url));
const wholeReads = () => api.filter((url) => url.includes('/files/content'));

const partial = () => new Response('x', { status: 206, headers: { etag: '"v1"' } });
const refused = (status: number, message: string) => Response.json({ message }, { status });

const previousConfig = platformConfig();
afterAll(() => configureKortix(previousConfig));

const saved = new Map<string, PropertyDescriptor | undefined>();
let win: Window;
let root: Root;
let container: HTMLElement;
let undoScope: () => void;

beforeEach(() => {
  media = partial;
  mounts = () => Response.json({ drives: [{ driveId: 'drive-1', mountPath: '/drives/project', subdir: '/Project' }], personal: true });
  ranges.length = 0;
  api.length = 0;
  configureKortix({
    backendUrl: API,
    getToken: async () => 'synthetic',
    fetch: async (input) => {
      const url = String(input instanceof Request ? input.url : input);
      api.push(url);
      if (/\/sessions\/(s1|child)\/drives$/.test(url)) return mounts();
      if (url.includes('/files/content')) return new Promise<Response>(() => {});
      return Response.json({ error: 'sandbox not ready (status: stopped)' }, { status: 503 });
    },
  });
  win = new Window({ url: 'http://localhost:3000/' });
  const globals: Record<string, unknown> = {
    window: win, document: win.document, navigator: win.navigator, location: win.location, HTMLElement: win.HTMLElement,
    Element: win.Element, Node: win.Node, MutationObserver: win.MutationObserver, CustomEvent: win.CustomEvent,
    localStorage: win.localStorage, getComputedStyle: win.getComputedStyle.bind(win), IS_REACT_ACT_ENVIRONMENT: true,
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      ranges.push(`${input} ${new Headers(init?.headers).get('range')}`);
      return Promise.race([
        media(),
        new Promise<never>((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })),
      ]);
    },
  };
  for (const [key, value] of Object.entries(globals)) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  useKortixComputerStore.setState({ _activeProjectSessionId: 's1' });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  undoScope();
  useKortixComputerStore.setState({ _activeProjectSessionId: null });
  await win.happyDOM.abort();
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
  saved.clear();
});

async function mount(node: ReactNode, sessionId = 's1') {
  const client = new QueryClient();
  undoScope = setSessionDriveFilesScope({ projectId: 'p1', sessionId: 's1', queryClient: client });
  await act(async () =>
    root.render(
      <IntlTestProvider locale="en" onError={() => {}}>
        <QueryClientProvider client={client}>
          <UiProvider config={{ driveMediaPath: '/api/drive-media' }}>
            <TooltipProvider>
              <SessionIdsProvider projectId="p1" sessionId={sessionId}>{node}</SessionIdsProvider>
            </TooltipProvider>
          </UiProvider>
        </QueryClientProvider>
      </IntlTestProvider>,
    ),
  );
}

async function until(done: () => boolean) {
  for (const deadline = Date.now() + 1_500; !done() && Date.now() < deadline;) {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
  }
}

const card = <ShowContentRenderer type="video" path={PATH} />;
const panel = <FilePreview path={PATH} name="clip.mp4" onClose={() => {}} />;
const player = () => container.querySelector('video');
const button = (label: string) => [...container.querySelectorAll('button')].find((b) => b.textContent === label);
/** The player's own error event, from the page's window. */
const failPlayer = () =>
  act(async () => {
    const event = document.createEvent('Event');
    event.initEvent('error');
    player()?.dispatchEvent(event);
  });
const click = (label: string) => act(async () => button(label)?.click());

for (const [surface, node] of [['chat card', card], ['side panel', panel]] as const) {
  test(`${surface}: a Drive video plays from byte ranges while the whole file is still on its way`, async () => {
    await mount(node);
    await until(() => !!player());
    expect(player()?.getAttribute('src')).toBe(STREAM);
    expect(ranges).toEqual([`${ROUTE} bytes=0-0`]);
    expect(wholeReads()).toEqual([]);
    expect(sandboxReads()).toEqual([]);
  });

  test(`${surface}: a refused file says so, offers Try again and Download, and plays once access is given`, async () => {
    media = () => refused(403, 'You do not have access to this folder');
    await mount(node);
    await until(() => !!button('Try again'));
    expect(container.textContent).toContain('You do not have access to this folder');
    expect(button('Download')).toBeDefined();
    const drive = [...container.querySelectorAll('a')].find((a) => a.textContent === 'Open in Drive');
    expect(drive?.getAttribute('href')).toBe(LINK);
    expect(player()).toBeNull();
    expect(sandboxReads()).toEqual([]);
    expect(wholeReads()).toEqual([]);

    media = partial;
    await click('Try again');
    await until(() => !!player());
    expect(player()?.getAttribute('src')).toBe(STREAM);
  });

  test(`${surface}: a folder this session does not mount is refused, never read from the computer`, async () => {
    mounts = () => Response.json({ drives: [], personal: true });
    await mount(node);
    await until(() => !!button('Try again'));
    expect(button('Try again')).toBeDefined();
    expect(container.textContent).toContain('This session does not have that Drive folder');
    expect(ranges).toEqual([]);
    expect(sandboxReads()).toEqual([]);
    expect(container.textContent).not.toContain('Open in Drive');
  });

  test(`${surface}: a player that cannot play the stream shows the error, and Try again starts it over`, async () => {
    await mount(node);
    await until(() => !!player());
    await failPlayer();
    await until(() => !!button('Try again'));
    expect(player()).toBeNull();
    expect(wholeReads()).toEqual([]);
    await click('Try again');
    await until(() => !!player());
    expect(player()?.getAttribute('src')).toBe(STREAM);
  });
}

test('a mount lookup that fails is an error, never a read of the computer', async () => {
  mounts = () => refused(403, 'You cannot read this session');
  await mount(card);
  await until(() => !!button('Try again'));
  expect(container.textContent).toContain('You cannot read this session');
  expect(sandboxReads()).toEqual([]);
});

test('a card of an embedded session resolves the path in that session, not in the open one', async () => {
  await mount(card, 'child');
  await until(() => !!player());
  expect(player()?.getAttribute('src')).toBe(STREAM);
  expect(api).toEqual([`${API}/workspaces/p1/sessions/child/drives`]);
});

for (const sessionId of ['s1', 'child']) {
  test(`Refresh on a card of ${sessionId === 's1' ? 'the open' : 'an embedded'} session plays the version the agent just wrote`, async () => {
    await mount(<><ShowFileActions path={PATH} />{card}</>, sessionId);
    await until(() => !!player());
    media = () => new Response('x', { status: 206, headers: { etag: '"v2"' } });
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')?.click());
    await until(() => player()?.getAttribute('src') !== STREAM);
    expect(player()?.getAttribute('src')).toBe(`${ROUTE}&v=%22v2%22`);
  });
}

test('storage that never answers ends the spinner with an error, no sooner than idle storage needs to wake', async () => {
  media = () => new Promise<Response>(() => {});
  jest.useFakeTimers();
  try {
    const pass = (ms: number) => act(async () => { jest.advanceTimersByTime(ms); });
    await mount(card);
    for (let i = 0; i < 20 && ranges.length === 0; i++) await pass(1);
    expect(ranges).toHaveLength(1);
    await pass(DRIVE_PROBE_TIMEOUT_MS - 100);
    expect(button('Try again')).toBeUndefined();
    for (let i = 0; i < 20; i++) await pass(10);
    expect(container.textContent).toContain('Failed to load file');
    expect(button('Try again')).toBeDefined();
    expect(wholeReads()).toEqual([]);
  } finally {
    jest.useRealTimers();
  }
});

test('a file that does not answer ranges is read whole, as before', async () => {
  media = () => new Response('whole', { status: 200 });
  await mount(card);
  await until(() => wholeReads().length > 0);
  expect(wholeReads()).toEqual([`${API}/drives/drive-1/files/content?path=%2FProject%2Fdemos%2Fclip.mp4`]);
});

test('Open in Drive on the card and in the panel goes to the exact folder with the file open', async () => {
  await mount(<ShowFileActions path={PATH} />);
  const link = () => container.querySelector('a[aria-label="Open in Drive"]')?.getAttribute('href');
  await until(() => !!link());
  expect(link()).toBe(LINK);
  await mount(panel);
  await until(() => !!link() && !!player());
  expect(link()).toBe(LINK);
  // A page with no side panel opens the file in the dialog.
  useFilePreviewStore.setState({ isOpen: true, filePath: PATH, owner: undefined });
  await mount(<FilePreviewDialog />);
  const dialogLink = () => document.querySelector('a[aria-label="Open in Drive"]')?.getAttribute('href');
  await until(() => !!dialogLink());
  expect(dialogLink()).toBe(LINK);
  useFilePreviewStore.setState({ isOpen: false, filePath: null });
  await mount(<ShowFileActions path="/workspace/clip.mp4" />);
  await until(() => !link());
  expect(link()).toBeUndefined();
});
