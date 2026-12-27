import { expect, mock, test } from 'bun:test';
import { createTranslator } from 'next-intl';
import { renderToStaticMarkup } from 'react-dom/server';

import { SALES_BOOKING_LINK } from '@/features/contact/demo-booking';
import { locales, type Locale } from '@/i18n/config';
import { loadMessages } from '@/i18n/messages';

let locale: Locale = 'en';
mock.module('server-only', () => ({}));
const nextIntl = await import('next-intl/server');
mock.module('next-intl/server', () => ({
  ...nextIntl,
  getLocale: async () => locale,
  getTranslations: async (namespace: string) =>
    createTranslator({ locale, messages: await loadMessages(locale), namespace }),
}));

const { default: WorkingSessionPage, generateMetadata } = await import('./page');
const title = {
  en: 'Book a call with our team.',
  de: 'Gespräch mit unserem Team buchen.',
  es: 'Reserva una llamada con nuestro equipo.',
  fr: 'Réservez un appel avec notre équipe.',
  it: 'Prenota una chiamata con il nostro team.',
  ja: 'チームとの通話を予約。',
  pt: 'Agende uma conversa com nossa equipe.',
  sr: 'Закажите разговор са нашим тимом.',
  zh: '预约与我们团队通话。',
};

for (const language of locales) {
  test(`${language} serves a localized page that asks for the work email first, and a share preview`, async () => {
    locale = language;
    const html = renderToStaticMarkup(await WorkingSessionPage());
    expect(html).toContain(`${title[language]}</h1>`);
    expect(html.indexOf('id="book"')).toBeLessThan(html.indexOf('<h2'));
    expect(html.match(/type="email"/g)).toHaveLength(1);
    expect(html).toContain('href="/contact"');
    // The page ends with the agenda and the form: no strip of proof points under them.
    expect(html).not.toMatch(/<dl|SOC 2|VPC|GitHub|Microsoft/);
    const metadata = await generateMetadata();
    expect(metadata.alternates?.canonical).toBe(
      `https://kortix.com${language === 'en' ? '' : `/${language}`}/working-session`,
    );
    const description = metadata.description ?? '';
    expect(description).not.toBe('');
    expect(description.length).toBeLessThanOrEqual(155);
    expect(metadata.openGraph?.description).toBe(description);
    expect(metadata.twitter?.description).toBe(description);
    expect(metadata.title).toBe(title[language].replace(/[.。]$/, ''));
    expect(metadata.openGraph?.title).toBe(metadata.title ?? undefined);
    // The page speaks for the team. It names no person, in any language.
    expect(html + JSON.stringify(metadata)).not.toMatch(/marko|марк(о|ом|а)\b|founder|gründer/i);
  });
}

test('the calendar is the team event, not a personal one', () => {
  expect(SALES_BOOKING_LINK).toBe('team/kortix/intro');
});
