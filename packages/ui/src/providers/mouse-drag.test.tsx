import { afterAll, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act, create } from 'react-test-renderer';

import { UiProvider } from './ui-provider';

// When the page carries the drag mark. The crash it prevents needs a real Chromium:
// apps/web/src/components/mouse-drag.browser.test.ts.

const originals = ['window', 'document', 'IS_REACT_ACT_ENVIRONMENT'].map((key) => ({
  key,
  descriptor: Object.getOwnPropertyDescriptor(globalThis, key),
}));
const window = new Window();
const { document } = window;
Object.defineProperty(globalThis, 'window', { value: window, configurable: true });
Object.defineProperty(globalThis, 'document', { value: document, configurable: true });
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
afterAll(() => {
  for (const { key, descriptor } of originals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
  window.happyDOM.abort();
});

const move = (buttons: number) => document.body.dispatchEvent(new window.MouseEvent('mousemove', { buttons, bubbles: true }));
const marked = () => document.documentElement.hasAttribute('data-mouse-drag');

test('the page is marked from the first move with the primary button held to the first move without it', () => {
  let host: ReturnType<typeof create> | undefined;
  act(() => {
    host = create(<UiProvider>{null}</UiProvider>);
  });
  move(0);
  expect(marked()).toBe(false);
  move(1);
  expect(marked()).toBe(true);
  move(3); // the secondary button joins
  expect(marked()).toBe(true);
  move(2); // only the secondary button: no text selection
  expect(marked()).toBe(false);

  move(1);
  act(() => host?.unmount());
  expect(marked()).toBe(false);
  move(1);
  expect(marked()).toBe(false);
});

test('a component that stops the event does not hide the drag', () => {
  let host: ReturnType<typeof create> | undefined;
  act(() => {
    host = create(<UiProvider>{null}</UiProvider>);
  });
  document.body.addEventListener('mousemove', (event) => event.stopImmediatePropagation(), { once: true });
  move(1);
  expect(marked()).toBe(true);
  act(() => host?.unmount());
});
