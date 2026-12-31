import { expect, test } from 'bun:test';

import { SUPPORTED_LOCALES } from '@/lib/utils/locale-config';

const read = (locale: string): Record<string, string> => require(`./${locale}.json`).appUpdate;

test.each(SUPPORTED_LOCALES.filter((l) => l !== 'en'))('%s translates every app update string', (locale) => {
  const en = read('en');
  const own = read(locale);
  expect(Object.keys(own)).toEqual(Object.keys(en));
  for (const key of Object.keys(en)) expect(own[key]).not.toBe(en[key]);
});
