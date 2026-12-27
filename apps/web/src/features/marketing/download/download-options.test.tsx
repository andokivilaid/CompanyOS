import { afterEach, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';

import { DownloadOptions } from './download-options';

/**
 * /download is prerendered, so the visitor's platform is picked in the browser.
 * A client render (a nav click) fills the visitor's own button on its first
 * frame; the prerendered HTML fills none, never a wrong one.
 */

const UA = {
  macos: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15',
  windows: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36',
  linux: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36',
  ios: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148',
  android: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36',
} as const;

const HREF = {
  macos: '/download/macos',
  windows: '/download/windows',
  linux: '/download/linux',
  ios: 'https://apps.apple.com/app/kortix/id6754448524',
  android: 'https://play.google.com/store/apps/details?id=com.kortix.application',
} as const;

let root: Root | null = null;

afterEach(async () => {
  const mounted = root;
  if (mounted) await act(async () => mounted.render(null));
  root = null;
});

/** The hrefs of the solid (`variant="default"`) buttons after a client render. */
async function filledHrefs(userAgent: string, url = 'https://kortix.com/download'): Promise<string[]> {
  const win = new Window({ url, settings: { navigator: { userAgent } } });
  Object.defineProperties(globalThis, {
    window: { value: win, configurable: true },
    document: { value: win.document, configurable: true },
    IS_REACT_ACT_ENVIRONMENT: { value: true, configurable: true },
  });
  const container = document.createElement('div');
  document.body.appendChild(container);
  const mounted = createRoot(container);
  root = mounted;
  await act(async () => mounted.render(<DownloadOptions />));
  return Array.from(container.querySelectorAll('a[data-slot="button"]'))
    .filter((a) => a.className.split(' ').includes('bg-foreground'))
    .map((a) => a.getAttribute('href') ?? '');
}

for (const os of Object.keys(UA) as (keyof typeof UA)[]) {
  test(`a ${os} visitor gets exactly their own button filled`, async () => {
    expect(await filledHrefs(UA[os])).toEqual([HREF[os]]);
  });
}

test('?platform= overrides the user agent', async () => {
  expect(await filledHrefs(UA.macos, 'https://kortix.com/download?platform=win')).toEqual([
    HREF.windows,
  ]);
});

test('the prerendered HTML fills no button, so it can never fill the wrong one', () => {
  expect(renderToStaticMarkup(<DownloadOptions />)).not.toContain('bg-foreground text-background');
});
