/**
 * Characterization of `PreviewImageContent` — the zoomable image dialog.
 *
 * The dialog renders its body through a portal, and a portal renders nothing
 * during SSR. The test mounts the open dialog on happy-dom (the
 * floating-panel-motion.test.tsx pattern) and reads the page markup.
 *
 * Pinned here are the pieces a dead-code sweep must not touch: the
 * visually-hidden dialog title, the close control, the zoom wrapper (its
 * resting `cursor-zoom-in` cursor and scale / transform-origin / transition
 * style) and the image itself.
 *
 * It also pins what a person sees: the picture is layered above its own backdrop
 * and any open dialog, and the dialog is never an empty dimmed screen.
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

const { PreviewImage, PreviewImageContent } = await import('./preview-image');
const { Dialog, DialogContent, DialogTitle } = await import('./dialog');

const roots: Root[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    act(() => {
      root.unmount();
    });
  }
  win.document.body.innerHTML = '';
});

const IMAGE_SRC = 'data:image/png;base64,AAAA';

const renderDialog = async (fileContent: string | null = IMAGE_SRC, fileName = 'demo.png') => {
  const host = win.document.createElement('div');
  win.document.body.appendChild(host);
  const root = createRoot(host as unknown as Container);
  roots.push(root);
  await act(async () => {
    root.render(
      <PreviewImage open>
        <PreviewImageContent fileContent={fileContent ?? undefined} fileName={fileName} />
      </PreviewImage>,
    );
  });
  return win.document.body.innerHTML;
};

const mount = async (node: React.ReactNode) => {
  const host = win.document.createElement('div');
  win.document.body.appendChild(host);
  const root = createRoot(host as unknown as Container);
  roots.push(root);
  const render = (next: React.ReactNode) =>
    act(async () => {
      root.render(next);
    });
  await render(node);
  return render;
};

/** happy-dom loads `data:` sources at once and never fetches this one, so the test decides when it settles. */
const REMOTE_SRC = 'https://images.example.test/demo.png';

const text = () => win.document.body.textContent ?? '';
const image = () => win.document.querySelector('img');
const imageEvent = (type: 'load' | 'error') =>
  act(async () => {
    image()?.dispatchEvent(new win.Event(type));
  });

const layerOf = (selector: string) => {
  const el = win.document.querySelector(selector);
  return el ? Number(win.getComputedStyle(el).zIndex) : NaN;
};
const PICTURE = '[role="dialog"]:has([aria-label="Close image preview"]):not([data-testid])';
const BACKDROP = '[class~="bg-black/40"]';

const Preview = ({ src }: { src?: string }) => (
  <PreviewImage open>
    <PreviewImageContent fileContent={src} fileName="demo.png" />
  </PreviewImage>
);

describe('PreviewImageContent — layers', () => {
  test('the picture sits above its own backdrop', async () => {
    await mount(<Preview src={IMAGE_SRC} />);

    expect(layerOf(BACKDROP)).toBeGreaterThan(0);
    expect(layerOf(PICTURE)).toBeGreaterThan(layerOf(BACKDROP));
  });

  test('a preview opened inside a dialog covers it, and Escape closes the preview only', async () => {
    const closed: string[] = [];
    await mount(
      <Dialog defaultOpen onOpenChange={() => closed.push('dialog')}>
        <DialogContent data-testid="parent">
          <DialogTitle>Parent</DialogTitle>
          <PreviewImage defaultOpen onOpenChange={() => closed.push('preview')}>
            <PreviewImageContent fileContent={IMAGE_SRC} />
          </PreviewImage>
        </DialogContent>
      </Dialog>,
    );

    expect(layerOf(BACKDROP)).toBeGreaterThan(layerOf('[data-testid="parent"]'));
    expect(layerOf(PICTURE)).toBeGreaterThan(layerOf(BACKDROP));

    await act(async () => {
      win.document.body.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(closed).toEqual(['preview']);
  });

  test('beside the picture the backdrop takes the press and closes; zoomed in, the picture keeps it to scroll', async () => {
    const closed: boolean[] = [];
    await mount(
      <PreviewImage defaultOpen onOpenChange={(open) => closed.push(open)}>
        <PreviewImageContent fileContent={IMAGE_SRC} />
      </PreviewImage>,
    );
    const press = (el: ReturnType<typeof win.document.querySelector>) =>
      act(async () => {
        for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'])
          el?.dispatchEvent(new win.MouseEvent(type, { bubbles: true, cancelable: true }));
      });

    // happy-dom has no hit testing: the classes say who the browser hands the press to.
    const scroller = win.document.querySelector(`${PICTURE} .overflow-auto`);
    expect(win.document.querySelector(PICTURE)?.className).toContain('pointer-events-none');
    expect(scroller?.className).not.toContain('pointer-events-auto');
    await press(image());
    expect(scroller?.className).toContain('pointer-events-auto');
    expect(closed).toEqual([]);

    await press(win.document.querySelector(BACKDROP));
    expect(closed).toEqual([false]);
  });
});

describe('PreviewImageContent — loading and unavailable', () => {
  test('names the wait until the image loads', async () => {
    await mount(<Preview src={REMOTE_SRC} />);
    expect(text()).toContain('Loading image');
    expect(image()?.hidden).toBe(true);

    await imageEvent('load');
    expect(text()).not.toContain('Loading image');
    expect(image()?.hidden).toBe(false);
  });

  test('says so when the image cannot load, and a new source starts over', async () => {
    const render = await mount(<Preview src={REMOTE_SRC} />);
    await imageEvent('error');
    expect(text()).toContain('Image unavailable');
    expect(text()).not.toContain('Loading image');
    expect(image()?.hidden).toBe(true);

    await render(<Preview src={`${REMOTE_SRC}?v=2`} />);
    expect(text()).toContain('Loading image');
    expect(text()).not.toContain('Image unavailable');

    await imageEvent('load');
    expect(image()?.hidden).toBe(false);
  });

  test('waits for a source that has not arrived', async () => {
    await mount(<Preview />);
    expect(text()).toContain('Loading image');
  });
});

describe('PreviewImageContent — the zoomable image dialog', () => {
  test('renders the dialog with its hidden title and close control', async () => {
    const html = await renderDialog();

    expect(html).toContain('role="dialog"');
    expect(html).toContain('Image preview');
    expect(html).toContain('aria-label="Close image preview"');
  });

  test('renders the zoom wrapper at rest and the image', async () => {
    const html = await renderDialog();

    expect(html).toContain('cursor-zoom-in');
    expect(html).toContain('transform: scale(1)');
    expect(html).toContain('transform-origin: 50% 50%');
    expect(html).toContain('transition: transform 200ms');
    expect(html).toContain('<img');
    expect(html).toContain('alt="demo.png"');
    expect(html).toContain(`src="${IMAGE_SRC}"`);
    expect(html).toContain('width="1920"');
    expect(html).toContain('height="1080"');
    expect(html).toContain('max-h-[100vh] w-auto object-contain');
  });

  test('renders the dialog but no image when there is no source', async () => {
    const html = await renderDialog(null);

    expect(html).toContain('role="dialog"');
    expect(html).not.toContain('<img');
  });

  test('keeps the exports the only call site imports', async () => {
    const mod = await import('./preview-image');

    for (const name of [
      'PreviewImage',
      'PreviewImageClose',
      'PreviewImageContent',
      'PreviewImageOverlay',
      'PreviewImagePortal',
      'PreviewImageTrigger',
    ]) {
      expect(name in mod).toBe(true);
    }
  });
});
