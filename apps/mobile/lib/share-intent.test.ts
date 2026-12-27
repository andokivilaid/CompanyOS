import { describe, expect, test } from 'bun:test';
import { appendSharedText, isShareExtensionUrl, sharedDraftFromIntent } from './share-intent';

describe('sharedDraftFromIntent', () => {
  test('shared text becomes the draft text', () => {
    expect(sharedDraftFromIntent({ text: '  Read this  ', webUrl: null, files: null })).toEqual({
      text: 'Read this',
      files: [],
    });
  });

  test('a shared link with no text becomes the draft text', () => {
    expect(sharedDraftFromIntent({ text: null, webUrl: 'https://example.com/a', files: null })).toEqual({
      text: 'https://example.com/a',
      files: [],
    });
  });

  test('shared files become attachments; images render as thumbnails', () => {
    const draft = sharedDraftFromIntent({
      files: [
        { path: 'file:///tmp/photo.jpg', fileName: 'photo.jpg', mimeType: 'image/jpeg', size: 2048 },
        { path: 'file:///tmp/My%20Report.pdf', fileName: null, mimeType: 'application/pdf', size: null },
        { path: 'file:///tmp/blob', fileName: '', mimeType: null },
      ],
    });
    expect(draft).toEqual({
      text: '',
      files: [
        { uri: 'file:///tmp/photo.jpg', name: 'photo.jpg', mimeType: 'image/jpeg', size: 2048, isImage: true },
        { uri: 'file:///tmp/My%20Report.pdf', name: 'My Report.pdf', mimeType: 'application/pdf', size: undefined, isImage: false },
        { uri: 'file:///tmp/blob', name: 'blob', mimeType: 'application/octet-stream', size: undefined, isImage: false },
      ],
    });
  });

  test('an Android share reads the granted content URI, not the resolved path', () => {
    const draft = sharedDraftFromIntent({
      files: [{ path: 'file:///storage/emulated/0/DCIM/a.jpg', contentUri: 'content://media/external/images/1', fileName: 'a.jpg', mimeType: 'image/jpeg' }],
    });
    expect(draft?.files[0].uri).toBe('content://media/external/images/1');
    expect(draft?.files[0].name).toBe('a.jpg');
  });

  test('a file without a path is skipped', () => {
    expect(sharedDraftFromIntent({ files: [{ path: null, fileName: 'x.png', mimeType: 'image/png' }] })).toBeNull();
  });

  test('an empty share carries nothing', () => {
    expect(sharedDraftFromIntent(null)).toBeNull();
    expect(sharedDraftFromIntent({ text: '   ', webUrl: null, files: [] })).toBeNull();
  });
});

describe('appendSharedText', () => {
  test('fills an empty draft', () => {
    expect(appendSharedText('', 'hello')).toBe('hello');
    expect(appendSharedText('  \n', 'hello')).toBe('hello');
  });

  test('adds the shared text on a new line after typed text', () => {
    expect(appendSharedText('Summarize:  ', 'https://example.com')).toBe('Summarize:\nhttps://example.com');
  });

  test('keeps the draft when nothing was shared as text', () => {
    expect(appendSharedText('typed', '')).toBe('typed');
  });
});

describe('isShareExtensionUrl', () => {
  test('matches the iOS share extension URL only', () => {
    expect(isShareExtensionUrl('kortix://dataUrl=kortixShareKey#media')).toBe(true);
    expect(isShareExtensionUrl('kortix://projects/p1')).toBe(false);
    expect(isShareExtensionUrl('https://kortix.com/share/abc')).toBe(false);
    expect(isShareExtensionUrl('/dataUrl=x')).toBe(false);
  });
});
