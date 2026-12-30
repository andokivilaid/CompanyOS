/**
 * What a person can do in the media viewer: see where they are, move with the
 * keys and the arrows, stop at both ends, and leave.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import React, { act } from 'react';
import { createRoot, type Container, type Root } from 'react-dom/client';
import { Window } from 'happy-dom';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });

const win = new Window({ width: 1440, height: 900 });
const globals = globalThis as Record<string, unknown>;
globals.window = win;
globals.document = win.document;
globals.navigator = win.navigator;
globals.getComputedStyle = win.getComputedStyle.bind(win);
globals.requestAnimationFrame = (cb: () => void) => setTimeout(cb, 0);
globals.cancelAnimationFrame = (id: number) => clearTimeout(id);
for (const key of Object.getOwnPropertyNames(win)) {
  if (/^[A-Z]/.test(key) && !(key in globals)) globals[key] = Reflect.get(win, key);
}
for (const key of ['Event', 'CustomEvent', 'FocusEvent', 'KeyboardEvent', 'MouseEvent', 'PointerEvent']) {
  globals[key] = Reflect.get(win, key);
}

const { MediaViewer } = await import('./media-viewer');

let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  win.document.body.innerHTML = '';
});

const SRC = 'https://images.example.test/';
const item = (name: string, kind: 'image' | 'video' = 'image') => ({ key: name, name, kind, source: { src: SRC + name } });

async function show(items: Parameters<typeof MediaViewer>[0]['items'], first: string) {
  const moves: (string | null)[] = [];
  function Host() {
    const [openKey, setOpenKey] = React.useState<string | null>(first);
    return (
      <MediaViewer
        items={items}
        openKey={openKey}
        onOpenKeyChange={(key) => {
          moves.push(key);
          setOpenKey(key);
        }}
      />
    );
  }
  const host = win.document.createElement('div');
  win.document.body.appendChild(host);
  root = createRoot(host as unknown as Container);
  await act(async () => root?.render(<Host />));
  return moves;
}

const dialog = () => win.document.querySelector('[role="dialog"]');
const control = (name: string) => win.document.querySelector(`[aria-label="${name}"]`);
const press = (el: ReturnType<typeof control>) =>
  act(async () => {
    el?.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true }));
  });
const key = (name: string, on: ReturnType<typeof control> = dialog()) =>
  act(async () => {
    on?.dispatchEvent(new win.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }));
  });

describe('MediaViewer', () => {
  test('the arrow keys move between the items and stop at both ends', async () => {
    const moves = await show([item('a.png'), item('b.png'), item('c.png')], 'a.png');
    expect(dialog()?.textContent).toContain('1 of 3');

    await key('ArrowLeft');
    expect(moves).toEqual([]);
    await key('ArrowRight');
    await key('ArrowRight');
    await key('ArrowRight');
    expect(moves).toEqual(['b.png', 'c.png']);
    expect(dialog()?.textContent).toContain('3 of 3');
  });

  test('the arrows move too, and the one at the end keeps the focus', async () => {
    const moves = await show([item('a.png'), item('b.png')], 'a.png');
    await press(control('Next'));
    expect(moves).toEqual(['b.png']);
    expect(control('Next')?.getAttribute('aria-disabled')).toBe('true');
    expect(control('Next')?.hasAttribute('disabled')).toBe(false);
    await key('ArrowLeft', control('Next'));
    expect(moves).toEqual(['b.png', 'a.png']);
  });

  test('one item has no arrows and no count', async () => {
    await show([item('a.png')], 'a.png');
    expect(control('Next')).toBeNull();
    expect(dialog()?.textContent).not.toContain('1 of 1');
  });

  test('a focused video keeps its own arrow keys', async () => {
    const moves = await show([item('a.mov', 'video'), item('b.png')], 'a.mov');
    await key('ArrowRight', win.document.querySelector('video'));
    expect(moves).toEqual([]);
  });

  test('a file the browser cannot show says so and offers the download', async () => {
    const saved: string[] = [];
    await show([{ ...item('a.mov', 'video'), onDownload: () => saved.push('a.mov') }], 'a.mov');
    await act(async () => {
      win.document.querySelector('video')?.dispatchEvent(new win.Event('error'));
    });
    expect(dialog()?.textContent).toContain("This video can't be played here.");
    await press([...win.document.querySelectorAll('button')].find((el) => el.textContent === 'Download') ?? null);
    expect(saved).toEqual(['a.mov']);
  });

  test('only the items beside the open one load', async () => {
    await show(['a', 'b', 'c', 'd', 'e'].map((name) => item(`${name}.png`)), 'a.png');
    expect([...win.document.querySelectorAll('img')].map((el) => el.getAttribute('alt'))).toEqual(['a.png', 'b.png']);
  });

  test('names the file, with the ending of a long name kept whole', async () => {
    await show([item('quarterly-roadmap-with-owners.png')], 'quarterly-roadmap-with-owners.png');
    const name = win.document.querySelector('p[title="quarterly-roadmap-with-owners.png"]');
    expect([...(name?.children ?? [])].map((part) => part.textContent)).toEqual(['quarterly-roadmap-with-owners', '.png']);
  });

  test('opens the file beside the chat, and leaves first', async () => {
    const opened: string[] = [];
    const moves = await show([{ ...item('a.png'), onOpenInPanel: () => opened.push('a.png') }], 'a.png');
    await press(control('Open in right panel'));
    expect(moves).toEqual([null]);
    expect(opened).toEqual(['a.png']);
  });

  test('an item with no file beside the chat has no such button', async () => {
    await show([item('a.png')], 'a.png');
    expect(control('Open in right panel')).toBeNull();
  });

  test('Close leaves', async () => {
    const moves = await show([item('a.png')], 'a.png');
    await press(control('Close preview'));
    expect(moves).toEqual([null]);
  });
});
