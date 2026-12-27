import { describe, expect, test } from 'bun:test';

import { SUPPORTED_LOCALES } from '@/lib/utils/locale-config';

// Versions (Config Volume Plan P5.2): Workspace settings' Versions row and the
// Versions page read `versions.*`. Every locale has its own string for every
// key, with the same placeholders as English.

type Catalog = { [key: string]: string | Catalog };
const flatten = (node: Catalog, prefix = ''): Record<string, string> =>
  Object.entries(node).reduce<Record<string, string>>((out, [key, value]) => {
    const path = prefix ? `${prefix}.${key}` : key;
    return typeof value === 'string' ? { ...out, [path]: value } : { ...out, ...flatten(value, path) };
  }, {});

const en = flatten(require('./en.json').versions);
const placeholders = (text: string) => (text.match(/\{\{\w+\}\}/g) ?? []).sort();

describe('versions strings', () => {
  for (const locale of SUPPORTED_LOCALES) {
    test(`${locale} has every key with the English placeholders`, () => {
      const strings = flatten(require(`./${locale}.json`).versions);
      expect(Object.keys(strings).sort()).toEqual(Object.keys(en).sort());
      for (const [key, text] of Object.entries(en)) {
        expect(strings[key]).toBeTruthy();
        expect(placeholders(strings[key]!)).toEqual(placeholders(text));
      }
    });
  }

  test('a locale other than English translates every key but the product names', () => {
    // Review is the page's own name in every locale; Versions is the same word in French.
    const kept = new Set(['title', 'openReviewHint']);
    for (const locale of SUPPORTED_LOCALES.filter((l) => l !== 'en' && l !== 'fr')) {
      const strings = flatten(require(`./${locale}.json`).versions);
      const untranslated = Object.keys(en).filter((key) => !kept.has(key) && strings[key] === en[key]);
      expect({ locale, untranslated }).toEqual({ locale, untranslated: [] });
    }
  });
});
