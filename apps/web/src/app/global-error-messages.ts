import { readFileSync } from 'node:fs';

import type { Messages } from '@/i18n/messages';

import { locales } from '../i18n/catalog.mjs';
import { pickHardcodedUi } from './not-found-messages';

/** The `hardcodedUi` strings that `global-error.tsx` and its `SystemFaultView` render. */
const GLOBAL_ERROR_MESSAGE_KEYS = [
  'autoAppGlobalErrorJsxTextSystemFaulta2da19e4',
  'autoComponentsCommonSystemFaultJsxTextSystemFault1e929d97',
  'autoComponentsCommonSystemFaultJsxTextTheAppFailedTo6f1872d0',
  'autoComponentsCommonSystemFaultJsxTextReturnHome8e955e59',
  'autoComponentsCommonSystemFaultJsxTextIfThisPersistsContact38b14ac8',
  'autoComponentsCommonSystemFaultJsxTextSupportKortixAi314bf854',
  'i18nComplete.text54a0e8c17ebb',
  'i18nComplete.texte551641242ce',
  'i18nComplete.text268f14bbfe11',
  'i18nComplete.text28e5ebabd9d8',
  'i18nComplete.textb8e1f80bd70a',
  'i18nComplete.textb77349bf1fa9',
  'i18nComplete.text336074805fc8',
  'i18nComplete.textd4f0bc5a29de',
  'i18nComplete.textbdc090ec61e3',
];

/**
 * Executed by next.config only, which inlines the result: the crash page runs
 * in the browser after everything above it failed, so it cannot load a catalog.
 */
export function globalErrorMessages(): Record<string, Messages> {
  return Object.fromEntries(
    locales.map((locale) => [
      locale,
      pickHardcodedUi(JSON.parse(readFileSync(`translations/${locale}.json`, 'utf8')), GLOBAL_ERROR_MESSAGE_KEYS),
    ]),
  );
}
