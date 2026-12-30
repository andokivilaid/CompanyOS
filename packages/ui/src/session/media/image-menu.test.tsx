/** Right-click in a chat: an image copies or saves, everything else keeps the browser's menu. */
import { afterEach, describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import React, { act } from 'react';
import { createRoot, type Container, type Root } from 'react-dom/client';

import type { ContextImage } from '../composer/image-context';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });

const win = new Window({ width: 1440, height: 900, url: 'https://app.example.test/' });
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

const { ImageMenuArea } = await import('./image-menu');
const { offerContextBox } = await import('../composer/image-context');

let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  runIn(userAgent);
  win.document.body.innerHTML = '';
});

const box = (side: number) => () => ({ left: 0, top: 0, right: side, bottom: side, width: side, height: side }) as DOMRect;

/** Right-clicks `#target`; returns whether the page took the click. */
async function rightClick(node: React.ReactNode, side = 200): Promise<boolean> {
  const host = win.document.createElement('div');
  win.document.body.appendChild(host);
  root = createRoot(host as unknown as Container);
  await act(async () => root?.render(<ImageMenuArea>{node}</ImageMenuArea>));
  for (const image of win.document.querySelectorAll('img')) (image as unknown as { getBoundingClientRect: unknown }).getBoundingClientRect = box(side);
  const event = new win.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 });
  await act(async () => {
    win.document.querySelector('#target')!.dispatchEvent(event);
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  return event.defaultPrevented;
}

const rows = () => [...win.document.querySelectorAll('[role="menuitem"]')].map((row) => row.textContent!.trim());
const IMAGE = ['Copy image', 'Save image'];

/** The desktop app names itself in the user agent. */
const userAgent = win.navigator.userAgent;
const runIn = (agent: string) => Object.defineProperty(win.navigator, 'userAgent', { value: agent, configurable: true });
const SRC = 'blob:https://app.example.test/1';

describe('right-click on an image', () => {
  test('offers copy and save', async () => {
    expect(await rightClick(<img id="target" src={SRC} alt="chart.png" />)).toBe(true);
    expect(rows()).toEqual(IMAGE);
  });

  test('the web has no paths to copy', async () => {
    await rightClick(<div data-image-path="/workspace/out/chart.png"><img id="target" src={SRC} alt="A chart" /></div>);
    expect(rows()).toEqual(IMAGE);
  });

  test('in the desktop app the Copy row holds the paths and the file name', async () => {
    runIn('KortixDesktop/1.0');
    await rightClick(<div data-image-path="/workspace/out/chart.png"><img id="target" src={SRC} alt="A chart" /></div>);
    expect(rows()).toEqual([...IMAGE, 'Copy']);
    const copy = [...win.document.querySelectorAll('[role="menuitem"]')].find((row) => row.textContent === 'Copy')!;
    await act(async () => {
      copy.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(rows().slice(3)).toEqual(['Absolute path', 'Relative path', 'Filename']);
  });

  test('a picture with no file and no name has no Copy row', async () => {
    runIn('KortixDesktop/1.0');
    await rightClick(<img id="target" src={SRC} alt="" />);
    expect(rows()).toEqual(['Copy image', 'Save image']);
  });

  test('on the button that holds the image', async () => {
    expect(await rightClick(<button id="target" type="button"><img src={SRC} alt="" /></button>)).toBe(true);
    expect(rows()).toEqual(['Copy image', 'Save image']);
  });
});

describe('attach as context', () => {
  test('hands the picture and its file to the message box of the chat', async () => {
    const added: ContextImage[] = [];
    const leave = offerContextBox({
      element: () => win.document.querySelector('#box') as unknown as Element,
      accepts: () => true,
      add: (image) => added.push(image),
    });
    try {
      await rightClick(
        <>
          <div data-image-path="/workspace/out/chart.png"><img id="target" src={SRC} alt="chart.png" /></div>
          <form id="box" />
        </>,
      );
      expect(rows()).toEqual(['Copy image', 'Save image', 'Attach as context']);
      const row = [...win.document.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent === 'Attach as context')!;
      await act(async () => {
        row.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
      });
      expect(added.map(({ name, path }) => ({ name, path }))).toEqual([{ name: 'chart.png', path: '/workspace/out/chart.png' }]);
    } finally {
      leave();
    }
  });
});

describe('the browser keeps its own menu', () => {
  test('on text, on a link, on an icon and on an image of another site', async () => {
    const cases: { node: React.ReactNode; side?: number }[] = [
      { node: <p id="target">words</p> },
      { node: <a href="/x"><img id="target" src={SRC} alt="" /></a> },
      { node: <img id="target" src={SRC} alt="" />, side: 20 },
      { node: <img id="target" src="https://images.example.org/cat.png" alt="" /> },
    ];
    for (const { node, side } of cases) {
      expect(await rightClick(node, side)).toBe(false);
      expect(rows()).toEqual([]);
      act(() => root?.unmount());
      win.document.body.innerHTML = '';
    }
  });

  test('and a menu that already answered keeps the click', async () => {
    await rightClick(<div onContextMenu={(event) => event.preventDefault()}><img id="target" src={SRC} alt="" /></div>);
    expect(rows()).toEqual([]);
  });
});
