import { describe, expect, test } from 'bun:test';
import i18next from 'i18next';

import { SUPPORTED_LOCALES } from '@/lib/utils/locale-config';

// The Review page's risk badge, reason sentences, merge failures, the
// Dismiss toast's Undo and the output preview resolve in every locale from
// its own bundle.

const KEYS = [
  'review.risk.level.none',
  'review.risk.level.low',
  'review.risk.level.medium',
  'review.risk.level.high',
  ...[
    'governed_manifest',
    'grant_change',
    'secret_found',
    'scan_incomplete',
    'steers_agent',
    'runs_code',
    'config',
    'special_file',
    'deletes_files',
    'large',
    'unknown_type',
  ].map((code) => `review.risk.reason.${code}`),
  'review.risk.blocked.conflict',
  'review.risk.blocked.nothing_to_merge',
  'review.risk.blocked.conflictNoCount',
  'review.dismissed',
  'review.dismissedNoNumber',
  'review.undo',
  'review.reopenFailed',
  'review.actionFailed',
  ...[
    'conflict',
    'conflictNoCount',
    'headMoved',
    'alreadyMerged',
    'alreadyDismissed',
    'notOpen',
    'nothingToMerge',
    'headGone',
    'secret',
    'manifestInvalid',
    'governanceUnverified',
    'selfMerge',
    'repoDisconnected',
    'pushRejected',
    'gitUnavailable',
    'failed',
    'riskNotLow',
    'forbidden',
    'unknown',
  ].map((key) => `review.mergeError.${key}`),
  ...[
    'whatChanged',
    'checked',
    'openPreview',
    'moreFiles',
    'previewFile',
    'position',
    'previous',
    'next',
    'share',
    'download',
    'saved',
    'saveFailed',
    'noPreview',
    'tooLarge',
    'loadFailed',
    'notFound',
    'tryAgain',
    'emptyCsv',
    'csvTruncated',
  ].map((key) => `review.outputs.${key}`),
  // Review v2: composer, choices, risk sheet, dismiss reasons, merge confirm, Undo merge. Mobile draws no receipt line.
    'review.v2.composer.label',
    'review.v2.composer.placeholder',
    'review.v2.composer.ask',
    'review.v2.composer.changes',
    'review.v2.composer.sent',
    'review.v2.composer.openSession',
    'review.v2.composer.noSession',
    'review.v2.composer.notOpen',
    'review.v2.composer.failed',
    'review.v2.choices.title',
    'review.v2.choices.recommended',
    'review.v2.choices.cannotMerge',
    'review.v2.choices.sentFallback',
    'review.v2.risk.title',
    'review.v2.risk.setBy',
    'review.v2.risk.setByPerson',
    'review.v2.riskRefused.notRated',
    'review.v2.riskRefused.highReason',
    'review.v2.riskRefused.notContent',
    'review.v2.riskRefused.headMoved',
    'review.v2.riskRefused.generic',
    'review.v2.dismiss.title',
    'review.v2.dismiss.reason.agent_could_merge',
    'review.v2.dismiss.reason.not_my_area',
    'review.v2.dismiss.reason.duplicate',
    'review.v2.dismiss.reason.not_wanted',
    'review.v2.dismiss.note',
    'review.v2.dismiss.confirm',
    'review.v2.mergeConfirm.title',
    'review.v2.mergeConfirm.titleNoNumber',
    'review.v2.mergeConfirm.high',
    'review.v2.mergeConfirm.highNoReason',
    'review.v2.mergeConfirm.merge',
    'review.v2.mergeConfirm.cancel',
    'review.v2.undoMerge.action',
    'review.v2.undoMerge.confirmTitle',
    'review.v2.undoMerge.confirmTitleNoNumber',
    'review.v2.undoMerge.confirmDescription',
    'review.v2.undoMerge.undone',
    'review.v2.undoMerge.undoneNoNumber',
    'review.v2.undoMerge.alsoReverted',
    'review.v2.undoMerge.failed',
];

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

describe('review strings', () => {
  test('English reads as the Review page shows it', async () => {
    const en = await instanceFor('en');
    expect(en.t('review.risk.level.medium')).toBe('Medium risk');
    expect(en.t('review.risk.reason.deletes_files', { count: 3 })).toBe('Deletes 3 files');
    expect(en.t('review.risk.reason.large', { count: 1 })).toBe('Large change: 1 file');
    expect(en.t('review.risk.blocked.conflict', { count: 2 })).toBe('Edits the same 2 files as a newer change');
    expect(en.t('review.mergeError.conflict', { count: 2 })).toBe(
      'This change and a newer one edit the same 2 files. Nothing was merged.',
    );
    expect(en.t('review.undo')).toBe('Undo');
    expect(en.t('review.risk.blocked.conflictNoCount')).toBe('Edits the same files as a newer change');
    expect(en.t('review.dismissed', { number: 7 })).toBe('Change request #7 dismissed');
    expect(en.t('review.outputs.whatChanged')).toBe('What changed');
    expect(en.t('review.outputs.checked')).toBe('What was checked');
    expect(en.t('review.outputs.position', { index: 2, total: 5 })).toBe('2 of 5');
    expect(en.t('review.outputs.moreFiles', { count: 3 })).toBe('3 more files');
    expect(en.t('review.outputs.moreFiles', { count: 1 })).toBe('1 more file');
    expect(en.t('review.v2.composer.placeholder')).toBe('What should the agent do next?');
    expect(en.t('review.v2.dismiss.title')).toBe("Why didn't this need you?");
    expect(en.t('review.v2.mergeConfirm.title', { number: 146 })).toBe('Merge #146?');
    expect(en.t('review.v2.mergeConfirm.high', { reason: 'Contains a password or key' })).toBe(
      'It is rated high risk: Contains a password or key.',
    );
    expect(en.t('review.v2.undoMerge.alsoReverted', { numbers: '#4' })).toBe('Also undid #4');
  });

  for (const locale of SUPPORTED_LOCALES.filter((locale) => locale !== 'en')) {
    test(`${locale} has its own translation of every key, with the count in it`, async () => {
      const i18n = await instanceFor(locale);
      const en = await instanceFor('en');
      for (const key of KEYS) {
        // No fallback to English: the locale's own bundle holds the key.
        expect(i18n.exists(key, { lng: locale, fallbackLng: false, count: 2 })).toBe(true);
        const text = i18n.t(key, { count: 2 });
        expect(text.trim().length).toBeGreaterThan(0);
        expect(text).not.toBe(en.t(key, { count: 2 }));
      }
      expect(i18n.t('review.mergeError.conflict', { count: 5 })).toContain('5');
    });
  }
});
