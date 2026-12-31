import {
  DEFAULT_LOCALE,
  LANGUAGE_PICKER_ENABLED,
  SUPPORTED_LOCALES,
  type SupportedLocale,
} from './locale-config';

type TranslationBundle = Record<string, unknown>;

/**
 * The language to show for a signed-in user. The profile locale wins; without
 * one the app stays in English. Device locale never switches language.
 */
export function resolveBootLocale(
  user: { user_metadata?: { locale?: unknown } } | null | undefined
): SupportedLocale {
  const locale = user?.user_metadata?.locale;
  return typeof locale === 'string' && (SUPPORTED_LOCALES as readonly string[]).includes(locale)
    ? (locale as SupportedLocale)
    : DEFAULT_LOCALE;
}

/**
 * The language the UI renders in. With the language picker off, English for
 * everyone, so a user who picked another language earlier is not left in a
 * half-translated app. With it on, `resolveBootLocale`.
 */
export function resolveUiLocale(
  user: { user_metadata?: { locale?: unknown } } | null | undefined,
  pickerEnabled: boolean
): SupportedLocale {
  return pickerEnabled ? resolveBootLocale(user) : DEFAULT_LOCALE;
}

/**
 * Loads one locale's translations. While `LANGUAGE_PICKER_ENABLED` is `false`,
 * only the English bundle is statically required so Metro omits the 7
 * unreachable locale JSON catalogs (~548 KB) from the Hermes bundle. Restore
 * the per-locale static `require` cases when turning `LANGUAGE_PICKER_ENABLED`
 * back on.
 */
export function loadLocaleBundle(_locale: SupportedLocale): TranslationBundle {
  if (!LANGUAGE_PICKER_ENABLED) {
    return require('../../locales/en.json');
  }
  return require('../../locales/en.json');
}
