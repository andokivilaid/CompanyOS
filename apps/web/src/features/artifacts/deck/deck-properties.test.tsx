import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';
import type { Root } from 'react-dom/client';

import type { DeckStore } from './deck-store';

// The panel's text fields through the real panel, store and stage sync: what Enter, Escape, blur,
// an invalid value, an outside write and a scrub do to the deck.

const CHART = { type: 'bar', labels: ['Q1', 'Q2'], series: [{ name: 'Plan', values: [12, 19] }] };
const DECK = `<!doctype html><html data-kortix-deck="1"><head><style id="deck-theme">:root{--accent:#112233;--bg:#ffffff;--ink:#000000}</style></head><body>
<section class="slide" data-slide="slide0aa" data-name="Intro">
<h1 data-el="title00" style="opacity: 0.5; filter: blur(4px); background-color: #ff0000">Title</h1>
<p data-el="body000" style="opacity: 0.8; filter: blur(8px); background-color: #00ff00">Body</p>
<svg data-el="chart00" data-kind="chart" data-chart='${JSON.stringify(CHART)}'></svg>
</section>
<section class="slide" data-slide="slide1aa" data-name="  Padded  "><h1 data-el="title01">Next</h1></section>
</body></html>`;

// React reads the DOM once, when react-dom loads: the window comes before every import that needs it.
// happy-dom's window under the DOM's own type.
const dom = (w: Window) => w as unknown as globalThis.Window & typeof globalThis;
const win = dom(new Window({ url: 'http://localhost' }));
const frames = new Map<number, FrameRequestCallback>();
let frameId = 0;
Object.assign(win, {
  requestAnimationFrame: (run: FrameRequestCallback) => (frames.set(++frameId, run), frameId),
  cancelAnimationFrame: (id: number) => frames.delete(id),
});
for (const key of ['document', 'DOMParser', 'Element', 'HTMLElement', 'HTMLInputElement', 'Node', 'ShadowRoot', 'MutationObserver', 'requestAnimationFrame', 'cancelAnimationFrame', 'sessionStorage'] as const) {
  Object.defineProperty(globalThis, key, { value: win[key], configurable: true, writable: true });
}
Object.assign(globalThis, {
  window: win,
  getComputedStyle: win.getComputedStyle.bind(win),
  IS_REACT_ACT_ENVIRONMENT: true,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
});
const { createRoot } = await import('react-dom/client');
const { createStageBridge, DeckStageContext, DeckStoreProvider } = await import('./deck-context');
const { setElementsStyle, setSlideStyle } = await import('./deck-model');
const { DeckProperties } = await import('./deck-properties');
const { stageSrcdoc, syncStage } = await import('./deck-stage-sync');
const { createDeckStore, normalizeDeck } = await import('./deck-store');

let root: Root;
let store: DeckStore;
let saved: string[];

const input = (selector: string) => {
  const el = win.document.querySelector<HTMLInputElement>(selector);
  if (!el) throw new Error(`no field ${selector}`);
  return el;
};
const field = (testId: string) => input(`[data-testid="${testId}"] input`);
const type = (el: HTMLInputElement, value: string) =>
  act(async () => {
    el.focus();
    Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'value')!.set!.call(el, value);
    el.dispatchEvent(new win.InputEvent('input', { bubbles: true }));
  });
const press = (el: HTMLInputElement, key: string, init: { shiftKey?: boolean } = {}) =>
  act(async () => {
    el.dispatchEvent(new win.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }));
  });
const blur = (el: HTMLInputElement) => act(async () => el.blur());
const select = (...ids: string[]) => act(async () => store.getState().selectElements(ids));
/** An inline style property of an element, as the deck now holds it. */
const styleOf = (id: string, prop: string) =>
  (store.getState().deck.element(id) as HTMLElement).style.getPropertyValue(prop);
const slideName = () => store.getState().slides.find((s) => s.id === store.getState().currentSlideId)!.name;
const chart = () => JSON.parse(store.getState().deck.element('chart00')!.getAttribute('data-chart')!) as typeof CHART;

beforeEach(async () => {
  frames.clear();
  win.sessionStorage.setItem('kortix.deck.props.sections', JSON.stringify({ advanced: true }));

  saved = [];
  store = createDeckStore({ html: normalizeDeck(DECK), onChange: (html) => saved.push(html) });
  // The stage: the deck in its own document, synced after every change as the editor does it.
  const stage = dom(new Window({ url: 'http://localhost' }));
  const bridge = createStageBridge();
  const { deck } = store.getState();
  stage.document.write(stageSrcdoc(deck, '', 'slide0aa'));
  const frame = win.document.createElement('iframe');
  Object.defineProperty(frame, 'contentDocument', { value: stage.document });
  bridge.setFrame(frame);
  store.subscribe((s, prev) => {
    if (s.deck === prev.deck) return;
    syncStage(stage.document, s.deck, s.slideHtml);
    bridge.changed();
  });

  const host = win.document.createElement('div');
  win.document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root.render(
      <DeckStoreProvider value={store}>
        <DeckStageContext.Provider value={bridge}>
          <DeckProperties overlay={false} />
        </DeckStageContext.Provider>
      </DeckStoreProvider>,
    ),
  );
});

afterEach(async () => {
  await act(async () => root.unmount());
  win.document.body.replaceChildren();
});

/** Each draft field: where it is, a value it takes, and how the deck then reads. */
const FIELDS = [
  { name: 'number', ids: ['title00'], get: () => field('deck-props-opacity'), shown: '50', typed: '25', after: '25', read: () => styleOf('title00', 'opacity'), was: '0.5', now: '0.25' },
  { name: 'text', ids: ['title00'], get: () => input('[data-testid="deck-props-filter"]'), shown: 'blur(4px)', typed: ' blur(6px) ', after: 'blur(6px)', read: () => styleOf('title00', 'filter'), was: 'blur(4px)', now: 'blur(6px)' },
  { name: 'color', ids: ['title00'], get: () => field('deck-props-fill'), shown: '#ff0000', typed: '0000ff', after: '#0000ff', read: () => styleOf('title00', 'background-color'), was: '#ff0000', now: '#0000ff' },
  { name: 'chart label', ids: ['chart00'], get: () => input('[data-testid="deck-props-chart-row"] input'), shown: 'Q1', typed: 'Spring', after: 'Spring', read: () => chart().labels[0], was: 'Q1', now: 'Spring' },
  { name: 'chart value', ids: ['chart00'], get: () => input('[inputmode="decimal"][aria-label^="Plan"]'), shown: '12', typed: '1,200', after: '1200', read: () => String(chart().series[0].values[0]), was: '12', now: '1200' },
  { name: 'slide name', ids: [], get: () => input('[data-testid="deck-props-slide-name"]'), shown: 'Intro', typed: ' Opening ', after: 'Opening', read: slideName, was: 'Intro', now: 'Opening' },
];

describe.each(FIELDS)('the $name field', ({ ids, get, shown, typed, after, read, was, now }) => {
  test('Enter writes the typed value once; leaving the field then writes nothing more', async () => {
    await select(...ids);
    expect(get().value).toBe(shown);
    await type(get(), typed);
    expect(get().value).toBe(typed);
    expect(read()).toBe(was);
    await press(get(), 'Enter');
    expect(read()).toBe(now);
    expect(get().value).toBe(after);
    await blur(get());
    expect(saved).toHaveLength(1);
  });

  test('leaving the field writes the typed value', async () => {
    await select(...ids);
    await type(get(), typed);
    await blur(get());
    expect(read()).toBe(now);
    expect(get().value).toBe(after);
    expect(saved).toHaveLength(1);
  });

  test('Escape puts the value back, stays in the panel, and leaving then writes nothing', async () => {
    await select(...ids);
    let escaped = 0;
    win.document.addEventListener('keydown', () => escaped++);
    await type(get(), typed);
    await press(get(), 'Escape');
    expect(get().value).toBe(shown);
    await blur(get());
    expect(read()).toBe(was);
    expect(saved).toHaveLength(0);
    expect(escaped).toBe(0);
  });

  test('Enter and blur without an edit write nothing', async () => {
    await select(...ids);
    get().focus();
    await press(get(), 'Enter');
    await blur(get());
    expect(saved).toHaveLength(0);
  });
});

describe('a refused value', () => {
  test.each([
    { name: 'number', get: () => field('deck-props-opacity'), bad: '2em', shown: '50' },
    { name: 'text', get: () => input('[data-testid="deck-props-filter"]'), bad: 'red;x:y', shown: 'blur(4px)' },
    { name: 'color', get: () => field('deck-props-fill'), bad: 'url(x)', shown: '#ff0000' },
  ])('$name: Enter keeps it and marks it, typing clears the mark, leaving puts the value back', async ({ get, bad, shown }) => {
    await select('title00');
    await type(get(), bad);
    expect(get().getAttribute('aria-invalid')).toBe('false');
    await press(get(), 'Enter');
    expect(get().value).toBe(bad);
    expect(get().getAttribute('aria-invalid')).toBe('true');
    await type(get(), `${bad}!`);
    expect(get().getAttribute('aria-invalid')).toBe('false');
    await press(get(), 'Enter');
    expect(get().getAttribute('aria-invalid')).toBe('true');
    await press(get(), 'Escape');
    expect(get().getAttribute('aria-invalid')).toBe('false');
    await type(get(), bad);
    await blur(get());
    expect(get().value).toBe(shown);
    expect(get().getAttribute('aria-invalid')).toBe('false');
    expect(saved).toHaveLength(0);
  });

  test('a chart value that is no number goes back to the old one, with no invalid mark', async () => {
    await select('chart00');
    const cell = () => input('[inputmode="decimal"][aria-label^="Plan"]');
    await type(cell(), 'twelve');
    await press(cell(), 'Enter');
    expect(cell().value).toBe('12');
    expect(cell().hasAttribute('aria-invalid')).toBe(false);
    // An emptied cell is no 0 either.
    await type(cell(), ' ');
    await blur(cell());
    expect(cell().value).toBe('12');
    expect(saved).toHaveLength(0);
  });

  test('a theme color refuses the empty value its owner refuses', async () => {
    const accent = () => field('deck-props-theme-accent');
    await type(accent(), '');
    await press(accent(), 'Enter');
    expect(accent().getAttribute('aria-invalid')).toBe('true');
    await blur(accent());
    expect(accent().value).toBe('#112233');
    expect(saved).toHaveLength(0);
  });
});

describe('the value policy of each field', () => {
  test('an empty text or color field clears the property; a chart label is cut to 80 characters', async () => {
    await select('title00');
    await type(input('[data-testid="deck-props-filter"]'), '');
    await press(input('[data-testid="deck-props-filter"]'), 'Enter');
    expect(styleOf('title00', 'filter')).toBe('');
    await type(field('deck-props-fill'), '');
    await press(field('deck-props-fill'), 'Enter');
    expect(styleOf('title00', 'background-color')).toBe('');
    await select('chart00');
    await type(input('[data-testid="deck-props-chart-row"] input'), 'x'.repeat(90));
    await blur(input('[data-testid="deck-props-chart-row"] input'));
    expect(chart().labels[0]).toBe('x'.repeat(80));
  });

  test('a slide name takes 120 characters while typing; a padded name is trimmed on leaving', async () => {
    const name = () => input('[data-testid="deck-props-slide-name"]');
    await type(name(), 'x'.repeat(130));
    expect(name().value).toBe('x'.repeat(120));
    await press(name(), 'Escape');
    await act(async () => store.getState().goTo('slide1aa'));
    expect(name().value).toBe('  Padded  ');
    name().focus();
    await blur(name());
    expect(slideName()).toBe('Padded');
  });
});

describe('a mixed selection', () => {
  test.each([
    { name: 'number', get: () => field('deck-props-opacity'), typed: '30', prop: 'opacity', now: '0.3' },
    { name: 'text', get: () => input('[data-testid="deck-props-filter"]'), typed: 'blur(1px)', prop: 'filter', now: 'blur(1px)' },
    { name: 'color', get: () => field('deck-props-fill'), typed: '#123456', prop: 'background-color', now: '#123456' },
  ])('$name: empty with "Mixed"; no edit writes nothing, a typed value goes to every element', async ({ get, typed, prop, now }) => {
    await select('title00', 'body000');
    expect(get().value).toBe('');
    expect(get().placeholder).toBe('Mixed');
    get().focus();
    await blur(get());
    expect(saved).toHaveLength(0);
    await type(get(), typed);
    await press(get(), 'Enter');
    expect([styleOf('title00', prop), styleOf('body000', prop)]).toEqual([now, now]);
    expect(get().value).toBe(prop === 'opacity' ? '30' : now);
  });
});

test('a write from outside shows at once in an idle field and does not touch a typed draft', async () => {
  await select('title00');
  const opacity = () => field('deck-props-opacity');
  const filter = () => input('[data-testid="deck-props-filter"]');
  await type(filter(), 'blur(9px)');
  await act(async () => {
    const s = store.getState();
    s.apply(setElementsStyle(s.deck, ['title00'], { opacity: '0.7', filter: 'blur(1px)' }), { select: null });
  });
  expect(opacity().value).toBe('70');
  expect(filter().value).toBe('blur(9px)');
  await press(filter(), 'Escape');
  expect(filter().value).toBe('blur(1px)');
});

test('arrow keys step a number from the deck value and drop the draft', async () => {
  await select('title00', 'body000');
  const opacity = () => field('deck-props-opacity');
  await type(opacity(), '99');
  await press(opacity(), 'ArrowDown', { shiftKey: true });
  expect([styleOf('title00', 'opacity'), styleOf('body000', 'opacity')]).toEqual(['0.4', '0.7']);
  expect(opacity().value).toBe('');
});

test('a scrub writes at most once a frame, ends on the last position and is one undo step', async () => {
  await select('title00');
  const box = win.document.querySelector('[data-testid="deck-props-opacity"]')!;
  const label = box.querySelector<HTMLElement>('[aria-hidden]')!;
  Object.assign(label, { setPointerCapture() {}, hasPointerCapture: () => false });
  const pointer = (name: string, clientX: number) =>
    act(async () => {
      label.dispatchEvent(new win.PointerEvent(name, { bubbles: true, cancelable: true, pointerId: 1, button: 0, clientX }));
    });
  frames.clear();
  await pointer('pointerdown', 100);
  await pointer('pointermove', 101);
  expect(field('deck-props-opacity').value).toBe('50');
  await pointer('pointermove', 110);
  await pointer('pointermove', 120);
  expect(field('deck-props-opacity').value).toBe('70');
  expect(styleOf('title00', 'opacity')).toBe('0.5');
  const runs = [...frames.values()];
  frames.clear();
  await act(async () => runs.forEach((run) => run(0)));
  expect(styleOf('title00', 'opacity')).toBe('0.7');
  await pointer('pointermove', 125);
  await pointer('pointerup', 125);
  expect(styleOf('title00', 'opacity')).toBe('0.75');
  expect(field('deck-props-opacity').value).toBe('75');
  await act(async () => store.getState().undo());
  expect(styleOf('title00', 'opacity')).toBe('0.5');
});

test('the color panel writes the picked color itself and leaves the field without a draft', async () => {
  await act(async () => {
    const s = store.getState();
    s.apply(setSlideStyle(s.deck, 'slide0aa', { 'background-color': '#abcdef' }), { select: null });
  });
  saved.length = 0;
  const bg = win.document.querySelector('[data-testid="deck-props-slide-bg"]')!;
  await act(async () => bg.querySelector('button')!.click());
  const hex = () => input('[data-testid="deck-text-hex"]');
  await type(hex(), '#00ff00');
  expect(field('deck-props-slide-bg').value).toBe('#abcdef');
  await act(async () => {
    hex().form!.dispatchEvent(new win.Event('submit', { bubbles: true, cancelable: true }));
  });
  expect(saved).toHaveLength(1);
  expect(field('deck-props-slide-bg').value).toBe('#00ff00');
  expect(bg.querySelector('button')!.getAttribute('aria-expanded')).toBe('false');
});
