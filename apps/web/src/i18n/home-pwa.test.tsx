import { expect, test } from 'bun:test';
import { NextIntlClientProvider } from 'next-intl';
import { renderToStaticMarkup } from 'react-dom/server';
import { PwaClient } from '../components/pwa/pwa-client';
import { homeCatalog } from './home-catalog';

test('home translates the iPhone install hint without the test English fallback', () => {
  const globals = Object.getOwnPropertyDescriptors(globalThis);
  try {
    Object.defineProperties(globalThis, {
      navigator: { configurable: true, value: { userAgent: 'iPhone' } },
      window: {
        configurable: true,
        value: { localStorage, matchMedia: () => ({ matches: false }) },
      },
    });
    const errors: string[] = [];
    const html = renderToStaticMarkup(
      <NextIntlClientProvider
        locale="en"
        messages={homeCatalog()}
        timeZone="UTC"
        onError={(error) => errors.push(error.message)}
      >
        <PwaClient />
      </NextIntlClientProvider>,
    );
    // The test adapter can fill missing strings after next-intl reports them.
    expect(errors).toEqual([]);
    expect(html).toContain('>Install<');
    expect(html).toContain('On iPhone and iPad: tap Share, then Add to Home Screen.');
    expect(html).toContain('aria-label="Dismiss"');
  } finally {
    for (const key of ['window', 'navigator'] as const) {
      if (globals[key]) Object.defineProperty(globalThis, key, globals[key]);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
