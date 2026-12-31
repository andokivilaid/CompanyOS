import { afterEach, beforeEach, expect, jest, mock, test } from 'bun:test';
import * as React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
mock.module('react-native', () => ({ Platform: { OS: 'android' } }));

const { PageBody } = await import('./page-body');
const { coverWithNextPage, nextPageFocused, nextPageShown, uncoverIfAlreadyOpen, uncoverNextPage, useNextPage } = await import('@/lib/session/next-page');

const realFrame = globalThis.requestAnimationFrame;
const realCancel = globalThis.cancelAnimationFrame;
let frames: Map<number, () => void>;
let lastId = 0;
let tree: ReactTestRenderer | null = null;

const frame = () =>
  act(() => {
    const due = [...frames.values()];
    frames.clear();
    due.forEach((run) => run());
  });
const open = () =>
  act(() => {
    tree = create(<PageBody frame="header">{() => 'body'}</PageBody>);
  });
const shown = () => tree?.toJSON() as unknown;
const cover = () => useNextPage.getState().page;

beforeEach(() => {
  jest.useFakeTimers();
  frames = new Map();
  globalThis.requestAnimationFrame = ((run: () => void) => (frames.set(++lastId, run), lastId)) as never;
  globalThis.cancelAnimationFrame = ((id: number) => frames.delete(id)) as never;
  useNextPage.setState({ page: null });
});
afterEach(() => {
  act(() => tree?.unmount());
  tree = null;
  globalThis.requestAnimationFrame = realFrame;
  globalThis.cancelAnimationFrame = realCancel;
  jest.useRealTimers();
});

test('Android draws the header first, then the page', () => {
  open();
  expect(shown()).toBe('header');
  frame();
  expect(shown()).toBe('header');
  frame();
  expect(shown()).toBe('body');
});

test('a page closed before its content mounts leaves nothing behind', () => {
  open();
  act(() => tree?.unmount());
  tree = null;
  expect(frames.size).toBe(0);
});

test('a page under its cover mounts at once, and the cover stays until it has drawn', () => {
  coverWithNextPage({ kind: 'page', title: 'Files' });
  open();
  expect(shown()).toBe('body');
  expect(cover()).not.toBeNull();
  frame();
  frame();
  expect(cover()).toBeNull();
});

test('the cover waits for a page that is slow to mount', () => {
  coverWithNextPage({ kind: 'page', title: 'Files' });
  for (let i = 0; i < 10; i += 1) frame();
  expect(cover()).not.toBeNull();
});

test('the cover comes down when the page was already open', () => {
  coverWithNextPage({ kind: 'thread', title: 'Session' });
  uncoverIfAlreadyOpen();
  act(() => {
    jest.advanceTimersByTime(300);
  });
  frame();
  frame();
  expect(cover()).toBeNull();
});

test('a second tap keeps its own cover', () => {
  coverWithNextPage({ kind: 'page', title: 'Files' });
  uncoverIfAlreadyOpen();
  coverWithNextPage({ kind: 'page', title: 'Library' });
  act(() => {
    jest.advanceTimersByTime(1000);
  });
  frame();
  frame();
  expect(cover()?.title).toBe('Library');
});

test('the Settings cover stays until its screen is up, not until it has mounted', () => {
  coverWithNextPage({ kind: 'sheet', title: 'Settings' });
  uncoverIfAlreadyOpen();
  nextPageFocused();
  uncoverNextPage();
  frame();
  frame();
  act(() => {
    jest.advanceTimersByTime(400);
  });
  expect(cover()?.title).toBe('Settings');
  nextPageShown();
  expect(cover()).toBeNull();
});

test('a screen that never reports itself does not keep its cover', () => {
  coverWithNextPage({ kind: 'sheet', title: 'Settings' });
  nextPageFocused();
  act(() => {
    jest.advanceTimersByTime(1000);
  });
  expect(cover()).toBeNull();
});
