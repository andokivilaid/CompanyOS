import { afterEach, describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const win = new Window({ width: 1440, height: 900, url: 'http://localhost/' });
Object.assign(globalThis, {
  IS_REACT_ACT_ENVIRONMENT: true,
  window: win,
  document: win.document,
  navigator: win.navigator,
});
for (const key of Object.getOwnPropertyNames(win)) {
  if (/^[A-Z]/.test(key) && !(key in globalThis)) {
    Object.assign(globalThis, { [key]: Reflect.get(win, key) });
  }
}

/**
 * KRTX-5757: the composer's attach picker offers video files. The picker is
 * the composer's own hidden `<input type="file">`; the browser greys out
 * every file its `accept` list does not admit, so an MP4 the list leaves out
 * cannot be picked at all.
 */

const { IntlTestProvider } = await import('../../test-utils/intl');
const { TooltipProvider } = await import('../../primitives/tooltip');
const { Composer } = await import('./composer');

let root: Root | null = null;
let host: HTMLDivElement | null = null;

function mount() {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const created = createRoot(container);
  host = container;
  root = created;
  act(() => {
    created.render(
      <IntlTestProvider locale="en" onError={() => {}}>
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <TooltipProvider>
            <Composer onSend={() => {}} models={[]} selectedModel={null} />
          </TooltipProvider>
        </QueryClientProvider>
      </IntlTestProvider>,
    );
  });
  const input = document.querySelector<HTMLInputElement>('input[type="file"]');
  if (!input) throw new Error('the composer rendered no attach picker');
  return input;
}

/** Whether a file picker with this `accept` list lets the person choose `file` (the HTML rule). */
function pickable(accept: string, file: { name: string; type: string }): boolean {
  return accept.split(',').some((raw) => {
    const token = raw.trim().toLowerCase();
    if (token.startsWith('.')) return file.name.toLowerCase().endsWith(token);
    if (token.endsWith('/*')) return file.type.toLowerCase().startsWith(token.slice(0, -1));
    return file.type.toLowerCase() === token;
  });
}

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
});

describe('composer attach picker', () => {
  test('offers an MP4 video', () => {
    const input = mount();
    expect(pickable(input.accept, { name: 'clip.mp4', type: 'video/mp4' })).toBe(true);
  });

  test('still offers images, documents, code and archives', () => {
    const input = mount();
    for (const file of [
      { name: 'photo.png', type: 'image/png' },
      { name: 'report.pdf', type: 'application/pdf' },
      { name: 'notes.md', type: 'text/markdown' },
      { name: 'main.py', type: 'text/x-python' },
      { name: 'bundle.zip', type: 'application/zip' },
    ]) {
      expect(pickable(input.accept, file)).toBe(true);
    }
  });
});
