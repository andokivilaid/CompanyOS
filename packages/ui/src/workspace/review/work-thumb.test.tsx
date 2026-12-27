import { expect, mock, test } from 'bun:test';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

// The real thumbnail reads the explorer source, and throws outside one: that took down
// every page that drew a repository file waiting for review.
const explorer = await import('../../files/project/explorer-source');
mock.module('../../files/project/components/file-thumbnail', () => ({
  FileThumbnail: ({ filePath }: { filePath: string }): ReactNode => {
    explorer.useFileExplorerSource();
    return <i>{filePath}</i>;
  },
}));
const { WorkThumb } = await import('./work-thumb');

test('a repository file draws outside the Files page', () => {
  const html = renderToStaticMarkup(<WorkThumb projectId="p" file={{ path: 'docs/pricing.md', ref: 'a'.repeat(40) }} />);
  expect(html).toContain('docs/pricing.md');
});
