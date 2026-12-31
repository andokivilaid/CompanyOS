import { describe, expect, test } from 'bun:test';

import { buildHomeSuggestions, MAX_HOME_SUGGESTIONS } from './home-suggestions';

const gmail = { slug: 'gmail', name: 'Gmail', status: 'active', iconUrl: 'https://example.test/gmail.svg' };
const calendar = { slug: 'googlecalendar', name: 'Google Calendar', status: 'active', iconUrl: null };

describe('buildHomeSuggestions', () => {
  test('no connector gives no rows: never a default prompt', () => {
    expect(buildHomeSuggestions({ connectors: [] })).toEqual([]);
    expect(buildHomeSuggestions({ connectors: undefined, seed: 3 })).toEqual([]);
  });

  test('one row per connector, with its logo', () => {
    const rows = buildHomeSuggestions({ connectors: [gmail, calendar] });
    expect(rows.map((r) => r.id)).toEqual(['connector:gmail', 'connector:googlecalendar']);
    expect(rows[0].iconUrl).toBe('https://example.test/gmail.svg');
    expect(rows[0].title).toBe('Summarize my unread emails');
  });

  test('skips inactive connectors, unknown connectors and duplicate templates', () => {
    const rows = buildHomeSuggestions({
      connectors: [
        { ...gmail, status: 'needs_auth' },
        { slug: 'acme-internal', name: 'Acme Internal', status: 'active' },
        calendar,
        { slug: 'calendar-2', name: 'Team calendar', status: 'active' },
      ],
    });
    expect(rows.map((r) => r.id)).toEqual(['connector:googlecalendar']);
  });

  test('never more than the maximum', () => {
    const many = ['gmail', 'slack', 'github', 'linear', 'notion', 'figma'].map((slug) => ({
      slug,
      name: slug,
      status: 'active',
    }));
    const rows = buildHomeSuggestions({ connectors: many });
    expect(rows).toHaveLength(MAX_HOME_SUGGESTIONS);
  });
});

describe('buildHomeSuggestions with a seed', () => {
  const many = ['gmail', 'slack', 'github', 'linear', 'notion', 'figma'].map((slug) => ({
    slug,
    name: slug,
    status: 'active',
  }));
  const ids = (seed: number) =>
    buildHomeSuggestions({ connectors: many, seed }).map((r) => r.id);

  test('the same seed gives the same rows', () => {
    expect(ids(7)).toEqual(ids(7));
  });

  test('different seeds give different rows', () => {
    const connectorSets = new Set(Array.from({ length: 20 }, (_, seed) => ids(seed).join(',')));
    expect(connectorSets.size).toBeGreaterThan(1);
  });

  test('every seed: at most the maximum, no duplicates', () => {
    for (let seed = 0; seed < 200; seed += 1) {
      expect(ids(seed)).toHaveLength(MAX_HOME_SUGGESTIONS);
      expect(new Set(ids(seed)).size).toBe(MAX_HOME_SUGGESTIONS);
    }
  });
});
