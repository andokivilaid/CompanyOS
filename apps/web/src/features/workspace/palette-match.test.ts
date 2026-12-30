import { describe, expect, test } from 'bun:test';

import { agentChatResults, agentSettingResults, correctQuery, namesAgents } from './palette-match';

const bot = (bot_id: string, name: string, description = '', archived_at: string | null = null) => ({ bot_id, name, description, archived_at });
const BOTS = [
  bot('scout', 'Scout', 'Finds leads and writes to ledger'),
  bot('ledger', 'Ledger', 'Keeps the books'),
  bot('old', 'Old ledger', '', '2026-01-01T00:00:00Z'),
];
const find = (query: string, bots = BOTS) => agentChatResults(bots, query, 'Agenten').map((entry) => entry.bot_id);

describe('agentChatResults', () => {
  test('a name match leads, then what an agent is for; an archived agent never shows', () => {
    expect(find('ledger')).toEqual(['ledger', 'scout']);
  });

  test('the word for agents lists every one, in either language', () => {
    const many = Array.from({ length: 12 }, (_, i) => bot(`a${i}`, `Worker ${i}`));
    expect(find('agents', many)).toHaveLength(12);
    expect(find('agenten', many)).toHaveLength(12);
    expect(find('worker', many)).toHaveLength(8);
  });

  test('no query, no rows', () => {
    expect(find('  ')).toEqual([]);
  });
});

describe('agentSettingResults', () => {
  const SETTINGS = [
    { id: 'review', label: 'Auto review', keywords: 'auto review approve', builtin: true },
    { id: 'triggers', label: 'Triggers', keywords: 'triggers schedule cron' },
  ];
  const rows = (query: string, current: string | null = null) =>
    agentSettingResults(BOTS, SETTINGS, query, current).map(({ bot, setting }) => `${setting.id}:${bot.bot_id}`);

  test('a setting by name lists it for every live agent, the open one first', () => {
    expect(rows('auto review')).toEqual(['review:scout', 'review:ledger']);
    expect(rows('autoreview')).toEqual([]);
    expect(rows('trigg', 'ledger')).toEqual(['triggers:ledger', 'triggers:scout']);
  });

  test('the other words name the agent, in any order', () => {
    expect(rows('ledger cron')).toEqual(['triggers:ledger']);
    expect(rows('triggers scout')).toEqual(['triggers:scout']);
  });

  test('an agent name alone, or two letters, adds no settings rows', () => {
    expect(rows('ledger')).toEqual([]);
    expect(rows('tr')).toEqual([]);
  });

  test('My Kortix lists only the settings its page has', () => {
    const mine = [{ ...bot('mykortix', 'My Kortix'), builtin: true }];
    expect(agentSettingResults(mine, SETTINGS, 'triggers')).toEqual([]);
    expect(agentSettingResults(mine, SETTINGS, 'review')).toHaveLength(1);
  });

  test('at most eight', () => {
    const many = Array.from({ length: 12 }, (_, i) => bot(`a${i}`, `Worker ${i}`));
    expect(agentSettingResults(many, SETTINGS, 'review')).toHaveLength(8);
  });
});

describe('namesAgents', () => {
  test('an agent name or the word for agents, never a word from what an agent is for', () => {
    expect(namesAgents(BOTS, 'scout', 'Agenten')).toBe(true);
    expect(namesAgents(BOTS, 'agenten', 'Agenten')).toBe(true);
    expect(namesAgents(BOTS, 'books', 'Agenten')).toBe(false);
    expect(namesAgents(BOTS, '', 'Agenten')).toBe(false);
  });
});

describe('correctQuery', () => {
  const TEXTS = ['Triggers schedule cron', 'Review approvals', 'Connectors mcp', 'Settings', 'Auto review', 'Open Session'];
  const fix = (query: string) => correctQuery(query, TEXTS);

  test('puts a missing, a wrong and a swapped letter right', () => {
    expect(fix('triger')).toBe('trigger');
    expect(fix('connecter')).toBe('connector');
    expect(fix('reveiw')).toBe('review');
    expect(fix('setings')).toBe('settings');
    expect(fix('sesion')).toBe('session');
  });

  test('splits two words typed as one, and keeps the words that match', () => {
    expect(fix('autoreview')).toBe('auto review');
    expect(fix('open sesion')).toBe('open session');
  });

  test('leaves a match, a short word and an unknown word alone', () => {
    expect(fix('trig')).toBeNull();
    expect(fix('mpc')).toBeNull();
    expect(fix('pricing')).toBeNull();
    expect(fix('zriggers')).toBeNull();
    expect(fix('')).toBeNull();
  });
});
