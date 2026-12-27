import { afterAll, expect, mock, test } from 'bun:test';
import { configureKortix, platformConfig, type ToolCallBlock } from '@kortix/sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Window } from 'happy-dom';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { SessionDriveFilesScope } from '../../../internal/files/session-drive-files';
import { SessionIdsProvider } from '../../../providers/session-ids';
import { IntlTestProvider } from '../../../test-utils/intl';
import { TestUiHost } from '../../../test-utils/ui-host';

// Probe the bytes passed to the PDF canvas and spreadsheet grid; the two
// parent components, file sources, hooks, and SDK HTTP transport are real.
mock.module('../../../files/renderers/pdf/pdf-renderer', () => ({
  PdfRenderer: ({ fileContent }: { fileContent: string }) => <output data-pdf>{atob(fileContent)}</output>,
}));
mock.module('../../../files/renderers/xlsx/xlsx-renderer', () => ({
  XlsxRenderer: ({ blob }: { blob: Blob }) => <output data-xlsx>{blob.size}</output>,
}));
const { FilePreview } = await import('./file-preview');
const { ShowContentRenderer } = await import('../../../files/renderers/show-content-renderer');
const { ShowTool } = await import('../../tool/tools/show-tool');
const htmlCall: ToolCallBlock = {
  type: 'tool_call', id: 'show-html', call_id: 'show-html', name: 'show', kind: 'other',
  input: { type: 'file', path: '/workspace/report.html' }, status: 'complete',
  result: { content: [{ type: 'text', text: 'Shown' }], is_error: false },
};

const win = new Window({ url: 'http://localhost/' });
const globals: Record<string, unknown> = {
  window: win, document: win.document, navigator: win.navigator, HTMLElement: win.HTMLElement,
  Element: win.Element, Node: win.Node, getComputedStyle: win.getComputedStyle.bind(win),
  MutationObserver: win.MutationObserver, IS_REACT_ACT_ENVIRONMENT: true,
};
const saved = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
afterAll(async () => {
  await win.happyDOM.abort();
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

test.each(['stopped', 'none', 'running'])('inline and side-panel PDF/XLSX with box=%s read their files only through the volume; HTML frames volume bytes', async (box) => {
  const previous = platformConfig();
  const requested: string[] = [];
  const volume = '/v1/workspaces/proj_reports/sessions/ses_reports/workspace-volume';
  let revision = 1;
  configureKortix({ backendUrl: 'https://api.example.test/v1', getToken: async () => 'synthetic', fetch: async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    requested.push(`${request.method} ${url.pathname}${url.search}`);
    if (url.pathname === '/v1/p/config') return Response.json({});
    if (url.pathname === volume) return Response.json({ name: 'kws-ses_reports', region: null, mount: '/workspace', box, writable: box !== 'running' });
    if (url.pathname === `${volume}/files/content`) {
      const path = url.searchParams.get('path');
      const headers = { 'content-type': 'application/octet-stream', etag: `"v${revision}"` };
      if (path === '/workspace/report.pdf') return new Response(`%PDF-fixture-v${revision}`, { headers });
      if (path === '/workspace/report.xlsx') return new Response(new Uint8Array(20 + revision), { headers });
      if (path === '/workspace/report.html') return new Response('<h1>Volume report</h1>', { headers });
    }
    throw new Error(`Unexpected request: ${url}`);
  } });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const host = document.createElement('main');
  document.body.appendChild(host);
  const root = createRoot(host);
  const sessionId = 'ses_reports';
  const projectId = 'proj_reports';
  const content = (scope: string, type: string) => host.querySelector(`[data-surface=${scope}] [data-${type}]`)?.textContent;
  async function expectRevision(version: number) {
    const loaded = () => ['inline', 'panel'].every((scope) => content(scope, 'pdf') === `%PDF-fixture-v${version}` && content(scope, 'xlsx') === String(20 + version));
    for (const deadline = Date.now() + 4_000; !loaded() && Date.now() < deadline;) {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
    }
    for (const scope of ['inline', 'panel']) {
      expect(content(scope, 'pdf')).toBe(`%PDF-fixture-v${version}`);
      expect(content(scope, 'xlsx')).toBe(String(20 + version));
    }
  }
  try {
    await act(async () => root.render(
      <QueryClientProvider client={client}>
        <IntlTestProvider locale="en" onError={() => {}}>
          <TestUiHost params={{ id: projectId, sessionId }}>
            <SessionIdsProvider projectId={projectId} sessionId={sessionId}>
              <SessionDriveFilesScope projectId={projectId} sessionId={sessionId} />
              <div data-surface="inline">
                <ShowContentRenderer type="pdf" path="/workspace/report.pdf" />
                <ShowContentRenderer type="xlsx" path="/workspace/report.xlsx" />
                <ShowTool call={htmlCall} sessionId={sessionId} />
              </div>
              <div data-surface="panel">
                <FilePreview path="/workspace/report.pdf" name="report.pdf" onClose={() => {}} />
                <FilePreview path="/workspace/report.xlsx" name="report.xlsx" onClose={() => {}} />
              </div>
            </SessionIdsProvider>
          </TestUiHost>
        </IntlTestProvider>
      </QueryClientProvider>,
    ));
    await expectRevision(1);
    const html = host.querySelector('iframe[title="report.html"]');
    {
      const htmlUrl = html?.getAttribute('src');
      expect(htmlUrl?.startsWith('blob:')).toBe(true);
      expect(html?.getAttribute('sandbox')).not.toContain('allow-same-origin');
      if (!htmlUrl) throw new Error('The preview did not open the volume document.');
      expect(await (await fetch(htmlUrl)).text()).toBe('<h1>Volume report</h1>');
    }
    if (box === 'running') {
      revision = 2;
      await act(async () => { await client.invalidateQueries(); });
      await expectRevision(2);
    }
    expect(requested.filter((request) => request !== 'GET /v1/p/config' && !request.startsWith(`GET ${volume}`))).toEqual([]);
    const contents = requested.filter((request) => request.includes('/files/content?'));
    expect(new Set(contents.map((request) => new URL(request.slice(4), 'https://api.example.test').searchParams.get('path')))).toEqual(
      new Set(['/workspace/report.pdf', '/workspace/report.xlsx', '/workspace/report.html']),
    );
  } finally {
    await act(async () => root.unmount());
    host.remove();
    client.clear();
    configureKortix(previous);
  }
});
