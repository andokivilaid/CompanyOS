import { describe, expect, test } from 'bun:test';
import i18next from 'i18next';

import { SUPPORTED_LOCALES } from '@/lib/utils/locale-config';

// Kortix Bots on mobile (flag `kortix_bot`): the drawer's Bots section, the
// Bot chat open toast and the Needs you page resolve in every locale from its
// own bundle.

const NEEDS_YOU_KINDS = ['question', 'permission', 'approval', 'access', 'review', 'change_request', 'goal'];

// The Agent chat page (`AgentChatPage`).
const CHAT_KEYS = [
  'placeholder',
  'empty',
  'reply',
  'replies',
  'replyLabel',
  'earlierReplies',
  'working',
  'replyingTo',
  'replyingInThread',
  'cancelReply',
  'threadLimit',
  'sendFailed',
  'loadFailed',
  'tryAgain',
  'earlierConversation',
  'viewWork',
  'notFoundTitle',
  'notFoundDescription',
  'threadNeedsInput',
  'answerInThread',
  'answerFailed',
];

const KEYS = [
  'bots.section',
  'bots.needsYouLabel',
  'bots.workingLabel',
  'bots.askLabel',
  'bots.openFailed',
  'bots.needsYou.title',
  'bots.needsYou.buttonLabel',
  'bots.needsYou.empty',
  'bots.needsYou.partial',
  'bots.needsYou.resolvedToday',
  'bots.needsYou.loadFailed',
  'bots.needsYou.tryAgain',
  'bots.needsYou.rowLabel',
  ...NEEDS_YOU_KINDS.map((kind) => `bots.needsYou.kind.${kind}`),
  ...CHAT_KEYS.map((key) => `bots.chat.${key}`),
];

async function instanceFor(locale: string) {
  const i18n = i18next.createInstance();
  await i18n.init({
    resources: {
      en: { translation: require('./en.json') },
      [locale]: { translation: require(`./${locale}.json`) },
    },
    lng: locale,
    fallbackLng: false,
    compatibilityJSON: 'v4',
    interpolation: { escapeValue: false },
  });
  return i18n;
}

describe('Bots strings', () => {
  test('English reads as the drawer and the toast show it', async () => {
    const en = await instanceFor('en');
    expect(en.t('bots.section')).toBe('Agents');
    expect(en.t('bots.needsYouLabel', { name: 'Researcher', count: 1 })).toBe('Researcher, 1 item needs you');
    expect(en.t('bots.needsYouLabel', { name: 'Researcher', count: 3 })).toBe('Researcher, 3 items need you');
    expect(en.t('bots.openFailed', { name: 'Researcher' })).toBe("Couldn't open Researcher. Try again.");
  });

  test('English reads as the Needs you page shows it', async () => {
    const en = await instanceFor('en');
    expect(en.t('bots.needsYou.title')).toBe('Needs you');
    expect(en.t('bots.needsYou.buttonLabel', { count: 1 })).toBe('Needs you, 1 item');
    expect(en.t('bots.needsYou.buttonLabel', { count: 4 })).toBe('Needs you, 4 items');
    expect(en.t('bots.needsYou.partial')).toBe('Some items did not load');
    expect(en.t('bots.needsYou.kind.approval')).toBe('Approve action');
    expect(en.t('bots.needsYou.rowLabel', { kind: 'Question', title: 'Pick a date', time: '5 minutes ago' })).toBe(
      'Question, Pick a date, 5 minutes ago'
    );
  });

  test('English reads as the Agent chat shows it', async () => {
    const en = await instanceFor('en');
    expect(en.t('bots.chat.placeholder', { name: 'Researcher' })).toBe('Message Researcher');
    expect(en.t('bots.chat.replies', { count: 1 })).toBe('1 reply');
    expect(en.t('bots.chat.replies', { count: 3 })).toBe('3 replies');
    expect(en.t('bots.chat.earlierReplies', { count: 4 })).toBe('Show 4 earlier replies');
    expect(en.t('bots.chat.replyingTo', { excerpt: 'Fix the build' })).toBe('Replying to “Fix the build”');
    expect(en.t('bots.chat.threadLimit', { name: 'Researcher' })).toBe(
      'Researcher is already working on 5 threads. Reply in one, or try again when one finishes.'
    );
    expect(en.t('bots.chat.working')).toBe('Working');
    expect(en.t('bots.chat.threadNeedsInput', { count: 1 })).toBe('A thread needs your input');
    expect(en.t('bots.chat.threadNeedsInput', { count: 2 })).toBe('2 threads need your input');
    expect(en.t('bots.chat.answerInThread')).toBe('Answer');
  });

  for (const locale of SUPPORTED_LOCALES) {
    test(`${locale} holds every key and fills its values`, async () => {
      const i18n = await instanceFor(locale);
      for (const key of KEYS) {
        const text = i18n.t(key, { name: 'NAME', title: 'TITLE', kind: 'KIND', time: 'TIME', count: 2, excerpt: 'EXCERPT', replies: 'REPLIES' });
        // No fallback (`fallbackLng: false`): a missing key comes back as the key.
        expect(text).not.toBe(key);
        expect(text).not.toContain('{{');
      }
      expect(i18n.t('bots.workingLabel', { name: 'NAME' })).toContain('NAME');
      expect(i18n.t('bots.chat.threadLimit', { name: 'NAME' })).toContain('NAME');
      expect(i18n.t('bots.chat.working')).not.toContain('…');
      expect(i18n.t('bots.askLabel', { title: 'TITLE' })).toContain('TITLE');
      expect(i18n.t('bots.needsYou.buttonLabel', { count: 7 })).toContain('7');
      const row = i18n.t('bots.needsYou.rowLabel', { kind: 'KIND', title: 'TITLE', time: 'TIME' });
      for (const part of ['KIND', 'TITLE', 'TIME']) expect(row).toContain(part);
    });
  }
});
