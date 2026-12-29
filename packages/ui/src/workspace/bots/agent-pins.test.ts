import { describe, expect, test } from 'bun:test';

import { browserTabsToStored, pinOf, pinTab } from './agent-pins';
import { itemTab } from './bot-panel-tabs';

/** The server's tab id rule (`TabIdSchema` in @kortix/api-contract). */
const TAB_ID = /^[A-Za-z0-9_-]{1,64}$/;

describe('browserTabsToStored (the one-time move of browser-kept tabs onto the Agent)', () => {
  test('keeps each known tab once, in order, as a list the server accepts', () => {
    const raw = JSON.stringify([
      { kind: 'artifact', id: 'a1', label: 'Plan', href: '/w/p1/artifacts/a1' },
      { kind: 'page', id: 'drive', label: 'Drive', href: '/w/p1/drive' },
      { kind: 'artifact', id: 'a1', label: 'Plan again', href: '/w/p1/artifacts/a1' },
      { kind: 'goal', id: 'g1', label: '  ', href: '/w/p1/goals/g1' },
    ]);
    const stored = browserTabsToStored(raw);
    expect(stored).toEqual([
      { id: 'artifact-a1', title: 'Plan', kind: 'artifact', ref: 'a1' },
      { id: 'page-drive', title: 'Drive', kind: 'page', ref: 'drive' },
      { id: 'goal-g1', title: 'g1', kind: 'goal', ref: 'g1' },
    ]);
    expect(stored.every((tab) => TAB_ID.test(tab.id))).toBe(true);
  });

  test('drops unknown kinds and pages and caps the list at 20; a value it cannot read moves nothing', () => {
    const many = Array.from({ length: 25 }, (_, i) => ({ kind: 'goal', id: `g${i}`, label: `Goal ${i}`, href: '' }));
    const raw = JSON.stringify([{ kind: 'link', id: 'x', label: 'X', href: '' }, { kind: 'page', id: 'settings', label: 'S', href: '' }, ...many]);
    const stored = browserTabsToStored(raw);
    expect(stored).toHaveLength(20);
    expect(stored[0]).toEqual({ id: 'goal-g0', title: 'Goal 0', kind: 'goal', ref: 'g0' });
    expect(new Set(stored.map((tab) => tab.id)).size).toBe(20);
    expect(browserTabsToStored('not json')).toEqual([]);
    expect(browserTabsToStored('{"kind":"goal"}')).toEqual([]);
  });
});

test('a session, its terminal and its browser are three pins, each opening its own tab again', () => {
  for (const kind of ['session', 'terminal', 'browser'] as const) {
    const tab = itemTab({ kind, id: 's1', title: 'Audit' });
    const pin = pinOf(tab, String);
    expect(pin).toEqual({ kind, id: 's1', label: 'Audit' });
    expect(pinTab(pin!)).toEqual(tab);
  }
  // The Terminal and Browser sections follow the chat's sessions: they name nothing to keep.
  for (const key of ['terminal', 'browser']) expect(pinOf({ key }, String)).toBeNull();
});
