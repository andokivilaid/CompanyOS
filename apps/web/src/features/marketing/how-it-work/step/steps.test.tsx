import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

/*
 * The self-playing panels of the home page's "How Kortix works": each one
 * changes its content on a timer while it is on screen, and never under
 * reduced motion. The value on its way out stays in the DOM for its fade, so
 * it must be hidden from assistive technology.
 */

const win = new Window({ url: 'http://localhost/' });
Object.defineProperties(globalThis, {
  window: { value: win, configurable: true },
  document: { value: win.document, configurable: true },
  navigator: { value: win.navigator, configurable: true },
  Event: { value: win.Event, configurable: true },
  IS_REACT_ACT_ENVIRONMENT: { value: true, configurable: true },
});

type Entry = { isIntersecting: boolean; target: Element };
let observers: { report: (entries: Entry[]) => void; targets: Element[] }[] = [];
/** Scrolls the panel into view, or out of it. */
const intersect = (isIntersecting: boolean) =>
  act(() => {
    for (const { report, targets } of [...observers]) report(targets.map((target) => ({ isIntersecting, target })));
  });
Object.assign(globalThis, {
  IntersectionObserver: class {
    targets: Element[] = [];
    constructor(public report: (entries: Entry[]) => void) {
      observers.push(this);
    }
    observe(target: Element) {
      this.targets.push(target);
    }
    unobserve() {}
    disconnect() {
      this.targets = [];
    }
  },
});

const { StepSourceOfTruth } = await import('./step-source-of-truth');
const { StepConnectors } = await import('./step-connectors');
const { StepModels } = await import('./step-models');

let root: Root;
let host: HTMLElement;

beforeEach(() => {
  win.happyDOM.settings.device.prefersReducedMotion = 'no-preference';
  observers = [];
  jest.useFakeTimers();
  host = document.createElement('div');
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  jest.useRealTimers();
});

const mount = (panel: ReactElement) => act(() => root.render(panel));
const advance = (ms: number) => act(() => jest.advanceTimersByTime(ms));
/** What a screen reader gets. */
const read = () => {
  const copy = host.cloneNode(true) as HTMLElement;
  for (const hidden of copy.querySelectorAll('[aria-hidden]')) hidden.remove();
  return copy.textContent ?? '';
};

const PANELS = [
  { name: 'source of truth', panel: <StepSourceOfTruth />, everyMs: 2800, first: 'New skill: weekly report', next: 'Machine image updated' },
  { name: 'connectors', panel: <StepConnectors />, everyMs: 10_300, first: 'HubSpot', next: 'Salesforce' },
  { name: 'models', panel: <StepModels />, everyMs: 2200, first: 'Anthropic', next: 'OpenAI' },
];

describe.each(PANELS)('$name', ({ panel, everyMs, first, next }) => {
  test('moves on while it is on screen', () => {
    mount(panel);
    expect(read()).toContain(first);
    advance(everyMs);
    expect(read()).not.toContain(next); // not on screen yet
    intersect(true);
    advance(everyMs);
    expect(read()).toContain(next);
    intersect(false);
    const paused = read();
    advance(everyMs * 3);
    expect(read()).toBe(paused);
  });

  test('never moves under reduced motion', () => {
    win.happyDOM.settings.device.prefersReducedMotion = 'reduce';
    mount(panel);
    intersect(true);
    const still = read();
    expect(still).toContain(first);
    advance(everyMs * 3);
    expect(read()).toBe(still);
  });
});

test('the feed shows four changes, newest first, and hides the one that fell off', () => {
  mount(<StepSourceOfTruth />);
  intersect(true);
  const rows = () => [...host.querySelectorAll('li')];
  const before = rows().map((row) => row.textContent);
  expect(before).toHaveLength(4);

  const slid: Element[] = [];
  Reflect.set(win.Element.prototype, 'animate', function animate(this: Element) {
    slid.push(this);
  });
  advance(2800);

  const [arrived, second, , , gone] = rows();
  expect(rows()).toHaveLength(5);
  expect(arrived.textContent).toContain('Machine image updated');
  expect(second.textContent).toContain('New skill: weekly report');
  expect(gone.textContent).toBe(before[3]);
  expect(gone.getAttribute('aria-hidden')).toBe('true');
  // The three rows that kept a place slide into it; the new and the gone one fade.
  expect(slid).toEqual(rows().slice(1, 4));
});

// KRTX-4513: a patched DOM throws from `animate`, and one throw out of the
// layout effect takes the whole home page down with it.
test.each([
  ['throws', () => { throw new TypeError('Illegal invocation'); }],
  ['is missing', undefined],
])('the feed keeps moving without the slide when the animate call %s', (_, animate) => {
  const warn = spyOn(console, 'warn').mockImplementation(() => {});
  Reflect.set(win.Element.prototype, 'animate', animate);
  mount(<StepSourceOfTruth />);
  intersect(true);
  advance(2800);
  expect(read()).toContain('Machine image updated');
  advance(2800);
  expect(read()).toContain('Linear connected');
  expect(host.querySelectorAll('li')).toHaveLength(5);
  // Once, not on every arrival.
  expect(warn).toHaveBeenCalledTimes(1);
  warn.mockRestore();
});

test('tool names that were fading out are back when the panel returns to the screen', () => {
  mount(<StepConnectors />);
  intersect(true);
  const faded = () => [...host.querySelectorAll('p > span')].filter((span) => span.classList.contains('opacity-0'));
  expect(faded()).toHaveLength(0);
  advance(10_000);
  expect(faded().length).toBeGreaterThan(0);
  intersect(false); // mid-fade
  intersect(true);
  expect(faded()).toHaveLength(0);
});

test('a panel that left and came back within one observer report counts as on screen', () => {
  mount(<StepSourceOfTruth />);
  act(() => {
    for (const { report, targets } of observers)
      report(targets.flatMap((target) => [false, true].map((isIntersecting) => ({ isIntersecting, target }))));
  });
  advance(2800);
  expect(read()).toContain('Machine image updated');
});
