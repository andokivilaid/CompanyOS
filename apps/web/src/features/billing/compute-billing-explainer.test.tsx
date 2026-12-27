import { DEFAULT_COMPUTE_HOURLY_PRICE_USD } from '@kortix/ui/internal/billing/compute-pricing';
import { describe, expect, test } from 'bun:test';
import { NextIntlClientProvider } from 'next-intl';
import { renderToStaticMarkup } from 'react-dom/server';
import de from '../../../translations/de.json';
import en from '../../../translations/en.json';
import es from '../../../translations/es.json';
import fr from '../../../translations/fr.json';
import it from '../../../translations/it.json';
import ja from '../../../translations/ja.json';
import pt from '../../../translations/pt.json';
import sr from '../../../translations/sr.json';
import zh from '../../../translations/zh.json';
import { ComputeBillingDetails, ComputeBillingExplainer } from './compute-billing-explainer';

describe('computer billing rate row', () => {
  test('shows an aligned rate with default-size caveats and access to billing details', () => {
    const html = renderToStaticMarkup(
      <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>
        <ComputeBillingExplainer />
      </NextIntlClientProvider>,
    );
    const text = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    const rate = new Intl.NumberFormat('en', { style: 'currency', currency: 'USD' }).format(
      DEFAULT_COMPUTE_HOURLY_PRICE_USD,
    );
    expect(text).toContain(rate);
    expect(text).toContain('Cloud computer');
    expect(text).toContain('Each session, including connector tasks');
    expect(text).toContain('Default size. Models and storage billed separately.');
    expect(html).toContain('aria-expanded="false"');
    expect(text).toContain('How billing works');
    expect(html).toContain('tabular-nums');
    expect((html.match(/<p\b/g) ?? []).length).toBeLessThanOrEqual(1);
  });
});

test('expanded billing details explain reserved resources, concurrency, sleep and model exceptions', () => {
  const html = renderToStaticMarkup(
    <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>
      <ComputeBillingDetails defaultOpen />
    </NextIntlClientProvider>,
  );
  const text = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  for (const fact of [
    'including idle time',
    'Billed per second for reserved resources',
    '2 vCPU / 4 GB / 20 GB',
    '3 computers × 1 hour = 3 computer-hours',
    'Sleep stops compute charges',
    'Stored files can still incur storage charges',
    'ChatGPT subscription has no Kortix model-call charge',
    'applicable Kortix BYOK fee',
  ]) {
    expect(text).toContain(fact);
  }
  expect(text).toContain(
    new Intl.NumberFormat('en', { style: 'currency', currency: 'USD' }).format(
      DEFAULT_COMPUTE_HOURLY_PRICE_USD * 3,
    ),
  );
  expect(html).toContain('aria-expanded="true"');
});

function rateRowText(locale: string, messages: typeof en) {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale={locale} timeZone="UTC" messages={messages}>
      <ComputeBillingExplainer />
    </NextIntlClientProvider>,
  )
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ');
}

test.each(Object.entries({ de, es, fr, it, ja, pt, sr, zh }))(
  '%s billing copy renders without English fallbacks',
  (locale, messages) => {
    const text = rateRowText(locale, messages);
    const source = en.billing.pricing.computer;
    for (const english of [source.label, source.session, source.separate, source.details, 'running hour']) {
      expect(text).not.toContain(english);
    }
    expect(messages.billing.pricing.faq.computer.question).not.toBe(
      en.billing.pricing.faq.computer.question,
    );
  },
);

test('Serbian billing rate row stays in Cyrillic script', () => {
  expect(rateRowText('sr', sr).replace(/US\$/g, '')).not.toMatch(/[A-Za-z]/);
});
