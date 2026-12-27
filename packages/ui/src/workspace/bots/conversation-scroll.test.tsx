import { afterEach, beforeEach, expect, test } from 'bun:test';
import { act, createElement, useLayoutEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Window } from 'happy-dom';

const win = new Window({ url: 'http://localhost/' });
let resized: () => void = () => {};
class Observer {
  constructor(run: () => void) {
    resized = run;
  }
  observe() {}
  disconnect() {}
}
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { configurable: true, value: true });
Object.assign(globalThis, {
  window: win, document: win.document, navigator: win.navigator, HTMLElement: win.HTMLElement, Element: win.Element, Node: win.Node, localStorage: win.localStorage,
  getComputedStyle: win.getComputedStyle.bind(win), requestAnimationFrame: win.requestAnimationFrame.bind(win), cancelAnimationFrame: win.cancelAnimationFrame.bind(win),
  MutationObserver: win.MutationObserver, IntersectionObserver: win.IntersectionObserver, ResizeObserver: Observer,
});

const { useConversationScroll } = await import('./bot-conversation');

let root: Root;
/** The list: a 500px window on `height` px of messages. */
const list = { height: 1000, top: 0 };
const node = {
  get scrollHeight() { return list.height; },
  clientHeight: 500,
  get scrollTop() { return list.top; },
  scrollTo: ({ top }: { top: number }) => void (list.top = Math.min(top, list.height - 500)),
} as unknown as HTMLDivElement;

let scroll: ReturnType<typeof useConversationScroll>;
const seen = (now: typeof scroll) => void (scroll = now);
function List({ onRender }: { onRender: (now: typeof scroll) => void }) {
  const now = useConversationScroll([], false);
  useLayoutEffect(() => onRender(now));
  return createElement('div', { ref: now.contentRef });
}
const grow = (px: number) => void (list.height += px);

beforeEach(async () => {
  Object.assign(list, { height: 1000, top: 500 });
  root = createRoot(document.body.appendChild(document.createElement('div')));
  await act(async () => root.render(createElement(List, { onRender: seen })));
  scroll.scrollRef(node);
  await act(async () => scroll.onScroll());
});
afterEach(async () => act(async () => root.unmount()));

test('a table row that lands before the scroll event of the last one does not stop the list from following', async () => {
  grow(80);
  resized();
  // The browser reports that scroll a frame later: the next row is already there.
  grow(80);
  await act(async () => scroll.onScroll());
  expect(scroll.away).toBe(false);
  resized();
  expect(list.top).toBe(660);
});

test('a reader who scrolls up is left there while the reply goes on, and follows again at the end', async () => {
  list.top -= 200;
  await act(async () => scroll.onScroll());
  expect(scroll.away).toBe(true);
  grow(80);
  resized();
  expect(list.top).toBe(300);
  // Down, but not to the end yet.
  list.top = 400;
  await act(async () => scroll.onScroll());
  expect(scroll.away).toBe(true);
  list.top = 580;
  await act(async () => scroll.onScroll());
  expect(scroll.away).toBe(false);
});
