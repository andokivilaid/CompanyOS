import { afterEach, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act, useRef } from 'react';

const win = new Window();
Object.assign(globalThis, { window: win, document: win.document, navigator: win.navigator, HTMLElement: win.HTMLElement });
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
// Load after the DOM globals: React and the hook's platform check read them once.
const { createRoot } = await import('react-dom/client');
const { IS_MAC, useUploadShortcut } = await import('./use-upload-shortcut');

let unmount = () => {};
afterEach(() => unmount());

function mount() {
  let uploads = 0;
  function Composer() {
    const row = useRef<HTMLDivElement>(null);
    useUploadShortcut(row, () => uploads++);
    return (
      <div>
        <div className="kortix-composer-editor" />
        <div ref={row} />
      </div>
    );
  }
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  act(() => root.render(<Composer />));
  unmount = () => act(() => root.unmount());
  return () => uploads;
}

test('a keydown without a key is not the shortcut and does not throw', () => {
  const uploads = mount();
  // A throw in a listener reaches the page as a window `error` event.
  const errors: string[] = [];
  const onError = (event: object) => errors.push('message' in event ? String(event.message) : 'error');
  win.addEventListener('error', onError);
  // A plain Event named keydown: no key, no modifiers.
  const event = new win.Event('keydown', { bubbles: true, cancelable: true });
  expect('key' in event).toBe(false);
  win.dispatchEvent(event);
  win.removeEventListener('error', onError);
  expect(errors).toEqual([]);
  expect(event.defaultPrevented).toBe(false);
  expect(uploads()).toBe(0);
});

test.each(['u', 'U'])('Mod+%s opens the picker once and suppresses view source', (key) => {
  const uploads = mount();
  const event = new win.KeyboardEvent('keydown', { key, ctrlKey: !IS_MAC, metaKey: IS_MAC, cancelable: true });
  win.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);
  expect(uploads()).toBe(1);
});
