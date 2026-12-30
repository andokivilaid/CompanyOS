import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';
import type { Root } from 'react-dom/client';

import type { DeckStore } from './deck-store';

// Present with speaker notes: the audience view and the presenter window (another browser window)
// draw their slides with the same frame.

const DECK = `<!doctype html><html data-kortix-deck="1"><head></head><body>
<section class="slide" data-slide="slide0aa"><h1 data-el="title00">One</h1><video data-el="clip000" src="https://media.test/one.mp4"></video><aside class="notes">Say hello</aside></section>
<section class="slide" data-slide="slide1aa"><h1 data-el="title01">Two</h1><video data-el="clip001" src="https://media.test/two.mp4"></video></section>
</body></html>`;

class SizeObserver {
  static made: { win: string; el: Element }[] = [];
  constructor(private run: () => void) {}
  observe(el: Element) {
    SizeObserver.made.push({ win: 'editor', el });
    this.run();
  }
  disconnect() {}
}
class PopupSizeObserver extends SizeObserver {
  override observe(el: Element) {
    SizeObserver.made.push({ win: 'popup', el });
  }
}

let reducedMotion = false;
const browserWindow = (observer: typeof SizeObserver) => {
  // happy-dom's window under the DOM's own type: the one cast of this file.
  const win = new Window({ url: 'http://localhost', settings: { disableIframePageLoading: true } }) as unknown as globalThis.Window & typeof globalThis;
  // A frame's document is what the browser builds from its `srcdoc`.
  const pages = new WeakMap<object, Window>();
  Object.defineProperty(win.HTMLIFrameElement.prototype, 'contentDocument', {
    get(this: Element) {
      let page = pages.get(this);
      if (!page) {
        page = new Window({ url: 'http://localhost' });
        page.document.write(this.getAttribute('srcdoc')!);
        pages.set(this, page);
      }
      return page.document;
    },
  });
  Object.defineProperties(win.HTMLElement.prototype, { clientWidth: { value: 960 }, clientHeight: { value: 540 } });
  return Object.assign(win, {
    ResizeObserver: observer,
    matchMedia: (query: string) => ({ matches: reducedMotion && query.includes('reduce') }),
  });
};
const win = browserWindow(SizeObserver);
for (const key of ['document', 'DOMParser', 'Element', 'HTMLElement', 'HTMLInputElement', 'Node', 'ShadowRoot', 'MutationObserver'] as const) {
  Object.defineProperty(globalThis, key, { value: win[key], configurable: true, writable: true });
}
Object.assign(globalThis, {
  window: win,
  getComputedStyle: win.getComputedStyle.bind(win),
  requestAnimationFrame: win.requestAnimationFrame.bind(win),
  cancelAnimationFrame: win.cancelAnimationFrame.bind(win),
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import('react-dom/client');
const { DeckStoreProvider } = await import('./deck-context');
const { DeckPresent, PresentFrame } = await import('./deck-present');
const { createDeckStore, normalizeDeck } = await import('./deck-store');

let root: Root;
let store: DeckStore;
let popup: ReturnType<typeof browserWindow>;
let ended: number;

/** Every slide frame of a window has loaded: their documents. */
async function loadFrames(target: typeof win): Promise<Document[]> {
  const frames = [...target.document.querySelectorAll('iframe')];
  await act(async () => frames.forEach((frame) => frame.dispatchEvent(new target.Event('load'))));
  return frames.map((frame) => frame.contentDocument!);
}
const css = (doc: Document) => doc.getElementById('kx-stage')!.textContent!;
const shows = (doc: Document, id: string) => css(doc).includes(`[data-slide="${id}"]{opacity:1!important`);
const muted = (doc: Document) => [...doc.querySelectorAll('video')].map((v) => v.muted);
const press = (key: string) =>
  act(async () => {
    win.dispatchEvent(new win.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  });

beforeEach(async () => {
  reducedMotion = false;
  ended = 0;
  SizeObserver.made = [];
  popup = browserWindow(PopupSizeObserver);
  Object.assign(win, { open: () => popup });
  store = createDeckStore({ html: normalizeDeck(DECK), onChange: () => {} });
  const host = win.document.createElement('div');
  win.document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root.render(
      <DeckStoreProvider value={store}>
        <DeckPresent artifactId="deck" title="Demo" onEnd={() => ended++} />
      </DeckStoreProvider>,
    ),
  );
  await act(async () => store.getState().requestPresent(true));
});

afterEach(async () => {
  await act(async () => root.unmount());
  win.document.body.replaceChildren();
});

test('the audience and the presenter draw the slide in the same kind of frame, sized by their own window', async () => {
  const [audience] = await loadFrames(win);
  const [current, upcoming] = await loadFrames(popup);
  expect(shows(audience, 'slide0aa')).toBe(true);
  expect(shows(current, 'slide0aa')).toBe(true);
  expect(shows(upcoming, 'slide1aa')).toBe(true);
  for (const target of [win, popup])
    for (const frame of target.document.querySelectorAll('iframe')) {
      expect(frame.getAttribute('sandbox')).toBe('allow-same-origin');
      expect(frame.getAttribute('style')).toContain('scale(0.5)');
    }
  // The presenter's frames live in the popup: the popup's own ResizeObserver watches them.
  expect(SizeObserver.made.map(({ win: name }) => name).sort()).toEqual(['editor', 'popup', 'popup']);
  for (const { win: name, el } of SizeObserver.made)
    expect(el.ownerDocument === (name === 'popup' ? popup : win).document).toBe(true);
});

test('only the audience view plays sound', async () => {
  const [audience] = await loadFrames(win);
  const [current, upcoming] = await loadFrames(popup);
  expect(muted(audience)).toEqual([false, false]);
  expect(muted(current)).toEqual([true, true]);
  expect(muted(upcoming)).toEqual([true, true]);
});

test('on the last slide the presenter blanks its next frame and keeps it mounted; B blanks the audience', async () => {
  const [audience] = await loadFrames(win);
  const presenter = await loadFrames(popup);
  await press('ArrowRight');
  expect(shows(audience, 'slide1aa')).toBe(true);
  expect(shows(presenter[0], 'slide1aa')).toBe(true);
  expect((await loadFrames(popup))[1] === presenter[1]).toBe(true);
  expect(css(presenter[1])).toContain('body>section.slide{position:absolute!important');
  expect(css(presenter[1])).not.toContain('opacity:1');
  expect(popup.document.body.textContent).toContain('End of deck');
  await press('b');
  expect(win.document.querySelectorAll('[data-testid="present-black"]').length).toBe(1);
  await press('b');
  expect(win.document.querySelectorAll('[data-testid="present-black"]').length).toBe(0);
  await press('Escape');
  expect(ended).toBe(1);
  expect(win.document.querySelectorAll('iframe').length).toBe(0);
  expect(store.getState().currentSlideId).toBe('slide1aa');
});

test('the audience view fades between slides, and does not with reduced motion', async () => {
  const [audience] = await loadFrames(win);
  const [current] = await loadFrames(popup);
  expect(css(audience)).not.toContain('transition:opacity');
  const timers: TimerHandler[] = [];
  const { setTimeout: realSetTimeout } = win;
  Object.assign(win, { setTimeout: (run: TimerHandler) => timers.push(run) });
  await press('ArrowRight');
  Object.assign(win, { setTimeout: realSetTimeout });
  expect(css(audience)).toContain('transition:opacity 200ms');
  expect(shows(audience, 'slide0aa')).toBe(true);
  // The fade is over: the slide it left is hidden.
  for (const run of timers) if (typeof run === 'function') run();
  expect(shows(audience, 'slide0aa')).toBe(false);
  expect(shows(audience, 'slide1aa')).toBe(true);
  expect(css(current)).not.toContain('transition:opacity');
  reducedMotion = true;
  await press('ArrowLeft');
  expect(css(audience)).not.toContain('transition:opacity');
  expect(shows(audience, 'slide0aa')).toBe(true);
  expect(shows(audience, 'slide1aa')).toBe(false);
});

test('PresentFrame is still exported by deck-present', () => {
  expect(PresentFrame).toBeFunction();
});
