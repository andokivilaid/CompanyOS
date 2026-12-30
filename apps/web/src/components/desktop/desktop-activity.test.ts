import { expect, test } from 'bun:test';

import { desktopActivity } from './desktop-activity';

const bot = (bot_id: string, status: 'idle' | 'working', at?: string) =>
  ({ bot_id, name: bot_id, status, last_message: at ? { at } : null }) as never;

test('the latest agents first; an agent with no chat is not listed', () => {
  const activity = desktopActivity('p1', [bot('old', 'working', '2026-01-01T00:00:00Z'), bot('new', 'idle', '2026-02-01T00:00:00Z'), bot('quiet', 'idle')], []);
  expect(activity.agents.map((row) => row.label)).toEqual(['new', 'old']);
  expect(activity.working.map((row) => row.label)).toEqual(['old']);
});
