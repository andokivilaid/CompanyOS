import { describe, expect, test } from 'bun:test';

import { artifactDownloads, offersZip } from './artifact-downloads';

const files = (...paths: string[]) => paths.map((path) => ({ path }));

describe('artifactDownloads', () => {
  test('a deck offers its PowerPoint first, then its PDF copy', () => {
    expect(artifactDownloads({ entry: 'Pitch.pptx', files: files('Pitch.pdf', 'Pitch.pptx') })).toEqual([
      { path: 'Pitch.pptx', format: 'pptx' },
      { path: 'Pitch.pdf', format: 'pdf' },
    ]);
  });

  test('a spreadsheet offers its workbook; a lone file artifact lists itself', () => {
    expect(artifactDownloads({ entry: 'Budget.xlsx', files: files('Budget.xlsx') })).toEqual([{ path: 'Budget.xlsx', format: 'xlsx' }]);
    expect(artifactDownloads({ entry: 'rows.csv', files: [] })).toEqual([{ path: 'rows.csv', format: 'csv' }]);
  });

  test('a doc offers its Markdown; its media stay in the zip', () => {
    expect(artifactDownloads({ entry: 'index.md', files: files('index.md', 'media/a.png') })).toEqual([{ path: 'index.md', format: 'md' }]);
  });

  test('a single HTML page offers its file; a page bundle offers no lone index.html', () => {
    expect(artifactDownloads({ entry: 'index.html', files: files('index.html') })).toEqual([{ path: 'index.html', format: 'html' }]);
    expect(artifactDownloads({ entry: 'index.html', files: files('index.html', 'app.js', 'data/rows.csv') })).toEqual([]);
    // The public meta lists a folder as `assets/`: its index.html is no lone page either.
    expect(artifactDownloads({ entry: 'index.html', files: files('index.html', 'assets/') })).toEqual([]);
  });

  test('a nested entry stays; nested companions do not', () => {
    expect(artifactDownloads({ entry: 'out/deck.pptx', files: files('out/deck.pptx', 'out/deck.pdf') })).toEqual([
      { path: 'out/deck.pptx', format: 'pptx' },
    ]);
  });

  test('an HTML deck with exported copies beside it offers them', () => {
    expect(artifactDownloads({ entry: 'index.html', files: files('index.html', 'deck.pptx', 'deck.pdf') })).toEqual([
      { path: 'deck.pptx', format: 'pptx' },
      { path: 'deck.pdf', format: 'pdf' },
    ]);
  });

  test('a zip is offered for two or more files that a tab can hold', () => {
    expect(offersZip([{ size: 10 }])).toBe(false);
    expect(offersZip([{ size: 10 }, { size: 20 }])).toBe(true);
    expect(offersZip([{ size: 150 * 1024 * 1024 }, { size: 100 * 1024 * 1024 }])).toBe(false);
  });
});
