import { describe, expect, test } from 'bun:test';
import { BOT_TAB_PAGES, BotTabsInputSchema, SPACE_TABS_MAX } from '../index';

const ok = (tabs: unknown[]) => BotTabsInputSchema.safeParse({ tabs }).success;

describe('BotTabsInputSchema', () => {
  test('every kind is accepted with its ref', () => {
    expect(
      ok([
        { id: 'plan', title: 'Plan', kind: 'artifact', ref: '7c1d3f0e-2b4a-4c55-9e1f-0a1b2c3d4e5f' },
        { id: 'crm', title: 'CRM', kind: 'app', ref: 'crm' },
        { id: 'launch', title: 'Launch', kind: 'goal', ref: 'goal_1' },
        // One session is three targets: its chat, its shell and its preview browser.
        ...['session', 'terminal', 'browser'].map((kind) => ({ id: kind, title: 'Audit', kind, ref: 'session_1' })),
        ...BOT_TAB_PAGES.map((page) => ({ id: page, title: page, kind: 'page', ref: page })),
      ]),
    ).toBe(true);
  });

  test('a Space kind, Chat, or a missing ref is refused', () => {
    for (const kind of ['chat', 'file', 'folder', 'link']) expect(ok([{ id: 'a', title: 'A', kind, ref: '/x' }])).toBe(false);
    for (const kind of ['artifact', 'app', 'goal', 'session', 'terminal', 'browser', 'page']) expect(ok([{ id: 'a', title: 'A', kind }])).toBe(false);
  });

  test('a page tab names a page the Agent page knows', () => {
    expect(ok([{ id: 'a', title: 'A', kind: 'page', ref: 'billing' }])).toBe(false);
  });

  test('at most 20 tabs, titles 1 to 60 characters, unique ids and targets, no unknown keys', () => {
    const many = Array.from({ length: SPACE_TABS_MAX + 1 }, (_, i) => ({ id: `t${i}`, title: `T${i}`, kind: 'app', ref: `app-${i}` }));
    expect(ok(many.slice(0, SPACE_TABS_MAX))).toBe(true);
    expect(ok(many)).toBe(false);
    expect(ok([{ id: 'a', title: '   ', kind: 'app', ref: 'crm' }])).toBe(false);
    expect(ok([{ id: 'a', title: 'x'.repeat(61), kind: 'app', ref: 'crm' }])).toBe(false);
    expect(ok([{ id: 'a b', title: 'A', kind: 'app', ref: 'crm' }])).toBe(false);
    expect(ok([{ id: 'a', title: 'A', kind: 'app', ref: 'crm' }, { id: 'a', title: 'B', kind: 'app', ref: 'erp' }])).toBe(false);
    expect(ok([{ id: 'a', title: 'A', kind: 'app', ref: 'crm' }, { id: 'b', title: 'B', kind: 'app', ref: 'crm' }])).toBe(false);
    expect(ok([{ id: 'a', title: 'A', kind: 'app', ref: 'crm', href: '/x' }])).toBe(false);
  });
});
