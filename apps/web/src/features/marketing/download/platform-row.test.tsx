import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';

import { DownloadOptions } from './download-options';

test('the prerendered HTML links every platform', () => {
  const row = renderToStaticMarkup(<DownloadOptions />).split('<ul')[1] ?? '';
  for (const href of [
    '/download/macos',
    '/download/windows',
    '/download/linux',
    'https://apps.apple.com/app/kortix/id6754448524',
    'https://play.google.com/store/apps/details?id=com.kortix.application',
    'https://chromewebstore.google.com/',
  ]) {
    expect(row).toContain(`href="${href}`);
  }
});

test('a computer visitor gets the QR code and both store links beside it', () => {
  const card = renderToStaticMarkup(<DownloadOptions />).split('Scan to get the app')[1] ?? '';
  expect(card).toContain('https://apps.apple.com/app/kortix/id6754448524');
  expect(card).toContain('https://play.google.com/store/apps/details?id=com.kortix.application');
});
