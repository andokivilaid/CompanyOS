import { afterEach, beforeEach, expect, jest, test } from 'bun:test';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Window } from 'happy-dom';

const win = new Window({ url: 'http://localhost/' });
/** Says that the line is on the screen, or no longer is. */
let onScreen: (yes: boolean) => void = () => {};
class Observer {
  constructor(run: (entries: { isIntersecting: boolean }[]) => void) {
    onScreen = (yes) => run([{ isIntersecting: yes }]);
  }
  observe() {}
  disconnect() {}
}
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { configurable: true, value: true });
Object.assign(globalThis, {
  window: win, document: win.document, navigator: win.navigator, HTMLElement: win.HTMLElement, Element: win.Element, Node: win.Node, localStorage: win.localStorage,
  getComputedStyle: win.getComputedStyle.bind(win), requestAnimationFrame: win.requestAnimationFrame.bind(win), cancelAnimationFrame: win.cancelAnimationFrame.bind(win),
  MutationObserver: win.MutationObserver, IntersectionObserver: Observer, ResizeObserver: win.ResizeObserver,
});

const { useUnreadMarker } = await import('./bot-conversation');

const atEnd = { current: true };
const none: never[] = [];
function Chat({ since }: { since: string | null }) {
  const mark = useUnreadMarker(none, true, atEnd, since);
  return mark.key ? createElement('div', { ref: mark.lineRef, id: 'mark', 'data-leaving': mark.leaving }) : null;
}
const mark = () => document.getElementById('mark');
let root: Root;
const show = (since: string | null) => act(async () => root.render(createElement(Chat, { since })));
const pass = (ms: number) => act(async () => void jest.advanceTimersByTime(ms));

beforeEach(async () => {
  jest.useFakeTimers();
  root = createRoot(document.body.appendChild(document.createElement('div')));
  await show('a');
});
afterEach(async () => {
  await act(async () => root.unmount());
  jest.useRealTimers();
});

test('a "New" mark that folds away is gone, also when folding takes it off the screen', async () => {
  onScreen(true);
  await pass(3000);
  expect(mark()?.getAttribute('data-leaving')).toBe('true');
  // It gives its room back, so the browser reports it as no longer on the screen.
  onScreen(false);
  await pass(1000);
  expect(mark()).toBeNull();
});

test('the next mark stands again after one that left', async () => {
  onScreen(true);
  await pass(3000);
  onScreen(false);
  await pass(1000);
  await show('b');
  expect(mark()?.getAttribute('data-leaving')).toBe('false');
});

test('a mark that scrolls away before it was seen for long enough stays', async () => {
  onScreen(true);
  await pass(2000);
  onScreen(false);
  await pass(9000);
  expect(mark()?.getAttribute('data-leaving')).toBe('false');
});
