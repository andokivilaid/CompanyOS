import { expect, test } from 'bun:test';
import { fileKindOf, fileTitle, kindFitsType, pickEntry, resolveArtifactKind, typeOfEntry } from './formats';

test('a document file is a file artifact whose kind is its extension', () => {
  expect(['deck.pptx', 'old.PPT', 'budget.xlsx', 'b.xls', 'rows.csv', 'rows.tsv', 'report.pdf', 'memo.docx'].map(typeOfEntry)).toEqual(Array(8).fill('file'));
  expect(['deck.pptx', 'budget.xlsx', 'rows.csv', 'report.pdf', 'memo.docx'].map(fileKindOf)).toEqual(['slides', 'sheet', 'sheet', 'pdf', 'doc']);
  expect(typeOfEntry('index.md')).toBe('doc');
  expect(typeOfEntry('index.html')).toBe('html');
  expect(typeOfEntry('logo.png')).toBeNull();
  expect(typeOfEntry('pptx')).toBeNull();
});

test('a file shows as its extension\'s kind, whatever kind the row holds', () => {
  expect(resolveArtifactKind({ type: 'file', kind: null, entry: 'deck.pptx' })).toBe('slides');
  expect(resolveArtifactKind({ type: 'file', kind: 'page', entry: 'budget.xlsx' })).toBe('sheet');
  // html and doc keep their rules: the stored kind, else derived.
  expect(resolveArtifactKind({ type: 'html', kind: 'slides', entry: 'index.html' })).toBe('slides');
  expect(resolveArtifactKind({ type: 'html', kind: null, entry: 'index.html' })).toBe('page');
  expect(resolveArtifactKind({ type: 'doc', kind: null, entry: 'index.md' })).toBe('doc');
});

test('a kind fits a file only when it is the file\'s own', () => {
  expect(kindFitsType('slides', 'file', 'deck.pptx')).toBe(true);
  expect(kindFitsType('sheet', 'file', 'deck.pptx')).toBe(false);
  expect(kindFitsType('doc', 'file', 'memo.docx')).toBe(true);
  expect(kindFitsType('slides', 'html', 'index.html')).toBe(true);
  expect(kindFitsType('doc', 'html', 'index.html')).toBe(false);
  expect(kindFitsType('doc', 'doc', 'index.md')).toBe(true);
});

test('the entry: named, else an index, else the top document with the original before its PDF', () => {
  expect(pickEntry(['index.html', 'deck.pptx'])).toEqual({ entry: 'index.html' });
  expect(pickEntry(['index.md', 'index.html'])).toEqual({ entry: 'index.md' });
  expect(pickEntry(['deck.pdf', 'deck.pptx', 'source/slide_01.html'])).toEqual({ entry: 'deck.pptx' });
  expect(pickEntry(['budget.csv', 'budget.xlsx'])).toEqual({ entry: 'budget.xlsx' });
  expect(pickEntry(['report.pdf'])).toEqual({ entry: 'report.pdf' });
  expect(pickEntry(['deck.pptx', 'deck.pdf'], 'deck.pdf')).toEqual({ entry: 'deck.pdf' });
  expect(pickEntry(['a.pptx', 'b.pptx'])).toEqual({ error: 'ambiguous_entry' });
  expect(pickEntry(['logo.png', 'nested/deck.pptx'])).toEqual({ error: 'missing_entry' });
  expect(pickEntry(['deck.pptx'], 'missing.pptx')).toEqual({ error: 'not_an_entry' });
  expect(pickEntry(['logo.png'], 'logo.png')).toEqual({ error: 'not_an_entry' });
});

test('a file artifact is titled by its name without the extension', () => {
  expect(fileTitle('Q3 board deck.pptx')).toBe('Q3 board deck');
  expect(fileTitle('folder/budget.v2.xlsx')).toBe('budget.v2');
  expect(fileTitle('.pdf')).toBe('.pdf');
});
