import { describe, expect, test } from 'bun:test';
import i18next from 'i18next';

import { SUPPORTED_LOCALES } from '@/lib/utils/locale-config';

// The paused-scheduling notice under a tool call ("Triggers are paused",
// Resume triggers, Run just this one, its confirm and its failure toasts)
// resolves in every locale from its own bundle, translated, never an English copy.

const KEYS = [
  'title',
  'bodyReminder',
  'bodyTrigger',
  'bodyMany',
  'resume',
  'runThisOne',
  'runThese',
  'askOwner',
  'askManager',
  'runningWhilePaused',
  'confirmTitle',
  'confirmDescription',
  'resumeFailed',
  'exemptFailed',
].map((key) => `triggers.pausedNotice.${key}`);

async function instanceFor(locale: string) {
  const i18n = i18next.createInstance();
  await i18n.init({
    resources: {
      en: { translation: require('./en.json') },
      [locale]: { translation: require(`./${locale}.json`) },
    },
    lng: locale,
    fallbackLng: 'en',
    compatibilityJSON: 'v4',
    interpolation: { escapeValue: false },
  });
  return i18n;
}

describe('paused scheduling strings', () => {
  test('English reads as the notice shows it', async () => {
    const en = await instanceFor('en');
    expect(en.t('triggers.pausedNotice.title')).toBe('Triggers are paused');
    expect(en.t('triggers.pausedNotice.bodyReminder')).toBe("This reminder is saved, but it won't run until triggers in this workspace resume.");
    expect(en.t('triggers.pausedNotice.bodyTrigger')).toBe("This trigger is saved, but it won't run until triggers in this workspace resume.");
    expect(en.t('triggers.pausedNotice.bodyMany')).toBe("These schedules are saved, but they won't run until triggers in this workspace resume.");
    expect(en.t('triggers.pausedNotice.runThese')).toBe('Run just these');
    expect(en.t('triggers.pausedNotice.resume')).toBe('Resume all triggers');
    expect(en.t('triggers.pausedNotice.runThisOne')).toBe('Run just this one');
    expect(en.t('triggers.pausedNotice.confirmTitle')).toBe('Resume all triggers?');
    expect(en.t('triggers.pausedNotice.confirmDescription')).toBe(
      'Triggers you paused one by one stay paused. A schedule missed while paused runs once.',
    );
    expect(en.t('triggers.pausedNotice.askOwner')).toBe('An owner or admin can resume them.');
    expect(en.t('triggers.pausedNotice.askManager')).toBe('Anyone who manages this workspace can resume them.');
  });

  for (const locale of SUPPORTED_LOCALES.filter((locale) => locale !== 'en')) {
    test(`${locale} has its own translation of every key`, async () => {
      const i18n = await instanceFor(locale);
      const en = await instanceFor('en');
      for (const key of KEYS) {
        expect(i18n.exists(key, { lng: locale, fallbackLng: false })).toBe(true);
        const text = i18n.t(key);
        expect(text.trim().length).toBeGreaterThan(0);
        expect(text).not.toBe(en.t(key));
      }
      // "Run just this one" and "Run just these" are two strings in every language.
      expect(i18n.t('triggers.pausedNotice.runThisOne')).not.toBe(i18n.t('triggers.pausedNotice.runThese'));
    });
  }
});
