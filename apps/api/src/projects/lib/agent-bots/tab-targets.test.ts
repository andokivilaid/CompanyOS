import { expect, test } from 'bun:test';
import type { BotTab } from '@kortix/api-contract';
import { resolvedTabs, type TabAccess } from './tab-targets';

const tab = (kind: BotTab['kind'], ref: string): BotTab => ({ id: kind, title: 'Audit', kind, ref });
const access = (visible: readonly string[] | null) =>
  ({ sessions: async () => visible && (async (ids: readonly string[]) => new Set(ids.filter((id) => visible.includes(id)))) }) as unknown as TabAccess;

test('a session, its terminal and its browser are kept by the id of a session the caller may open', async () => {
  const kinds = ['session', 'terminal', 'browser'] as const;
  const named = [tab('session', 's1'), tab('terminal', '/workspaces/p1/sessions/s1'), tab('browser', 'https://app.example.test/workspaces/p1/sessions/s1?m=2')];
  expect(await resolvedTabs('p1', named, [], access(['s1']))).toEqual(kinds.map((kind) => tab(kind, 's1')));
  for (const kind of kinds) {
    // Hidden, missing, or a credential that reads no sessions: one answer.
    for (const visible of [['s2'], null]) await expect(resolvedTabs('p1', [tab(kind, 's1')], [], access(visible))).rejects.toMatchObject({ code: 'bot_invalid' });
    // One the page already keeps stays, also for a caller who may not open it.
    expect(await resolvedTabs('p1', [tab(kind, 's1')], [tab(kind, 's1')], access([]))).toEqual([tab(kind, 's1')]);
  }
});
