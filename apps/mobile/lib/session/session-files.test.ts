import { describe, expect, test } from 'bun:test';

import {
  appendFileMention,
  deriveSessionFiles,
  deriveShownPages,
  filterSessionFiles,
  isSupportingFile,
  previewsInline,
  sessionFileKindLabel,
  sessionFileMentionLabel,
} from './session-files';
import { threadOf } from '@/lib/testing/session-log';

let seq = 0;
function tool(name: string, input: Record<string, unknown>, state: Record<string, unknown> = {}) {
  seq += 1;
  return {
    type: 'tool',
    id: `p${seq}`,
    callID: `c${seq}`,
    tool: name,
    state: { status: 'completed', input, ...state },
  };
}
/** A v1 row as the session-log message the files list reads (the `fromV1` view). */
function msg(role: 'user' | 'assistant', parts: unknown[]) {
  return threadOf([{ info: { id: `m${(seq += 1)}`, role, sessionID: 'ses_files', time: { created: seq } }, parts }]).messages[0]!;
}

describe('deriveSessionFiles', () => {
  test('is empty without messages', () => {
    expect(deriveSessionFiles(undefined)).toEqual([]);
    expect(deriveSessionFiles([])).toEqual([]);
  });

  test('lists a written file with its name and path', () => {
    const files = deriveSessionFiles([
      msg('assistant', [tool('write', { filePath: '/workspace/out/report.pdf', content: 'x' })]),
    ]);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({
      name: 'report.pdf',
      path: '/workspace/out/report.pdf',
      kind: 'file',
    });
  });

  test('skips calls that failed or still run', () => {
    const files = deriveSessionFiles([
      msg('assistant', [
        tool('write', { filePath: '/workspace/a.md' }, { status: 'error' }),
        tool('write', { filePath: '/workspace/b.md' }, { status: 'running' }),
        tool('write', { filePath: '/workspace/c.md' }, { status: 'pending' }),
      ]),
    ]);
    expect(files).toEqual([]);
  });

  test('skips files the agent only read', () => {
    const files = deriveSessionFiles([
      msg('assistant', [tool('read', { filePath: '/workspace/a.md' })]),
    ]);
    expect(files).toEqual([]);
  });

  test('reads every file of one show call, items as an array or a JSON string', () => {
    const items = [
      { path: '/workspace/data.csv', title: 'Data' },
      { path: '/workspace/deck.pptx' },
    ];
    for (const raw of [items, JSON.stringify(items)]) {
      const files = deriveSessionFiles([msg('assistant', [tool('show', { items: raw })])]);
      expect(files.map((f) => f.name)).toEqual(['data.csv', 'deck.pptx']);
      expect(files[0]).toMatchObject({ title: 'Data', shown: true, kind: 'file' });
      expect(files[1].kind).toBe('presentation');
    }
  });

  test('leaves out a shown URL and a show without a path', () => {
    const files = deriveSessionFiles([
      msg('assistant', [
        tool('show', { url: 'https://example.com', title: 'Site' }),
        tool('show', { content: 'hello' }),
      ]),
    ]);
    expect(files).toEqual([]);
  });

  test('lists each file of an apply_patch, without deletions', () => {
    const files = deriveSessionFiles([
      msg('assistant', [
        tool(
          'apply_patch',
          { patchText: '…' },
          {
            metadata: {
              files: [
                { type: 'add', filePath: '/workspace/src/a.ts', relativePath: 'src/a.ts' },
                { type: 'delete', filePath: '/workspace/src/b.ts', relativePath: 'src/b.ts' },
              ],
            },
          }
        ),
      ]),
    ]);
    expect(files.map((f) => f.path)).toEqual(['/workspace/src/a.ts']);
  });

  test('lists a generated image by its output path', () => {
    const files = deriveSessionFiles([
      msg('assistant', [
        tool(
          'image_gen',
          { prompt: 'a cat' },
          { output: JSON.stringify({ path: '/workspace/images/cat.png' }) }
        ),
      ]),
    ]);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({
      name: 'cat.png',
      path: '/workspace/images/cat.png',
      kind: 'image',
    });
  });

  test('lists every image of a batch image_gen call, and none for a failed prompt', () => {
    const output = JSON.stringify({
      action: 'generate',
      images: [
        { path: '/workspace/output/images/fox.png', size: '1024x1024', prompt: 'a fox' },
        { path: '/workspace/output/images/hare.jpg', size: '1024x1024', prompt: 'a hare' },
      ],
      failed: [{ prompt: 'an owl', error: 'Image generation failed (500): Upstream error.' }],
    });
    const files = deriveSessionFiles([
      msg('assistant', [tool('image_gen', { action: 'generate', prompts: ['a fox', 'an owl', 'a hare'] }, { output })]),
    ]);
    expect(files.map((f) => [f.name, f.kind])).toEqual([
      ['fox.png', 'image'],
      ['hare.jpg', 'image'],
    ]);
  });

  test('one row per file: an absolute write and a relative patch of it merge, the later one wins', () => {
    const files = deriveSessionFiles([
      msg('assistant', [
        tool('write', { filePath: '/workspace/notes.md' }),
        tool('show', { path: 'notes.md', title: 'Notes' }),
      ]),
    ]);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ title: 'Notes', shown: true });
  });

  test('orders the latest run first, then what the user came for before source files', () => {
    const files = deriveSessionFiles([
      msg('user', []),
      msg('assistant', [
        tool('write', { filePath: '/workspace/old.ts' }),
        tool('write', { filePath: '/workspace/old.pdf' }),
      ]),
      msg('user', []),
      msg('assistant', [
        tool('write', { filePath: '/workspace/new.ts' }),
        tool('write', { filePath: '/workspace/new.xlsx' }),
      ]),
    ]);
    expect(files.map((f) => f.name)).toEqual(['new.xlsx', 'new.ts', 'old.pdf', 'old.ts']);
    expect(files.map((f) => f.fresh)).toEqual(['new', 'new', undefined, undefined]);
  });

  test('marks a file rewritten in the latest run as updated', () => {
    const files = deriveSessionFiles([
      msg('user', []),
      msg('assistant', [tool('write', { filePath: '/workspace/a.md' })]),
      msg('user', []),
      msg('assistant', [tool('edit', { filePath: '/workspace/a.md' })]),
    ]);
    expect(files).toHaveLength(1);
    expect(files[0].fresh).toBe('updated');
  });
});

describe('sessionFileKindLabel', () => {
  test('names the kind a person recognizes', () => {
    const label = (name: string, kind: 'file' | 'image' | 'video' | 'presentation' = 'file') =>
      sessionFileKindLabel({ name, kind });
    expect(label('a.pdf')).toBe('PDF');
    expect(label('a.csv')).toBe('Spreadsheet');
    expect(label('a.docx')).toBe('Document');
    expect(label('a.html')).toBe('Web page');
    expect(label('a.JPG')).toBe('Image');
    expect(label('deck', 'presentation')).toBe('Slides');
    expect(label('clip', 'video')).toBe('Video');
    expect(label('main.ts')).toBe('File');
  });
});

describe('isSupportingFile', () => {
  test('is true for source files and false for deliverables and shown files', () => {
    expect(isSupportingFile({ name: 'main.ts', kind: 'file', shown: false })).toBe(true);
    expect(isSupportingFile({ name: 'main.ts', kind: 'file', shown: true })).toBe(false);
    expect(isSupportingFile({ name: 'a.pdf', kind: 'file', shown: false })).toBe(false);
    expect(isSupportingFile({ name: 'a.png', kind: 'image', shown: false })).toBe(false);
  });
});

describe('filterSessionFiles', () => {
  const files = deriveSessionFiles([
    msg('assistant', [
      tool('write', { filePath: '/workspace/reports/q3.pdf' }),
      tool('show', { path: '/workspace/data.csv', title: 'Revenue table' }),
    ]),
  ]);

  test('returns every file for an empty query', () => {
    expect(filterSessionFiles(files, '  ')).toHaveLength(2);
  });

  test('matches the name, the title, the path and the kind, ignoring case', () => {
    expect(filterSessionFiles(files, 'Q3').map((f) => f.name)).toEqual(['q3.pdf']);
    expect(filterSessionFiles(files, 'revenue').map((f) => f.name)).toEqual(['data.csv']);
    expect(filterSessionFiles(files, 'reports/').map((f) => f.name)).toEqual(['q3.pdf']);
    expect(filterSessionFiles(files, 'spreadsheet').map((f) => f.name)).toEqual(['data.csv']);
    expect(filterSessionFiles(files, 'zzz')).toEqual([]);
  });
});

describe('sessionFileMentionLabel', () => {
  test('is the workspace-relative path', () => {
    expect(sessionFileMentionLabel('/workspace/out/report.pdf')).toBe('out/report.pdf');
    expect(sessionFileMentionLabel('out/report.pdf')).toBe('out/report.pdf');
  });
});

describe('appendFileMention', () => {
  test('adds the mention at the end of the draft, followed by a space', () => {
    expect(appendFileMention('', 'out/a.pdf')).toBe('@out/a.pdf ');
    expect(appendFileMention('Summarize', 'out/a.pdf')).toBe('Summarize @out/a.pdf ');
    expect(appendFileMention('Summarize ', 'out/a.pdf')).toBe('Summarize @out/a.pdf ');
    expect(appendFileMention('Line\n', 'out/a.pdf')).toBe('Line\n@out/a.pdf ');
  });

  test('does not add a file the draft already mentions', () => {
    expect(appendFileMention('See @out/a.pdf now', 'out/a.pdf')).toBe('See @out/a.pdf now');
  });
});

describe('previewsInline', () => {
  test('text, code, pages, images, Office, zip, SQLite and media preview in the sheet: every type web renders', () => {
    for (const name of [
      'a.pdf',
      'a.PDF',
      'a.docx',
      'a.xlsx',
      'a.xls',
      'a.pptx',
      'a.ppt',
      'a.zip',
      'a.jar',
      'a.apk',
      'a.db',
      'a.sqlite',
      'a.mp4',
      'a.mov',
      'a.m4v',
      'a.mp3',
      'a.wav',
      'a.md',
      'a.html',
      'a.csv',
      'a.json',
      'main.ts',
      'notes.txt',
      'Dockerfile',
      'a.png',
      'a.JPG',
    ]) {
      expect(previewsInline(name)).toBe(true);
    }
  });

  test('legacy and non-Microsoft Office files and non-zip archives do not: nothing is fetched for them', () => {
    for (const name of ['a.doc', 'a.odt', 'a.key', 'a.odp', 'a.ods', 'a.tar', 'a.gz', 'a.tgz', 'a.rar', 'a.7z', 'a.exe']) {
      expect(previewsInline(name)).toBe(false);
    }
  });
});

describe('deriveShownPages', () => {
  test('lists shown URLs, one per URL, the newest first, with its last title', () => {
    const pages = deriveShownPages([
      msg('assistant', [
        tool('show', { url: 'http://localhost:3000', title: 'Draft' }),
        tool('show', { items: JSON.stringify([{ url: 'https://example.com/a' }, { path: '/workspace/deck.pptx' }]) }),
      ]),
      msg('user', []),
      msg('assistant', [tool('show_user', { url: 'http://localhost:3000', title: 'Landing page' })]),
    ]);
    expect(pages).toEqual([
      { url: 'http://localhost:3000', title: 'Landing page' },
      { url: 'https://example.com/a', title: '' },
    ]);
  });

  test('skips a show that failed or still runs, a URL no viewer opens, and other tools', () => {
    expect(deriveShownPages(undefined)).toEqual([]);
    expect(
      deriveShownPages([
        msg('assistant', [
          tool('show', { url: 'http://localhost:1' }, { status: 'error' }),
          tool('show', { url: 'http://localhost:2' }, { status: 'running' }),
          tool('show', { url: 'javascript:alert(1)' }),
          tool('web_fetch', { url: 'https://example.com' }),
        ]),
      ])
    ).toEqual([]);
  });

  test('a picture or a video shown by its link is a file, not a page', () => {
    const messages = [
      msg('assistant', [
        tool('show', { items: JSON.stringify([{ url: 'https://example.com/a/hero.png?v=2' }, { url: 'https://example.com/clip.mp4' }, { url: 'https://example.com/docs' }]) }),
      ]),
    ];
    expect(deriveShownPages(messages).map((page) => page.url)).toEqual(['https://example.com/docs']);
    expect(deriveSessionFiles(messages)).toMatchObject([
      { name: 'hero.png', kind: 'image', path: '', uri: 'https://example.com/a/hero.png?v=2', shown: true },
      { name: 'clip.mp4', kind: 'video', path: '', uri: 'https://example.com/clip.mp4', shown: true },
    ]);
  });
});
