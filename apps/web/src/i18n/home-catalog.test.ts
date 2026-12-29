import { localizeUiCatalog } from '@kortix/ui/i18n';
import { createTranslator } from 'next-intl';
import { MARKETING_RELEASE_TRANSLATION_KEYS } from './marketing-release-translation-keys.generated';
import { expect, test } from 'bun:test';
import { homeCatalog } from './home-catalog';
import en from '../../translations/en.json';

test('home keeps navigation, booking and hero copy without the workspace catalog', () => {
  const messages = homeCatalog();
  expect(messages.common).toEqual(en.common);
  // KortixUiProvider reads these on every page, the home page included.
  expect(messages.imageGen).toEqual({ loading: en.imageGen.loading, unavailable: en.imageGen.unavailable });
  expect(messages.sidebar.openMenu).toBe(en.sidebar.openMenu);
  expect(messages).toHaveProperty('trustBadges', en.trustBadges);
  expect(messages.workingSession).toEqual(en.workingSession);
  expect(messages.hardcodedUi.i18nComplete.text6959b4159575).toBe(en.hardcodedUi.i18nComplete.text6959b4159575);
  expect(JSON.stringify(messages).length).toBeLessThan(40000);
});

test('authored marketing text and English overrides match the full catalog', () => {
  const t = createTranslator({
    locale: 'en', messages: homeCatalog(), namespace: 'hardcodedUi.i18nComplete',
    onError(error) { throw error; },
  });
  const copy = Object.keys(MARKETING_RELEASE_TRANSLATION_KEYS);
  const full: Record<string, string> = en.hardcodedUi.i18nComplete;
  expect(localizeUiCatalog(copy, t, MARKETING_RELEASE_TRANSLATION_KEYS)).toEqual(
    Object.values(MARKETING_RELEASE_TRANSLATION_KEYS).map((key) => full[key]),
  );
});
