import { describe, expect, test } from 'bun:test';
import i18next from 'i18next';

import { SUPPORTED_LOCALES } from '@/lib/utils/locale-config';

// Mobile Artifacts (the drawer page, the viewer sheet, its actions sheet):
// every string resolves in every locale from its own bundle. The keys shared
// with web carry web's translations (apps/web/translations).

const KEYS = [
  'artifacts.title',
  'artifacts.search',
  'artifacts.scope.all',
  'artifacts.scope.mine',
  'artifacts.scope.shared',
  'artifacts.scope.pinned',
  'artifacts.loadError',
  'artifacts.retry',
  'artifacts.empty',
  'artifacts.emptyFiltered',
  'artifacts.scopeEmpty',
  'artifacts.pin',
  'artifacts.unpin',
  'artifacts.pinDone',
  'artifacts.unpinDone',
  'artifacts.rename',
  'artifacts.renamed',
  'artifacts.namePlaceholder',
  'artifacts.save',
  'artifacts.saving',
  'artifacts.cancel',
  'artifacts.shareLink',
  'artifacts.openInBrowser',
  'artifacts.download',
  'artifacts.fileNoPreview',
  'artifacts.reload',
  'artifacts.notFoundTitle',
  'artifacts.notFoundHint',
  'artifacts.openError',
  'artifacts.actionFailed',
  'artifacts.remove',
  'artifacts.moveToFolder',
  'artifacts.folderRoot',
  'artifacts.movedToFolder',
  'artifacts.moveFailed',
  'artifacts.emptyFolder',
  'artifacts.emptyUnfiled',
  'artifacts.removeTitle',
  'artifacts.removeHint',
  'artifacts.removed',
  'artifacts.more',
  'artifacts.actionsFor',
  'artifacts.pinned',
  'artifacts.unavailable',
  'artifacts.askAgent',
  'artifacts.askAgentRemove',
  'artifacts.askAgentLoadError',
  'artifacts.askAgentLoading',
  'artifacts.open',
  'artifacts.close',
  'library.urlCopied',
  'library.copyUrl',
  'library.allTypes',
  'library.view.grid',
  'library.view.list',
  'library.filter',
  'library.sortBy',
  'library.sort.updated',
  'library.sort.created',
  'library.viewSection',
  'library.sortSection',
  'library.options',
  'common.openLinkFailed',
];
// "PDF" is the same word in every locale; French says "Public", German says "Name", and several locales say "App".
const SAME_IN_SOME_LOCALE = [
  'library.kind.pdf',
  'artifacts.public',
  'library.kind.appSingular',
  'library.sort.name',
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

describe('artifacts strings', () => {
  test('English reads as the page and sheets show it', async () => {
    const en = await instanceFor('en');
    expect(en.t('artifacts.title')).toBe('Artifacts');
    expect(en.t('artifacts.scope.mine')).toBe('Yours');
    expect(en.t('artifacts.remove')).toBe('Stop sharing');
    expect(en.t('artifacts.removeHint')).toBe('It leaves Artifacts and its links stop working. Its files stay in Files.');
    expect(en.t('artifacts.shareLink')).toBe('Share link');
    // Web's Ask AI (apps/web/translations `artifacts.askAgent`).
    expect(en.t('artifacts.askAgent')).toBe('Ask AI');
  });

  for (const locale of SUPPORTED_LOCALES.filter((locale) => locale !== 'en')) {
    test(`${locale} has its own translation of every key`, async () => {
      const i18n = await instanceFor(locale);
      const en = await instanceFor('en');
      for (const key of [...KEYS, ...SAME_IN_SOME_LOCALE]) {
        expect(i18n.exists(key, { lng: locale, fallbackLng: false })).toBe(true);
        expect(i18n.t(key).trim().length).toBeGreaterThan(0);
      }
      for (const key of KEYS) expect(i18n.t(key)).not.toBe(en.t(key));
    });
  }
});
