import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import { locales } from '@/i18n/config';
import { loadMessages } from '@/i18n/messages';

import GlobalError from './global-error';
import { globalErrorMessages } from './global-error-messages';

// `useTranslations` falls back to English when NODE_ENV is `test`, which hides
// a missing provider. The page must render as it does in production.
const production = {
  NODE_ENV: 'production',
  NEXT_PUBLIC_GLOBAL_ERROR_MESSAGES: JSON.stringify(globalErrorMessages()),
};
const before = Object.entries(production).map(([key]) => [key, process.env[key]] as const);
beforeAll(() => void Object.assign(process.env, production));
afterAll(() => {
  for (const [key, value] of before) {
    if (value === undefined) delete process.env[key];
    else Object.assign(process.env, { [key]: value });
  }
});

/** What the page shows after a crash of a document with this `lang` and path. */
function crash(lang: string, path = '/', error = new Error('boom')) {
  const window = new Window({ url: `http://localhost${path}` });
  window.document.documentElement.lang = lang;
  Object.assign(globalThis, {
    window,
    document: window.document,
    navigator: window.navigator,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const logged = spyOn(console, 'error').mockImplementation(() => {});
  let page: ReactTestRenderer | undefined;
  try {
    act(() => {
      page = create(<GlobalError error={error} reset={() => {}} />);
    });
    return {
      lang: page?.root.findAllByType('html')[0]?.props.lang,
      text: JSON.stringify(page?.toJSON()),
      missing: logged.mock.calls.map(([first]) => String(first)).filter((line) => line.includes('MISSING_MESSAGE')),
    };
  } finally {
    logged.mockRestore();
  }
}

describe('the last-resort crash page brings its own translations', () => {
  test.each([...locales])('%s: every string is translated', async (locale) => {
    const { hardcodedUi } = (await loadMessages(locale)) as { hardcodedUi: Record<string, string> };
    const page = crash(locale);
    expect(page.missing).toEqual([]);
    expect(page.text).not.toContain('hardcodedUi');
    expect(page.text).toContain(hardcodedUi.autoComponentsCommonSystemFaultJsxTextTheAppFailedTo6f1872d0);
    expect(page.lang).toBe(locale);
  });

  // A crash while the server renders leaves Next's error document, which has no `lang`.
  test.each([
    ['/de/pricing', 'de', 'Neu laden'],
    ['/pricing', 'en', 'Reload'],
  ])('a document without a language takes it from the path %s', (path, locale, reload) => {
    const page = crash('', path);
    expect(page.lang).toBe(locale);
    expect(page.text).toContain(`"${reload}"`);
  });

  test('a stale-deploy chunk failure reloads and shows nothing', () => {
    const error = Object.assign(new Error('Loading chunk 1 failed.'), { name: 'ChunkLoadError' });
    expect(crash('de', '/', error).text).toBe('null');
  });

  test('only the strings of this page join the browser bundle', () => {
    expect(production.NEXT_PUBLIC_GLOBAL_ERROR_MESSAGES.length).toBeLessThan(10_000);
  });
});
