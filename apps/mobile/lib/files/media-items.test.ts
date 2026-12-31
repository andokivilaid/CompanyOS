import { describe, expect, test } from 'bun:test';

import { mediaItem, mediaKind, uniqueMedia } from './media-items';

describe('mediaItem', () => {
  test('an image or a video by path; other files are not pages', () => {
    expect(mediaItem({ path: '/workspace/out/hoop.mp4' })).toEqual({ key: 'out/hoop.mp4', name: 'hoop.mp4', path: '/workspace/out/hoop.mp4', kind: 'video' });
    expect(mediaItem({ path: 'a.PNG' })?.kind).toBe('image');
    for (const path of ['posts.zip', 'notes.md', 'song.mp3', 'logo.svg']) expect(mediaItem({ path })).toBeNull();
  });

  test('a direct link is named by its path; an unsafe or plain one is no page', () => {
    expect(mediaItem({ url: 'https://example.com/a%20b.jpg?x=1' })).toMatchObject({ name: 'a b.jpg', path: '', uri: 'https://example.com/a%20b.jpg?x=1', kind: 'image' });
    expect(mediaItem({ url: 'https://example.com/page' })).toBeNull();
    expect(mediaItem({ url: 'https://example.com/%E0%A4%A.png' })).toBeNull();
    expect(mediaItem({ url: 'javascript:alert(1)//a.png' })).toBeNull();
    expect(mediaItem({})).toBeNull();
  });
});

test('the same file by two spellings is one page, in first order', () => {
  const items = uniqueMedia([mediaItem({ path: 'b.png' }), null, mediaItem({ path: '/workspace/a.mp4' }), mediaItem({ path: '/workspace/b.png' })]);
  expect(items.map((item) => item.name)).toEqual(['b.png', 'a.mp4']);
});

test('a video is known by its name', () => {
  expect(mediaKind('clip.mov')).toBe('video');
});
