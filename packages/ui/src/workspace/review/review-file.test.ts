import { expect, test } from 'bun:test';

import { reviewFileKind } from './review-file';

test('an output is the kind the server names, whatever its entry file is called', () => {
  expect(reviewFileKind({ path: 'launch/index.html', kind: 'slides' })).toBe('slides');
  expect(reviewFileKind({ path: 'board/index.html', kind: 'canvas' })).toBe('canvas');
});

test('with no named kind, the file name says it', () => {
  const kinds = ['a/deck.pptx', 'a/costs.csv', 'a/brief.docx', 'a/index.md', 'a/report.pdf', 'a/index.html'].map((path) => reviewFileKind({ path }));
  expect(kinds).toEqual(['slides', 'sheet', 'doc', 'doc', 'pdf', 'page']);
});

test('an image or a video is no library kind: its file icon shows', () => {
  expect(reviewFileKind({ path: 'a/banner.png' })).toBeNull();
  expect(reviewFileKind({ path: 'a/demo.mp4' })).toBeNull();
});
