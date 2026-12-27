import { describe, expect, test } from 'bun:test';
import { NextIntlClientProvider } from 'next-intl';
import { renderToStaticMarkup } from 'react-dom/server';
import de from '../../../../translations/de.json';

import { homeCatalog } from '@/i18n/home-catalog';

const { SandBandHero } = await import('./sand-band-hero');

// The four trait labels the hero used to render above the headline
// (KRTX-4560: removed on request, no replacement).
const TRAIT_LABELS = ['Open Source', 'Extensible', 'Multiplayer', 'Sovereign'];

describe('SandBandHero characterization', () => {
  test('renders the headline and subcopy without a trait block', () => {
    const html = renderToStaticMarkup(
      <NextIntlClientProvider locale="en" messages={homeCatalog()} timeZone="UTC">
        <SandBandHero />
      </NextIntlClientProvider>,
    );
    expect(html).toContain('id="hero"');
    expect(html).toContain('The CompanyOS');
    expect(html).toContain(
      'The operating system for the AI-native company. Connect every data source, orchestrate agents, and keep their skills, memory and connectors in one place, shared across your whole team. Open source, any model (BYOK), managed in our cloud or self-hosted on your infra.',
    );
  });

  test('renders the German hero for German visitors', () => {
    const html = renderToStaticMarkup(
      <NextIntlClientProvider locale="de" messages={de} timeZone="UTC">
        <SandBandHero />
      </NextIntlClientProvider>,
    );
    expect(html).toContain('Das Betriebssystem für KI-native Unternehmen.');
    expect(html).not.toContain('The operating system for the AI-native company.');
  });

  test('the removed trait labels and their icon list are gone', () => {
    const html = renderToStaticMarkup(<SandBandHero />);
    for (const label of TRAIT_LABELS) {
      expect(html).not.toContain(label);
    }
  });

  test('the hero keeps its CTAs and the band with the session window', () => {
    const html = renderToStaticMarkup(<SandBandHero />);
    expect(html).toContain('Book a working session');
    expect(html).toContain('type="email"');
    expect(html).toContain('Get started');
    expect(html).toContain('id="demo"');
  });

  test('the hero offers the coding-agent setup as a second way in (KRTX-5433)', () => {
    const html = renderToStaticMarkup(<SandBandHero />);
    expect(html).toContain('Set up with your coding agent');
    // The setup link follows self-serve signup.
    expect(html.indexOf('Get started')).toBeLessThan(html.indexOf('Set up with your coding agent'));
  });
});
