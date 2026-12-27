// KRTX-6144: `SessionChat` scrolls its thread to the newest line in a mount
// effect. A client whose elements have no `scrollTo` threw a TypeError there,
// and React replaced the whole home page with `app/[locale]/error.tsx`. The
// walkthrough's code pane makes the same call from a ResizeObserver.
//
// Harness: happy-dom globals, then the component via dynamic import, then
// createRoot under `act`, with a boundary that stands in for the error page.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });

const win = new Window({ width: 1440, height: 900 });
const globals = globalThis as Record<string, unknown>;
globals.window = win;
globals.document = win.document;
globals.navigator = win.navigator;
for (const key of Object.getOwnPropertyNames(win)) {
  if (/^[A-Z]/.test(key) && !(key in globals)) globals[key] = Reflect.get(win, key);
}

/** happy-dom has no layout, so the test delivers the first observation itself. */
let observers: Array<() => void> = [];
globals.ResizeObserver = class {
  constructor(callback: (entries: Array<{ contentRect: { width: number } }>) => void) {
    observers.push(() => callback([{ contentRect: { width: 1264 } }]));
  }
  observe() {}
  disconnect() {}
};

// happy-dom rejects a cancelled animation's `finished` promise: a noise source here.
Reflect.set(win.Element.prototype, 'animate', () => ({ pause() {}, play() {}, cancel() {} }));

const { WorkspaceFramework } = await import('./workspace-framework');

class RouteBoundary extends React.Component<{ children: React.ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? <p>error page</p> : this.props.children;
  }
}

const realScrollTo = win.Element.prototype.scrollTo;
let root: Root;
let host: HTMLElement;

beforeEach(() => {
  observers = [];
  host = document.createElement('div');
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  win.Element.prototype.scrollTo = realScrollTo;
});

async function mountHero() {
  await act(async () =>
    root.render(
      <RouteBoundary>
        <WorkspaceFramework />
      </RouteBoundary>,
    ),
  );
}

test('the home page stays up when elements have no scrollTo', async () => {
  Reflect.deleteProperty(win.Element.prototype, 'scrollTo');

  await mountHero();

  expect(host.textContent).not.toContain('error page');
  expect(host.querySelector('[aria-roledescription="walkthrough"]')).not.toBeNull();
});

test('a resize does not throw when elements have no scrollTo', async () => {
  await mountHero();
  Reflect.deleteProperty(win.Element.prototype, 'scrollTo');

  expect(observers.length).toBeGreaterThan(0);
  for (const observe of observers) await act(async () => observe());
});

test('the thread and the code pane still scroll when scrollTo exists', async () => {
  const scrolled: string[] = [];
  win.Element.prototype.scrollTo = function (this: { tagName: string }) {
    scrolled.push(this.tagName);
  };

  await mountHero();
  expect(scrolled).toEqual(['DIV']);
  for (const observe of observers) await act(async () => observe());
  expect(scrolled).toEqual(['DIV', 'OL']);
});
