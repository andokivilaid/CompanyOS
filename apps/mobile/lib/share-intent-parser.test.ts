import { describe, expect, mock, test } from 'bun:test';

// The library parser's own imports, stubbed so it runs under bun.
mock.module('expo-constants', () => ({ default: { expoConfig: { scheme: 'kortix' } } }));
mock.module('expo-linking', () => ({ createURL: (path: string) => `kortix://${path}` }));
mock.module('expo-share-intent/build/useShareIntent', () => ({
  SHAREINTENT_DEFAULTVALUE: { files: null, text: null, webUrl: null, type: null, meta: {} },
}));

import { sharedDraftFromIntent } from './share-intent';

describe('expo-share-intent parser (patched)', () => {
  test('an Android share keeps the granted content URI through the library parser', async () => {
    const { parseShareIntent } = await import('expo-share-intent/build/utils');
    // The shape the Android module emits: contentUri and a resolved filePath, no path.
    const raw = {
      files: [
        {
          contentUri: 'content://media/external/images/media/1',
          filePath: '/storage/emulated/0/DCIM/a.jpg',
          fileName: 'a.jpg',
          mimeType: 'image/jpeg',
          width: null,
          height: null,
          duration: null,
        },
      ],
    };
    const parsed = parseShareIntent(raw as unknown as Parameters<typeof parseShareIntent>[0], {});
    const draft = sharedDraftFromIntent(parsed);
    expect(draft?.files[0].uri).toBe('content://media/external/images/media/1');
  });
});
