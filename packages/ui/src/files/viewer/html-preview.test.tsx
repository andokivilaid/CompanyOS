import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { configureKortix, platformConfig } from '@kortix/sdk';
import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { HTML_PREVIEW_IFRAME_CLASS, HtmlPreview } from './html-preview';

// An HTML preview appears on three surfaces — the session panel, the files
// viewer, and a public share link. They must agree about what framing an HTML
// file looks like, and the one that is easiest to get wrong is the background.

describe('HTML_PREVIEW_IFRAME_CLASS', () => {
  test('paints white behind the document, like every other HTML frame', () => {
    // An iframe whose document sets no background is transparent, so the app's
    // surface shows through. In dark mode that renders an agent's black body
    // text on a near-black sheet — a page that looks blank. `bg-background`
    // is the exact mistake `SHARE_FILE_IFRAME_CLASS` documents guarding against.
    expect(HTML_PREVIEW_IFRAME_CLASS).toContain('bg-white');
    expect(HTML_PREVIEW_IFRAME_CLASS).not.toContain('bg-background');
  });

  test('fills its region edge to edge, with no frame border', () => {
    expect(HTML_PREVIEW_IFRAME_CLASS).toContain('h-full');
    expect(HTML_PREVIEW_IFRAME_CLASS).toContain('w-full');
    expect(HTML_PREVIEW_IFRAME_CLASS).toContain('border-0');
  });
});

// ── The files viewer's chrome, unchanged ───────────────────────────────────
// This component was extracted FROM the files viewer so the session panel
// could share it. An extraction that alters what the original surface looks
// like is not an extraction, it is a redesign nobody asked for. These pin the
// waiting state to the exact markup `file-content-renderer` shipped before it.

describe('HtmlPreview — waiting state', () => {
  // A static render never runs effects, so what it produces IS the pre-sandbox
  // waiting state — the one branch of this component a harness with no DOM can
  // reach, and the one both surfaces show first.
  const pending = renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}><HtmlPreview path="/workspace/index.html" fileName="index.html" /></QueryClientProvider>,
  );

  test('the spinner keeps its original size and dimming', () => {
    // `h-5 w-5 opacity-40`: a preview that has not started is a quiet wait, and
    // a full-strength spinner reads as an alert. (`size-4` also appears — it is
    // `Loading`'s own base class and is on every spinner in the app, so it says
    // nothing about this call site.)
    expect(pending).toContain('h-5 w-5 opacity-40');
  });

  test('the label keeps its original dimming, and the column its gap', () => {
    expect(pending).toContain('text-xs opacity-50');
    expect(pending).toContain('gap-3');
    expect(pending).not.toContain('gap-2');
  });

  test('it says what it is waiting for', () => {
    expect(pending).toContain('Starting preview server…');
  });
});

// ── A host's resolvePreviewUrl ─────────────────────────────────────────────
// A host whose origin is not the Kortix backend resolves preview URLs on its
// server. The HTML viewer must ask it for port 3211 and frame its answer, and
// must not probe /health with the SDK token.
describe('HtmlPreview — host resolvePreviewUrl', () => {
  test('frames the URL the host resolves for /open?path=… on port 3211', async () => {
    const { act, create } = await import('react-test-renderer');
    const { UiProvider } = await import('../../providers/ui-provider');
    const { SessionIdsProvider } = await import('../../providers/session-ids');
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const asked: unknown[] = [];
    const fetched: string[] = [];
    const realFetch = globalThis.fetch;
    const previous = platformConfig();
    const responder = async (input: RequestInfo | URL) => {
      fetched.push(String(input));
      return Response.json({ error: 'no volume', code: 'no_workspace_volume' }, { status: 404 });
    };
    configureKortix({ backendUrl: 'https://api.example.test/v1', getToken: async () => 'synthetic', fetch: responder });
    globalThis.fetch = Object.assign(responder, { preconnect: realFetch.preconnect });
    const client = new QueryClient();
    let root!: ReturnType<typeof create>;
    try {
      await act(async () => {
        root = create(
          <UiProvider
            resolvePreviewUrl={async (request) => {
              asked.push(request);
              return 'https://host.example/frame?scoped=1';
            }}
          >
            <QueryClientProvider client={client}>
              <SessionIdsProvider projectId="p1" sessionId="s1">
                <HtmlPreview path="/workspace/site/page one.html" fileName="page one.html" />
              </SessionIdsProvider>
            </QueryClientProvider>
          </UiProvider>,
        );
      });
      for (let i = 0; i < 10 && !root.root.findAllByType('iframe').length; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
      expect(asked).toEqual([
        {
          projectId: 'p1',
          sessionId: 's1',
          port: 3211,
          path: '/open?path=/workspace/site/page%20one.html',
          url: 'http://localhost:3211/open?path=/workspace/site/page%20one.html',
        },
      ]);
      expect(root.root.findByType('iframe').props.src).toBe('https://host.example/frame?scoped=1');
      expect(fetched.some((url) => url.endsWith('/workspace-volume'))).toBe(true);
      expect(fetched.every((url) => url.endsWith('/workspace-volume') || url.endsWith('/p/config'))).toBe(true);
    } finally {
      await act(async () => root?.unmount());
      configureKortix(previous);
      globalThis.fetch = realFetch;
    }
  });
});

// ── A Workspace Volume page with relative assets ───────────────────────────
// The page, stylesheet and script must share a volume regardless of compute state.
describe('HtmlPreview — a Workspace Volume page with relative assets', () => {
  const PAGE = '<!DOCTYPE html><html><head><link rel="stylesheet" href="./style.css"></head><body><h1>Report</h1><p>Loading asset</p><script src="app.js"></script></body></html>';
  const ASSETS: Record<string, string> = {
    '/workspace/site/index.html': PAGE,
    '/workspace/site/style.css': 'h1 { color: green; }',
    '/workspace/site/app.js': 'document.querySelector("p").textContent = "Asset loaded";',
  };

  async function open(box: 'stopped' | 'running' | 'none') {
    const { act, create } = await import('react-test-renderer');
    const { Window } = await import('happy-dom');
    const { UiProvider } = await import('../../providers/ui-provider');
    const { SessionIdsProvider } = await import('../../providers/session-ids');
    const { setSessionDriveFilesScope } = await import('../../internal/files/session-drive-files');
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const win = new Window();
    const savedParser = Object.getOwnPropertyDescriptor(globalThis, 'DOMParser');
    Object.defineProperty(globalThis, 'DOMParser', { value: win.DOMParser, configurable: true, writable: true });
    const asked: unknown[] = [];
    const fetched: string[] = [];
    const realFetch = globalThis.fetch;
    const previous = platformConfig();
    const responder = async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('blob:')) return realFetch(url);
      fetched.push(url);
      if (url.endsWith('/workspace-volume')) return Response.json({ name: 'kws-s1', region: null, mount: '/workspace', box, writable: box !== 'running' });
      const file = ASSETS[new URL(url).searchParams.get('path') ?? ''];
      // As the API's content route answers every file: application/octet-stream.
      if (url.includes('/workspace-volume/files/content') && file) return new Response(file, { headers: { 'content-type': 'application/octet-stream', etag: '"v1"' } });
      return new Response(null, { status: 404 });
    };
    configureKortix({ backendUrl: 'https://api.example.test/v1', getToken: async () => 'synthetic', fetch: responder });
    globalThis.fetch = Object.assign(responder, { preconnect: realFetch.preconnect });
    const client = new QueryClient();
    const undoScope = setSessionDriveFilesScope({ projectId: 'p1', sessionId: 's1', queryClient: client });
    let root!: ReturnType<typeof create>;
    try {
      await act(async () => {
        root = create(
          <UiProvider
            resolvePreviewUrl={async (request) => {
              asked.push(request);
              return 'https://host.example/frame?scoped=1';
            }}
          >
            <QueryClientProvider client={client}>
              <SessionIdsProvider projectId="p1" sessionId="s1">
                <HtmlPreview path="/workspace/site/index.html" fileName="index.html" />
              </SessionIdsProvider>
            </QueryClientProvider>
          </UiProvider>,
        );
      });
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline && !root.root.findAllByType('iframe').length) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
      const frame = root.root.findByType('iframe').props as { src: string; sandbox: string };
      const framed = frame.src.startsWith('blob:') ? new win.DOMParser().parseFromString(await (await realFetch(frame.src)).text(), 'text/html') : null;
      return { frame, framed, asked, fetched };
    } finally {
      await act(async () => root?.unmount());
      undoScope();
      configureKortix(previous);
      globalThis.fetch = realFetch;
      if (savedParser) Object.defineProperty(globalThis, 'DOMParser', savedParser);
      else Reflect.deleteProperty(globalThis, 'DOMParser');
      await win.happyDOM.abort();
    }
  }
  // A stylesheet applies only as text/css and a script runs as JavaScript, whatever type the volume answered.
  const decoded = (url: string | null | undefined) => {
    const match = url?.match(/^data:([^;,]*)[^,]*;base64,(.*)$/);
    return match ? `${match[1]} ${Buffer.from(match[2], 'base64').toString()}` : null;
  };

  test.each(['stopped', 'running', 'none'] as const)('box=%s: page and assets use the volume and an opaque-origin frame', async (box) => {
    const { frame, framed, asked, fetched } = await open(box);
    expect(frame.sandbox).not.toContain('allow-same-origin');
    expect(decoded(framed?.querySelector('link[rel=stylesheet]')?.getAttribute('href'))).toBe('text/css h1 { color: green; }');
    expect(decoded(framed?.querySelector('script')?.getAttribute('src'))).toBe(`text/javascript ${ASSETS['/workspace/site/app.js']}`);
    expect(asked).toEqual([]);
    const reads = fetched.filter((url) => url.includes('/files/content')).map((url) => new URL(url).searchParams.get('path')).sort();
    expect(reads).toEqual(['/workspace/site/app.js', '/workspace/site/index.html', '/workspace/site/style.css']);
    expect(fetched.every((url) => url.includes('/workspaces/p1/sessions/s1/workspace-volume'))).toBe(true);
  });

});
