import { expect, test } from 'bun:test';

import { absoluteFilePath, printKind, relativeFilePath, sessionFileLink } from './file-paths';

test('the full path starts at the workspace folder, however the file was named', () => {
  for (const path of ['/workspace/out/q3.pdf', 'workspace/out/q3.pdf', 'out/q3.pdf', './out/q3.pdf']) {
    expect(absoluteFilePath(path)).toBe('/workspace/out/q3.pdf');
    expect(relativeFilePath(path)).toBe('out/q3.pdf');
  }
});

test('the relative path of a Drive file starts at its drive', () => {
  expect(absoluteFilePath('drives/company/a.pdf')).toBe('/drives/company/a.pdf');
  expect(relativeFilePath('/drives/company/q3/a.pdf')).toBe('q3/a.pdf');
  expect(relativeFilePath('/drives/company')).toBeNull();
  expect(relativeFilePath('/tmp/a.pdf')).toBeNull();
});

test('a link names the session and the file', () => {
  const link = new URL(sessionFileLink({ projectId: 'p1', sessionId: 's1' }, 'out/a b.pdf'), 'https://app.test');
  expect(link.pathname).toContain('s1');
  expect(link.searchParams.get('file')).toBe('/workspace/out/a b.pdf');
});

test('only a Markdown file or a picture prints from here', () => {
  expect(['a.md', 'a.PNG', 'a.pdf', 'a.html', 'a.csv', 'a.py', 'a.xlsx'].map(printKind)).toEqual(['markdown', 'image', 'pdf', 'html', 'table', 'text', 'app']);
  expect(['a.mp4', 'a.zip', 'Makefile'].map(printKind)).toEqual([null, null, null]);
});
