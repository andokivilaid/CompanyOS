import { describe, expect, test } from 'bun:test';

import { agentChatResults } from './palette-match';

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
