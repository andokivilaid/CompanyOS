import { describe, expect, test } from 'bun:test';

import { isRich, isSvg, reportsIntrinsicSize } from './file-shape';

/**
 * Which renderer a file takes and whether its viewer reports an intrinsic size
 * are read by the session panel before anything mounts. Pin the exceptions the
 * panel's width rules depend on.
 */
describe('file shape', () => {
  test('isSvg reads only a final .svg extension, case-insensitively', () => {
    expect(isSvg('mark.svg')).toBe(true);
    expect(isSvg('MARK.SVG')).toBe(true);
    expect(isSvg('mark.svg.png')).toBe(false);
    expect(isSvg('svg')).toBe(false);
  });

  test('rich formats take their own renderer; svg stays on the text path', () => {
    for (const name of ['a.pdf', 'b.docx', 'c.pptx', 'd.xlsx', 'e.csv', 'f.sqlite', 'g.mp4', 'h.mp3', 'i.png', 'j.zip']) {
      expect(isRich(name)).toBe(true);
    }
    expect(isRich('logo.svg')).toBe(false);
    expect(isRich('index.html')).toBe(false);
    expect(isRich('main.ts')).toBe(false);
    expect(isRich('notes.txt')).toBe(false);
  });

  test('reportsIntrinsicSize matches the renderers that call usePreviewFit', () => {
    expect(reportsIntrinsicSize('a.pdf')).toBe(true);
    expect(reportsIntrinsicSize('photo.PNG')).toBe(true);
    expect(reportsIntrinsicSize('clip.mp4')).toBe(true);
    // Rich but shapeless: a transport bar or a file list reports no ratio.
    expect(reportsIntrinsicSize('song.mp3')).toBe(false);
    expect(reportsIntrinsicSize('bundle.zip')).toBe(false);
    // Categorised as an image, but routed to FileViewer, which never reports.
    expect(reportsIntrinsicSize('logo.svg')).toBe(false);
    expect(reportsIntrinsicSize('main.ts')).toBe(false);
  });
});
