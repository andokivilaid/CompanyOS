import { describe, expect, test } from 'bun:test';

import {
  FilePreviewType,
  getFilePreviewType,
  isScriptedPreview,
  previewFetchKind,
  previewReadsFromFile,
} from './preview-type';

describe('previewReadsFromFile', () => {
  test('images read from a cache file on both platforms', () => {
    expect(previewReadsFromFile(FilePreviewType.IMAGE, 'ios')).toBe(true);
    expect(previewReadsFromFile(FilePreviewType.IMAGE, 'android')).toBe(true);
  });

  test('video and audio are their own types, and read from a cache file on both platforms', () => {
    for (const name of ['a.mp4', 'a.MOV', 'a.webm', 'a.m4v', 'a.mkv'])
      expect(getFilePreviewType(name)).toBe(FilePreviewType.VIDEO);
    for (const name of ['a.mp3', 'a.wav', 'a.m4a', 'a.ogg', 'a.flac'])
      expect(getFilePreviewType(name)).toBe(FilePreviewType.AUDIO);
    for (const type of [FilePreviewType.VIDEO, FilePreviewType.AUDIO]) {
      expect(previewFetchKind(type)).toBe('blob');
      expect(previewReadsFromFile(type, 'ios')).toBe(true);
      expect(previewReadsFromFile(type, 'android')).toBe(true);
    }
  });

  test('TIFF and AVIF are images, as on web', () => {
    for (const name of ['a.tif', 'a.TIFF', 'a.avif'])
      expect(getFilePreviewType(name)).toBe(FilePreviewType.IMAGE);
  });

  test('a PDF reads from a file on iOS only (Android renders through pdf.js)', () => {
    expect(previewReadsFromFile(FilePreviewType.PDF, 'ios')).toBe(true);
    expect(previewReadsFromFile(FilePreviewType.PDF, 'android')).toBe(false);
  });

  test('DOCX and every non-blob type keep their current read', () => {
    expect(previewReadsFromFile(FilePreviewType.DOCX, 'ios')).toBe(false);
    expect(previewReadsFromFile(FilePreviewType.TEXT, 'ios')).toBe(false);
    for (const type of Object.values(FilePreviewType)) {
      if (previewReadsFromFile(type, 'ios')) expect(previewFetchKind(type)).toBe('blob');
    }
  });
});

describe("spreadsheets, decks, zips and SQLite (web's getFileCategory)", () => {
  test('each gets its type and loads its bytes as a blob', () => {
    const cases: [string[], FilePreviewType][] = [
      [['a.xlsx', 'a.XLS'], FilePreviewType.XLSX],
      [['a.pptx', 'a.ppt'], FilePreviewType.PPTX],
      [
        ['a.zip', 'a.jar', 'a.war', 'a.whl', 'a.vsix', 'a.nupkg', 'a.xpi', 'a.apk'],
        FilePreviewType.ZIP,
      ],
      [['a.db', 'a.sqlite', 'a.SQLITE3', 'a.db3', 'a.sdb', 'a.s3db'], FilePreviewType.SQLITE],
    ];
    for (const [names, type] of cases) {
      for (const name of names) expect(getFilePreviewType(name)).toBe(type);
      expect(isScriptedPreview(type)).toBe(true);
      expect(previewFetchKind(type)).toBe('blob');
      expect(previewReadsFromFile(type, 'ios')).toBe(false);
    }
  });

  test('archives that are not zip stay binaries web does not open', () => {
    for (const name of ['a.tar', 'a.gz', 'a.tgz', 'a.rar', 'a.7z']) {
      expect(isScriptedPreview(getFilePreviewType(name))).toBe(false);
    }
    expect(getFilePreviewType('a.tar')).toBe(FilePreviewType.BINARY);
    expect(previewFetchKind(FilePreviewType.BINARY)).toBe('none');
    expect(isScriptedPreview(FilePreviewType.DOCX)).toBe(false);
  });
});
