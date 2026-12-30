import { afterAll, describe, expect, test } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Window } from 'happy-dom';
import { renderToStaticMarkup } from 'react-dom/server';
import { FilePreviewModal } from './file-preview-modal';
import type { FileSource } from './file-source';

const source: FileSource = {
  id: 'modal-characterization',
  useFileContent: () => ({
    data: { type: 'text', content: '# hello' },
    isLoading: false,
    error: null,
    refetch: async () => undefined,
  }),
  useBinaryBlob: () => ({ blobUrl: null, blob: null, isLoading: false, error: null }),
  download: async () => undefined,
  upload: async () => undefined,
};

/**
 * FilePreviewModal portals to <body> in its full-screen mode, which the server
 * renderer cannot do, so the case renders the embedded (session side panel)
 * mode: the same component, the same shared toolbar, no portal. The happy-dom
 * document satisfies the component's DOM guard. Bun shares globals across the
 * files of one run, so the previous value is restored when this file ends.
 */
const realDocument = (globalThis as { document?: unknown }).document;
(globalThis as { document?: unknown }).document = new Window().document;
afterAll(() => {
  (globalThis as { document?: unknown }).document = realDocument;
});

describe('file preview modal source toggle', () => {
  test('markdown opens previewed, and its switch stands before the name', () => {
    const html = renderToStaticMarkup(
      <FilePreviewModal
        selectedFilePath="/workspace/a.md"
        panelMode="viewer"
        filePathList={['/workspace/a.md']}
        currentFileIndex={0}
        onClose={() => {}}
        onNext={() => {}}
        onPrev={() => {}}
        source={source}
        HistoryContent={() => null}
        renderFileIcon={() => null}
        embedded
      />,
    );

    // One switch, before the file name: Preview on, Source one press away.
    expect(html).toContain('aria-checked="true" aria-label="Preview"');
    expect(html).toContain('aria-checked="false" aria-label="Source"');
    expect(html.indexOf('role="radiogroup"')).toBeLessThan(html.indexOf('>a.md<'));
  });
});

test('an HTML file has the same switch, also where it is read only', () => {
  const html = renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <FilePreviewModal
        selectedFilePath="/workspace/report.html"
        panelMode="viewer"
        filePathList={['/workspace/report.html']}
        currentFileIndex={0}
        onClose={() => {}}
        onNext={() => {}}
        onPrev={() => {}}
        source={{ ...source, bytesOnly: true }}
        renderFileIcon={() => null}
        embedded
      />
    </QueryClientProvider>,
  );
  expect(html).toContain('aria-checked="true" aria-label="Preview"');
  expect(html).toContain('aria-checked="false" aria-label="Source"');
});

describe('file preview modal header', () => {
  test('an editable file has one header: the path pill, one Download, no breadcrumb row', () => {
    const html = renderToStaticMarkup(
      <FilePreviewModal
        selectedFilePath="/workspace/skills/xlsx/scripts/run.py"
        panelMode="viewer"
        filePathList={['/workspace/skills/xlsx/scripts/run.py']}
        currentFileIndex={0}
        onClose={() => {}}
        onNext={() => {}}
        onPrev={() => {}}
        source={{
          ...source,
          editablePreview: true,
          Breadcrumbs: () => <nav data-breadcrumbs />,
        }}
        HistoryContent={() => null}
        renderFileIcon={() => null}
        embedded
      />,
    );

    expect(html).toContain('skills / xlsx / scripts /');
    expect(html).not.toContain('data-breadcrumbs');
    expect(html.match(/aria-label="Download"/g) ?? []).toHaveLength(1);
  });
});

describe('file preview modal at "Can list" (AD82)', () => {
  const render = (listed: FileSource['useListedRefusal'], path = '/Config/kortix.yaml') =>
    renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <FilePreviewModal
          selectedFilePath={path}
          panelMode="viewer"
          filePathList={[path]}
          currentFileIndex={0}
          onClose={() => {}}
          onNext={() => {}}
          onPrev={() => {}}
          source={{ ...source, ...(listed ? { useListedRefusal: listed } : {}) }}
          HistoryContent={() => null}
          historyLabel="Version history"
          renderFileIcon={() => null}
          embedded
        />
      </QueryClientProvider>,
    );

  test('a file seen by name only shows Request access in place of the file, and no Download or Version history', () => {
    const html = render(() => ({ workspaceId: 'synthetic-workspace', request: { resourceType: 'folder', resourceId: 'synthetic-drive:/Config', level: 'read' } }));
    expect(html).toContain('data-testid="listed-file"');
    expect(html).toContain('Request access to kortix.yaml');
    expect(html).toContain('data-testid="request-access"');
    expect(html).not.toContain('Failed to load file');
    expect(html).not.toContain('aria-label="Download"');
    expect(html).not.toContain('aria-label="Version history"');
  });

  test('a Markdown file seen by name only offers no source toggle: there is no content to show', () => {
    const refusal = () => ({ workspaceId: 'synthetic-workspace', request: { resourceType: 'folder' as const, resourceId: 'synthetic-drive:/Handbook/notes.md', level: 'read' as const } });
    const html = render(refusal, '/Handbook/notes.md');
    expect(html).toContain('Request access to notes.md');
    expect(html).not.toContain('aria-label="Source"');
    expect(html).not.toContain('aria-label="Preview"');
  });

  test('any other file keeps its content, Download and Version history', () => {
    const html = render(() => null);
    expect(html).not.toContain('data-testid="listed-file"');
    expect(html).toContain('aria-label="Download"');
    expect(html).toContain('aria-label="Version history"');
  });
});
