import { configureKortix, platformConfig } from '@kortix/sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';

import { useKortixComputerStore } from '../../internal/stores/kortix-computer-store';
import { SessionIdsProvider } from '../../providers/session-ids';
import { TooltipProvider } from '../../primitives/tooltip';
import { ShowFileActions } from '../../session/tool/shared/show-helpers';
import { IntlTestProvider } from '../../test-utils/intl';

// The active (parent) computer: it has a different file at every path the child shows.
const activeBlobReads: string[] = [];
const activeTextReads: string[] = [];
mock.module('../runtime/hooks/use-binary-blob', () => ({
  binaryBlobKeys: { all: ['binary-blob'], file: (serverUrl: string, path: string) => ['binary-blob', serverUrl, path] },
  useBinaryBlob: (path: string | null) => {
    if (!path) return { blobUrl: null, blob: null, isLoading: false, error: null };
    activeBlobReads.push(path);
    const blob = new Blob(['PARENT BYTES']);
    return { blobUrl: URL.createObjectURL(blob), blob, isLoading: false, error: null };
  },
}));
mock.module('../runtime/hooks/use-file-content', () => ({
  fileContentKeys: { all: ['file-content'], file: (serverUrl: string, path: string) => ['file-content', serverUrl, path] },
  useFileContent: (path: string | null) => {
    if (!path) return { data: undefined, isLoading: false, error: null, refetch: async () => undefined };
    activeTextReads.push(path);
    return { data: { type: 'text', content: 'name\nparent' }, isLoading: false, error: null, refetch: async () => undefined };
  },
  useInvalidateFileContent: () => () => undefined,
}));

import { ShowContentRenderer, type ShowContentProps } from './show-content-renderer';

// The embedded child's computer, as the backend serves it: its session row
// names its proxy, and its files hold the child's bytes.
const childReads: string[] = [];
const previousConfig = platformConfig();
beforeAll(() => configureKortix({ backendUrl: 'https://api.example.test/v1', getToken: async () => 'synthetic', fetch: async (input) => {
  const url = String(input);
  childReads.push(url);
  // Neither session keeps /workspace on a Workspace Volume here: both read their computer, as before.
  if (url.endsWith('/workspace-volume')) return Response.json({ error: 'no volume', code: 'no_workspace_volume' }, { status: 404 });
  if (url.includes('/sessions/ses_child')) return Response.json({ session_id: 'ses_child', sandbox_url: 'https://api.example.test/v1/p/child-box/8000' });
  if (url.includes('/p/child-box/8000/file/raw')) return new Response('CHILD BYTES', { headers: { 'content-type': 'application/octet-stream' } });
  if (url.includes('/p/child-box/8000/file/content')) return Response.json({ type: 'text', content: 'name\nchild' });
  throw new Error(`Unexpected request: ${url}`);
} }));
afterAll(() => configureKortix(previousConfig));

beforeEach(() => {
  activeBlobReads.length = 0;
  activeTextReads.length = 0;
  childReads.length = 0;
  invalidated.length = 0;
});

/** Every query key the page invalidated (the card's Refresh). */
const invalidated: unknown[] = [];

/** Mounts `node` in a transcript while the parent computer is active or still attaching. */
async function mount(sessionId: string, node: ReactNode, run: (container: HTMLElement) => Promise<void>, embedded = false) {
  const win = new Window();
  const globals: Record<string, unknown> = {
    window: win, document: win.document, navigator: win.navigator, HTMLElement: win.HTMLElement,
    Element: win.Element, Node: win.Node, MutationObserver: win.MutationObserver,
    getComputedStyle: win.getComputedStyle.bind(win), IS_REACT_ACT_ENVIRONMENT: true,
  };
  const saved = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  const previous = useKortixComputerStore.getState();
  useKortixComputerStore.setState({ _activeProjectSessionId: embedded ? null : 'ses_parent' });
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const client = new QueryClient();
  const invalidate = client.invalidateQueries.bind(client);
  client.invalidateQueries = (filters) => {
    invalidated.push(filters?.queryKey);
    return invalidate(filters);
  };
  try {
    await act(async () => root.render(
      <IntlTestProvider locale="en" onError={() => {}}>
        <QueryClientProvider client={client}>
          <TooltipProvider>
            <SessionIdsProvider projectId="proj_synthetic" sessionId={sessionId} embedded={embedded}>
              {node}
            </SessionIdsProvider>
          </TooltipProvider>
        </QueryClientProvider>
      </IntlTestProvider>,
    ));
    await run(container);
  } finally {
    await act(async () => root.unmount());
    await win.happyDOM.abort();
    useKortixComputerStore.setState(previous);
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
}

/** Mounts a `show` card in a transcript of `sessionId`. */
const inDom = (sessionId: string, props: ShowContentProps, run: (container: HTMLElement) => Promise<void>) =>
  mount(sessionId, <ShowContentRenderer {...props} />, run);

/** Waits until `done` holds, at most 5 s: the card's reads are async, and the file viewer is a lazy import that a busy machine loads slowly. */
async function until(done: () => boolean): Promise<void> {
  for (const deadline = Date.now() + 5_000; !done() && Date.now() < deadline;) {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
  }
}

/** The first `selector` match's `src`, once the card's (async) read is in. */
async function drawnSrc(container: HTMLElement, selector: string): Promise<string> {
  const src = () => container.querySelector(selector)?.getAttribute('src');
  await until(() => !!src());
  const drawn = src();
  if (!drawn) throw new Error(`${selector} never drew.`);
  return drawn;
}

const bytesAt = async (src: string) => (await fetch(src)).text();
const childRawReads = () => childReads.filter((url) => url.includes('/p/child-box/8000/file/'));

describe('ShowContentRenderer — an embedded child card reads its own session', () => {
  test('an image draws the child bytes, never the active runtime file at the same path', async () => {
    await inDom('ses_child', { type: 'image', path: '/workspace/output/chart.png' }, async (container) => {
      expect(await bytesAt(await drawnSrc(container, 'img'))).toBe('CHILD BYTES');
    });
    expect(activeBlobReads).toEqual([]);
    expect(childRawReads()).toHaveLength(1);
  });

  test('a video plays the child bytes, never the active runtime file at the same path', async () => {
    await inDom('ses_child', { type: 'video', path: '/workspace/output/clip.mp4' }, async (container) => {
      expect(await bytesAt(await drawnSrc(container, 'video'))).toBe('CHILD BYTES');
    });
    expect(activeBlobReads).toEqual([]);
    expect(childRawReads()).toHaveLength(1);
  });

  // The CSV grid is virtualized (no cells without layout), so the read is the assertion.
  test('a CSV reads the child text, never the active runtime file at the same path', async () => {
    await inDom('ses_child', { type: 'csv', path: '/workspace/output/table.csv' }, async () => {
      await until(() => childRawReads().length > 0);
    });
    expect(activeTextReads).toEqual([]);
    expect(childRawReads()).toEqual(['https://api.example.test/v1/p/child-box/8000/file/content?path=output%2Ftable.csv']);
  });

  test('a generic file shows the child text through the file viewer, never the active runtime file', async () => {
    await inDom('ses_child', { type: 'file', path: '/workspace/output/notes.txt' }, async (container) => {
      await until(() => !!container.textContent?.includes('child'));
      expect(container.textContent).toContain('child');
      expect(container.textContent).not.toContain('parent');
    });
    expect(activeTextReads).toEqual([]);
    expect(activeBlobReads).toEqual([]);
  });

  test('an inline report loads from the embedded child before the main runtime attaches', async () => {
    await mount('ses_child', <ShowContentRenderer type="markdown" path="/workspace/output/report.md" />, async (container) => {
      await until(() => !!container.textContent?.includes('child'));
      expect(container.textContent).toContain('child');
      expect(container.textContent).not.toContain('parent');
    }, true);
    expect(activeTextReads).toEqual([]);
    expect(childRawReads().some((url) => url.endsWith('output%2Freport.md'))).toBe(true);
  });

  test('a stored attachment copy keeps its platform read', async () => {
    const attachment = 'kortix-attachment://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222/33333333-3333-4333-8333-333333333333';
    await inDom('ses_child', { type: 'video', path: '/workspace/output/clip.mp4', attachment }, async (container) => {
      await drawnSrc(container, 'video');
    });
    expect(activeBlobReads).toEqual([attachment]);
    expect(childRawReads()).toEqual([]);
  });
});

describe('ShowContentRenderer — a main-session card keeps the active runtime read', () => {
  test('an image reads the active runtime at its path and no session source', async () => {
    await inDom('ses_parent', { type: 'image', path: '/workspace/output/chart.png' }, async (container) => {
      expect(await bytesAt(await drawnSrc(container, 'img'))).toBe('PARENT BYTES');
    });
    expect(new Set(activeBlobReads)).toEqual(new Set(['/workspace/output/chart.png']));
    // The Workspace Volume state check is not a file read.
    expect(childReads.filter((url) => !url.endsWith('/workspace-volume'))).toEqual([]);
  });

  test('a video and a CSV read the active runtime and no session source', async () => {
    await inDom('ses_parent', { type: 'video', path: '/workspace/output/clip.mp4' }, async (container) => {
      expect(await bytesAt(await drawnSrc(container, 'video'))).toBe('PARENT BYTES');
    });
    await inDom('ses_parent', { type: 'csv', path: '/workspace/output/table.csv' }, async () => {});
    expect(new Set(activeBlobReads)).toEqual(new Set(['/workspace/output/clip.mp4']));
    expect(new Set(activeTextReads)).toEqual(new Set(['/workspace/output/table.csv']));
    // The Workspace Volume state check is not a file read.
    expect(childReads.filter((url) => !url.endsWith('/workspace-volume'))).toEqual([]);
  });
});

describe('ShowFileActions — Refresh', () => {
  const refresh = async (sessionId: string) => {
    await mount(sessionId, <ShowFileActions path="/workspace/output/clip.mp4" />, async (container) => {
      const button = container.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]');
      if (!button) throw new Error('Refresh missing.');
      await act(async () => button.click());
    });
    return invalidated;
  };

  test('an embedded child card refetches its own session files, never the active runtime caches', async () => {
    expect(await refresh('ses_child')).toEqual([['session-file', 'proj_synthetic', 'ses_child']]);
  });

  test('a main-session card refetches the active runtime text and byte caches, and where the file is in Drive', async () => {
    expect(await refresh('ses_parent')).toEqual([['file-content'], ['binary-blob'], ['drive-file-link']]);
  });
});
