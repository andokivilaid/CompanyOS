import { describe, expect, test } from 'bun:test';
import type { ReviewChangeDetail } from '@kortix/sdk';

import {
  changeHeadRef,
  changeOutputs,
  matchDiffFile,
  outputPreviewList,
  outputPreviewMaxBytes,
  outputViewerInput,
  outputViewerKind,
  parseCsv,
  parseOutcomeLine,
  splitOutputPath,
} from './change-outputs';

function detail(over: Partial<ReviewChangeDetail> = {}): ReviewChangeDetail {
  return {
    number: 12,
    whatChanged: [],
    impact: '',
    verification: [],
    advanced: {
      headRef: 'kortix/session-a1',
      baseRef: 'main',
      headSha: 'abc123',
      baseSha: 'def456',
      additions: 0,
      deletions: 0,
      files: [],
      mergeMode: 'merge',
    },
    ...over,
  };
}

describe('parseOutcomeLine', () => {
  test('reads path: description', () => {
    expect(parseOutcomeLine('reports/q3.pdf: The quarterly report')).toEqual({
      path: 'reports/q3.pdf',
      description: 'The quarterly report',
    });
  });

  test('reads a bare path, a backticked path and a bullet', () => {
    expect(parseOutcomeLine('index.html')).toEqual({ path: 'index.html' });
    expect(parseOutcomeLine('- `deck/pitch.pptx`: 12 slides')).toEqual({
      path: 'deck/pitch.pptx',
      description: '12 slides',
    });
  });

  test('keeps a short lead-in in the description', () => {
    expect(parseOutcomeLine('New page community/board.md: the member board')).toEqual({
      path: 'community/board.md',
      description: 'New page · the member board',
    });
    expect(parseOutcomeLine('Format script in package.json')).toEqual({
      path: 'package.json',
      description: 'Format script in package.json',
    });
  });

  test('a sentence that names no file is null', () => {
    expect(parseOutcomeLine('Note: nothing else changed')).toBeNull();
    expect(parseOutcomeLine('Updated the onboarding copy for new members.')).toBeNull();
  });
});

describe('changeOutputs', () => {
  const diff = [
    { path: 'people/plan.docx', status: 'added' },
    { path: 'data/sales.csv', status: 'modified' },
    { path: 'old/notes.md', status: 'deleted' },
  ];

  test('reported lines become rows, plain lines stay notes', () => {
    const out = changeOutputs(
      detail({ whatChanged: ['plan.docx: The onboarding plan', 'Tidied the folder layout', 'old/notes.md: removed'] }),
      diff,
    );
    expect(out.notes).toEqual(['Tidied the folder layout']);
    expect(out.rows).toEqual([
      { path: 'plan.docx', description: 'The onboarding plan', target: 'people/plan.docx', deleted: false },
      { path: 'old/notes.md', description: 'removed', target: 'old/notes.md', deleted: true },
    ]);
    expect(out.more).toBe(0);
  });

  test('with nothing reported, the files the change adds; the SDK row summary is dropped', () => {
    const out = changeOutputs(detail({ whatChanged: ['#12 · kortix/session-a1 → main'] }), diff);
    expect(out.notes).toEqual([]);
    expect(out.rows.map((row) => row.path)).toEqual(['people/plan.docx']);
  });

  test('a row whose file is not in the loaded diff does not open; before the diff loads every row may', () => {
    expect(changeOutputs(detail({ whatChanged: ['x/y.pdf: gone'] }), diff).rows[0].target).toBeNull();
    expect(changeOutputs(detail({ whatChanged: ['x/y.pdf: gone'] }), []).rows[0].target).toBe('x/y.pdf');
  });

  test('more than 8 files fold into a count', () => {
    const lines = Array.from({ length: 11 }, (_, i) => `out/file-${i}.md: page ${i}`);
    const out = changeOutputs(detail({ whatChanged: lines }), []);
    expect(out.rows).toHaveLength(8);
    expect(out.more).toBe(3);
  });
});

describe('matchDiffFile', () => {
  test('matches the same path or a tail', () => {
    const files = [{ path: 'a/b/report.pdf', status: 'added' }];
    expect(matchDiffFile('./a/b/report.pdf', files)).toBe('a/b/report.pdf');
    expect(matchDiffFile('b/report.pdf', files)).toBe('a/b/report.pdf');
    expect(matchDiffFile('other.pdf', files)).toBeNull();
  });
});

describe('outputPreviewList', () => {
  const diff = [
    { path: 'a.pdf', status: 'added' },
    { path: 'gone.md', status: 'deleted' },
    { path: 'b.png', status: 'modified' },
  ];
  test('pages through every file left at the head, starting at the tapped one', () => {
    expect(outputPreviewList(diff, 'b.png')).toEqual({ paths: ['a.pdf', 'b.png'], index: 1 });
  });
  test('a path outside the list goes first', () => {
    expect(outputPreviewList(diff, 'c.csv')).toEqual({ paths: ['c.csv', 'a.pdf', 'b.png'], index: 0 });
  });
});

describe('changeHeadRef', () => {
  test('prefers the diff head commit, then the item head commit, then the branch', () => {
    const d = detail();
    expect(changeHeadRef({ head_sha: 'fff' }, d)).toBe('fff');
    expect(changeHeadRef(undefined, d)).toBe('abc123');
    expect(changeHeadRef(undefined, detail({ advanced: { ...d.advanced, headSha: '' } }))).toBe('kortix/session-a1');
  });

  test('a held change: the files its diff shows; none before the diff names them', () => {
    const held = detail({ advanced: { ...detail().advanced, headSha: '', headRef: 'held:person' } });
    expect(changeHeadRef({ files_ref: 'held:cr-1:0a', head_sha: '' }, held)).toBe('held:cr-1:0a');
    expect(changeHeadRef({ head_sha: '' }, held)).toBe('');
    expect(changeHeadRef(undefined, held)).toBe('');
    // Merged: the version its merge saved.
    expect(changeHeadRef({ head_sha: 'vc_1' }, held)).toBe('vc_1');
  });
});

describe('splitOutputPath', () => {
  test('name and folder', () => {
    expect(splitOutputPath('people/team/plan.docx')).toEqual({ name: 'plan.docx', dir: 'people/team' });
    expect(splitOutputPath('README.md')).toEqual({ name: 'README.md', dir: '' });
  });
});

describe('outputViewerKind', () => {
  const cases: [string, string, string][] = [
    ['brief.pdf', 'ios', 'native'],
    ['brief.pdf', 'android', 'pdf'],
    ['plan.docx', 'ios', 'native'],
    ['plan.docx', 'android', 'docx'],
    ['deck.pptx', 'ios', 'native'],
    ['deck.pptx', 'android', 'none'],
    ['model.xlsx', 'ios', 'native'],
    ['model.xlsx', 'android', 'sheet'],
    ['sales.csv', 'ios', 'csv'],
    ['sales.tsv', 'android', 'csv'],
    ['site/index.html', 'ios', 'html'],
    ['README.md', 'android', 'markdown'],
    ['photo.JPG', 'ios', 'image'],
    ['shot.png', 'android', 'image'],
    ['logo.svg', 'ios', 'text'],
    ['config.json', 'android', 'text'],
    ['Dockerfile', 'ios', 'text'],
    ['archive.zip', 'ios', 'none'],
    ['clip.mp4', 'android', 'none'],
  ];
  for (const [name, os, kind] of cases) {
    test(`${name} on ${os} → ${kind}`, () => {
      expect(outputViewerKind(name, os)).toBe(kind as ReturnType<typeof outputViewerKind>);
    });
  }

  test('each viewer reads text, a data URL, or the cache file', () => {
    expect(outputViewerInput('csv')).toBe('text');
    expect(outputViewerInput('html')).toBe('text');
    expect(outputViewerInput('image')).toBe('data-url');
    expect(outputViewerInput('pdf')).toBe('data-url');
    expect(outputViewerInput('native')).toBe('file');
    expect(outputViewerInput('none')).toBe('file');
  });

  test('a file the page carries as base64 stops at 10 MB on Android, 15 MB on iOS', () => {
    expect(outputPreviewMaxBytes('data-url', 'android')).toBe(10 * 1024 * 1024);
    expect(outputPreviewMaxBytes('data-url', 'ios')).toBe(15 * 1024 * 1024);
    for (const os of ['ios', 'android']) {
      expect(outputPreviewMaxBytes('text', os)).toBe(5 * 1024 * 1024);
      expect(outputPreviewMaxBytes('file', os)).toBe(64 * 1024 * 1024);
    }
  });
});

describe('parseCsv', () => {
  test('quoted fields, doubled quotes, commas and line breaks in quotes, CRLF, BOM', () => {
    const text = '﻿name,note\r\n"Smith, J","said ""hi"""\r\n"two\nlines",x\r\n\r\n';
    expect(parseCsv(text)).toEqual({
      rows: [
        ['name', 'note'],
        ['Smith, J', 'said "hi"'],
        ['two\nlines', 'x'],
      ],
      truncated: false,
    });
  });

  test('tab delimiter and a last line without a newline', () => {
    expect(parseCsv('a\tb\n1\t2', { delimiter: '\t' }).rows).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ]);
  });

  test('cuts rows and columns and says so', () => {
    const text = Array.from({ length: 10 }, (_, i) => `${i},${i},${i}`).join('\n');
    expect(parseCsv(text, { maxRows: 3 })).toEqual({
      rows: [
        ['0', '0', '0'],
        ['1', '1', '1'],
        ['2', '2', '2'],
      ],
      truncated: true,
    });
    expect(parseCsv('a,b,c\n', { maxColumns: 2 })).toEqual({ rows: [['a', 'b']], truncated: true });
  });
});
