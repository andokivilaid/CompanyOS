import { describe, expect, test } from 'bun:test';

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { findLocalPaths, isAttachablePath, mimeForPath, readLocalFile } from './local-files.ts';

const HOME = '/Users/ada';
const FILES = new Set([
  '/var/folders/4b/k9/T/TemporaryItems/NSIRD_screencaptureui_kQO4Jj/Screenshot 2026-12-07 at 20.43.37.png',
  '/Users/ada/Downloads/BS-391091-20261207-241.pdf',
  '/Users/ada/notes.md',
  '/Users/ada/My Docs/plan v2.txt',
]);
const isFile = (path: string) => FILES.has(path);
const paths = (text: string) => findLocalPaths(text, isFile, HOME).map((match) => match.path);

describe('findLocalPaths', () => {
  test('a dragged path with escaped spaces, followed by the question', () => {
    const text =
      '/var/folders/4b/k9/T/TemporaryItems/NSIRD_screencaptureui_kQO4Jj/Screenshot\\ 2026-12-07\\ at\\ 20.43.37.png yo ensure all this is in the vault?';
    const [match] = findLocalPaths(text, isFile, HOME);
    expect(match?.path).toBe([...FILES][0]!);
    expect(text.slice(match!.start, match!.end)).toBe(match!.raw);
    expect(match!.raw.endsWith('20.43.37.png')).toBe(true);
  });

  test('a plain absolute path, ~, quotes and file:// URLs', () => {
    expect(paths('/Users/ada/Downloads/BS-391091-20261207-241.pdf can u read this')).toEqual([
      '/Users/ada/Downloads/BS-391091-20261207-241.pdf',
    ]);
    expect(paths('read ~/notes.md please')).toEqual(['/Users/ada/notes.md']);
    expect(paths("open '/Users/ada/My Docs/plan v2.txt' now")).toEqual(['/Users/ada/My Docs/plan v2.txt']);
    expect(paths('"/Users/ada/notes.md"')).toEqual(['/Users/ada/notes.md']);
    expect(paths('file:///Users/ada/My%20Docs/plan%20v2.txt')).toEqual(['/Users/ada/My Docs/plan v2.txt']);
  });

  test('an unescaped path with spaces (Copy as Pathname) is found by its longest file', () => {
    expect(paths('look at /Users/ada/My Docs/plan v2.txt and tell me')).toEqual(['/Users/ada/My Docs/plan v2.txt']);
  });

  test('trailing punctuation is not part of the path', () => {
    expect(paths('see /Users/ada/notes.md, then /Users/ada/notes.md.')).toEqual([
      '/Users/ada/notes.md',
      '/Users/ada/notes.md',
    ]);
    expect(paths('(~/notes.md)')).toEqual(['/Users/ada/notes.md']);
  });

  test('paths that are not files on this computer stay text', () => {
    expect(paths('/etc/hosts is broken')).toEqual([]);
    expect(paths('the route /v1/workspaces/:id and a/relative/path.png')).toEqual([]);
    expect(paths('https://example.com/Users/ada/notes.md')).toEqual([]);
  });
});

describe('isAttachablePath', () => {
  test("the person's folders yes; system folders, keys, logins and env files no", () => {
    expect(isAttachablePath('/Users/ada/Downloads/x.pdf', HOME)).toBe(true);
    expect(isAttachablePath('/var/folders/4b/k9/T/shot.png', HOME)).toBe(true);
    expect(isAttachablePath('/Volumes/USB/clip.mov', HOME)).toBe(true);
    expect(isAttachablePath('/etc/hosts', HOME)).toBe(false);
    expect(isAttachablePath('/Users/bob/x.pdf', HOME)).toBe(false);
    expect(isAttachablePath('/Users/ada/.ssh/id_ed25519', HOME)).toBe(false);
    expect(isAttachablePath('/Users/ada/code/app/id_rsa', HOME)).toBe(false);
    expect(isAttachablePath('/Users/ada/code/app/.env.local', HOME)).toBe(false);
    expect(isAttachablePath('/Users/ada/.aws/credentials', HOME)).toBe(false);
    expect(isAttachablePath('/Users/ada/.config/gh/hosts.yml', HOME)).toBe(false);
    expect(isAttachablePath('/Users/ada/Library/Keychains/login.keychain-db', HOME)).toBe(false);
    expect(isAttachablePath('/Users/ada/certs/server.pem', HOME)).toBe(false);
    expect(isAttachablePath('/Users/ada/.envrc-notes.md', HOME)).toBe(true);
  });

  test('a named secret stays text in the prompt', () => {
    const anyFile = () => true;
    expect(findLocalPaths('why is ~/.ssh/id_rsa refused', anyFile, HOME)).toEqual([]);
    expect(findLocalPaths('/etc/hosts is broken', anyFile, HOME)).toEqual([]);
  });
});

describe('mimeForPath', () => {
  test('images, PDFs and text by extension; unknown is octet-stream', () => {
    expect(mimeForPath('/a/Screenshot.PNG')).toBe('image/png');
    expect(mimeForPath('/a/b.pdf')).toBe('application/pdf');
    expect(mimeForPath('/a/b.jpeg')).toBe('image/jpeg');
    expect(mimeForPath('/a/b.md')).toBe('text/markdown');
    expect(mimeForPath('/a/b.unknownext')).toBe('application/octet-stream');
  });
});

describe('readLocalFile', () => {
  test('reads the bytes with their name and type, and refuses an empty file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'local-files-'));
    try {
      writeFileSync(join(dir, 'notes.md'), '# hi\n');
      writeFileSync(join(dir, 'empty.txt'), '');
      const file = readLocalFile(join(dir, 'notes.md'));
      expect([file.name, file.type, await file.text()]).toEqual(['notes.md', 'text/markdown', '# hi\n']);
      expect(() => readLocalFile(join(dir, 'empty.txt'))).toThrow('empty.txt is empty');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
