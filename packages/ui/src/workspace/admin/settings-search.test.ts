import { describe, expect, test } from 'bun:test';

import { parseProjectAdminSection } from '../../customize/project-settings/project-admin-sections';

import {
  pageSearchInputs,
  SETTINGS_SEARCH_ENTRIES,
  searchSettings,
  settingsSearchHref,
  type SettingsSearchPage,
  type SettingsSearchSection,
} from './settings-search';

const base = '/workspaces/p1/admin';
const section = (key: string, label: string): SettingsSearchSection => ({ key, label, href: `${base}/${key}` });
const ALL: SettingsSearchSection[] = [
  section('general', 'General'),
  section('api-keys', 'API keys'),
  section('models', 'Models'),
  section('connectors', 'Connectors'),
  section('triggers', 'Triggers'),
  section('members', 'Members'),
];

const labels = (query: string, sections = ALL) => searchSettings(query, sections).map((r) => r.label);

describe('searchSettings', () => {
  test('an entry inside a section is found by its own label', () => {
    expect(labels('oauth')[0]).toBe('OAuth apps');
  });

  test('a section row outranks a same-named entry inside it', () => {
    expect(labels('models').slice(0, 2)).toEqual(['Models', 'Models']);
    expect(searchSettings('models', ALL)[0]?.entry).toBeUndefined();
  });

  test('a keyword finds an entry whose label does not contain it', () => {
    expect(labels('custom gateway')).toContain('Custom');
    expect(labels('2fa')).toEqual(['Require two-factor authentication']);
  });

  test('a query that only names a section does not list every entry inside it', () => {
    const shown = searchSettings('model', ALL).map((r) => r.label);
    // Only entries whose own label or keywords say "model" (the Models tab, Routing, …).
    for (const unrelated of ['Budget', 'Logs', 'Costs', 'Providers', 'Custom', 'ChatGPT subscription usage']) {
      expect(shown).not.toContain(unrelated);
    }
  });

  test('a word may name the section while another names the entry', () => {
    expect(labels('models routing')).toEqual(['Routing']);
  });

  test('every word must match', () => {
    expect(labels('oauth routing')).toEqual([]);
  });

  test('a section the caller cannot open hides its entries', () => {
    const withoutApiKeys = ALL.filter((s) => s.key !== 'api-keys');
    expect(labels('oauth', withoutApiKeys)).toEqual([]);
  });

  test('a tab entry carries its query onto the section link', () => {
    const routing = searchSettings('routing', ALL).find((r) => r.entry?.id === 'models-routing');
    expect(routing && settingsSearchHref(routing)).toBe(`${base}/models?tab=routing`);
    const chatgpt = searchSettings('chatgpt', ALL).find((r) => r.entry?.id === 'models-chatgpt-usage');
    expect(chatgpt && settingsSearchHref(chatgpt)).toBe(`${base}/models?tab=providers&provider=openai`);
  });

  test('every entry names a real section and has a unique id', () => {
    const ids = new Set<string>();
    for (const entry of SETTINGS_SEARCH_ENTRIES) {
      expect(parseProjectAdminSection(entry.section)).toBe(entry.section);
      expect(ids.has(entry.id)).toBe(false);
      ids.add(entry.id);
    }
  });
});

describe('pageSearchInputs (the Drill Rail)', () => {
  const PID = 'p1';
  const page = (key: string, label: string, tabs: [string, string, string?][]): SettingsSearchPage => ({
    key,
    label,
    href: `/workspaces/${PID}/settings/${key}`,
    tabs: tabs.map(([tab, tabLabel, searchLabel], index) => ({
      key: tab,
      label: tabLabel,
      ...(searchLabel ? { searchLabel } : {}),
      href: `/workspaces/${PID}/settings/${key}${index ? `?tab=${tab}` : ''}`,
    })),
  });
  const pages = [
    page('general', 'General', [['general', 'General'], ['branding', 'Branding']]),
    page('sandbox', 'Sandbox', [['sandbox', 'Sandbox'], ['drives', 'Folders', 'Drives']]),
    page('people', 'People', [['members', 'Members'], ['groups', 'Groups'], ['roles', 'Roles']]),
    page('security', 'Security', [['sign-in', 'Rules'], ['audit', 'Audit log']]),
  ];
  const { sections, entries } = pageSearchInputs(pages);
  const hrefOf = (query: string) => {
    const best = searchSettings(query, sections, entries)[0]!;
    return settingsSearchHref(best);
  };

  test('an old section name opens its page on its tab', () => {
    expect(hrefOf('Groups')).toBe(`/workspaces/${PID}/settings/people?tab=groups`);
    expect(hrefOf('Roles')).toBe(`/workspaces/${PID}/settings/people?tab=roles`);
    expect(hrefOf('Drives')).toBe(`/workspaces/${PID}/settings/sandbox?tab=drives`);
  });

  test('a page name opens the page', () => {
    expect(hrefOf('People')).toBe(`/workspaces/${PID}/settings/people`);
  });

  test("a setting inside a tab opens that tab; General's sign-in half is on Security", () => {
    expect(hrefOf('Product name')).toBe(`/workspaces/${PID}/settings/general?tab=branding`);
    expect(hrefOf('Idle timeout')).toBe(`/workspaces/${PID}/settings/security`);
  });

  test('a setting whose section the caller cannot open is not offered', () => {
    expect(searchSettings('OAuth apps', sections, entries)).toEqual([]);
  });
});

describe('pageSearchInputs: names that moved on the settings page', () => {
  const PID = 'p1';
  const page = (key: string, label: string, tabs: [string, string][]): SettingsSearchPage => ({
    key,
    label,
    href: `/workspaces/${PID}/settings/${key}`,
    tabs: tabs.map(([tab, tabLabel], index) => ({
      key: tab,
      label: tabLabel,
      href: `/workspaces/${PID}/settings/${key}${index ? `?tab=${tab}` : ''}`,
    })),
  });
  const pages = [
    page('appearance', 'Appearance', [['appearance', 'Appearance']]),
    page('general', 'General', [['general', 'Workspace'], ['branding', 'Branding']]),
    page('keys', 'API keys', [['api-keys', 'Keys'], ['oauth', 'OAuth apps']]),
    page('audit', 'Audit log', [['audit', 'Audit log']]),
  ];
  const { sections, entries } = pageSearchInputs(pages);
  const hrefOf = (query: string) => settingsSearchHref(searchSettings(query, sections, entries)[0]!);

  test('Danger zone and its rows open General', () => {
    expect(hrefOf('Danger zone')).toBe(`/workspaces/${PID}/settings/general`);
    expect(hrefOf('Delete workspace')).toBe(`/workspaces/${PID}/settings/general`);
  });

  test('Language opens Appearance', () => {
    expect(hrefOf('Language')).toBe(`/workspaces/${PID}/settings/appearance`);
  });

  test('OAuth apps open their API keys tab; Audit log its own page', () => {
    expect(hrefOf('OAuth')).toBe(`/workspaces/${PID}/settings/keys?tab=oauth`);
    // One result, not the tab and the entry both.
    expect(searchSettings('OAuth', sections, entries).map((r) => r.label)).toEqual(['OAuth apps']);
    expect(hrefOf('Audit')).toBe(`/workspaces/${PID}/settings/audit`);
  });
});
