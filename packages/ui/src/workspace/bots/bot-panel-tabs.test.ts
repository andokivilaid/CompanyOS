import { expect, test } from 'bun:test';

import { chatTargetTab, itemTab, knownTabs, NEW_TAB, START_TABS, withoutKeptReview, withoutTab, withTab } from './bot-panel-tabs';

const keys = (state: { tabs: readonly { key: string }[] }) => state.tabs.map((tab) => tab.key);
const start = { tabs: [{ key: 'artifacts' }, { key: 'apps' }, { key: 'tasks' }], active: 'artifacts' };
const plan = itemTab({ kind: 'artifact', id: 'a1', title: 'Plan' });

test('opening a tab adds it once, at the end, and shows it', () => {
  const opened = withTab(start, plan);
  expect(keys(opened)).toEqual(['artifacts', 'apps', 'tasks', 'artifact:a1']);
  expect(opened.active).toBe('artifact:a1');
  const again = withTab({ ...opened, active: 'apps' }, itemTab({ kind: 'artifact', id: 'a1', title: 'Plan, renamed' }));
  expect(keys(again)).toEqual(keys(opened));
  expect(again.tabs.at(-1)?.item?.title).toBe('Plan, renamed');
});

test('what the new-tab page opens takes its place; an open one is shown and the page goes', () => {
  const fresh = withTab(start, { key: NEW_TAB });
  expect(keys(withTab(fresh, { key: 'drive' }))).toEqual(['artifacts', 'apps', 'tasks', 'drive']);
  const back = withTab(fresh, { key: 'apps' });
  expect(keys(back)).toEqual(['artifacts', 'apps', 'tasks']);
  expect(back.active).toBe('apps');
  expect(withTab(fresh, { key: NEW_TAB }).tabs).toHaveLength(4);
});

test('closing the shown tab shows its neighbour; closing the last opens the new-tab page', () => {
  expect(withoutTab(start, 'artifacts').active).toBe('apps');
  expect(withoutTab({ ...start, active: 'tasks' }, 'tasks').active).toBe('apps');
  expect(withoutTab(start, 'tasks').active).toBe('artifacts');
  expect(withoutTab({ tabs: [{ key: 'apps' }], active: 'apps' }, 'apps')).toEqual({ tabs: [{ key: NEW_TAB }], active: NEW_TAB });
});

test('stored tabs this version does not know are dropped', () => {
  const saved = { tabs: [{ key: 'files' }, null, { key: 'drive' }, { key: 'drive' }, plan, { key: 'x', item: { kind: 'space', title: 'X' } }], active: 'files' };
  expect(keys(knownTabs(saved))).toEqual(['drive', 'artifact:a1']);
  expect(knownTabs(saved).active).toBe('drive');
  for (const broken of [undefined, null, {}, { tabs: 'review' }, { tabs: [] }]) expect(knownTabs(broken)).toEqual(START_TABS);
});

test('what the chat opens becomes the tab the panel would open for it', () => {
  const id = (url: string) => (url.endsWith('/a1') ? 'a1' : null);
  expect(chatTargetTab({ kind: 'artifact', url: '/artifacts/a1' }, id, 'Artifact').key).toBe(plan.key);
  expect(chatTargetTab({ kind: 'artifact', url: 'https://example.test/p' }, id, 'Artifact').item).toMatchObject({ url: 'https://example.test/p' });
  expect(chatTargetTab({ kind: 'file', path: '/Agents/ledger/notes.md' }, id, '').item?.title).toBe('notes.md');
  expect(chatTargetTab({ kind: 'session', sessionId: 's1', title: 'Audit' }, id, '').key).toBe('session:s1');
  // A session's terminal and browser are tabs of their own, kept over a reload.
  const tools = (['terminal', 'browser'] as const).map((view) => chatTargetTab({ kind: 'session', sessionId: 's1', title: 'Audit', view }, id, ''));
  expect(tools.map((tab) => tab.key)).toEqual(['terminal:s1', 'browser:s1']);
  expect(keys(knownTabs({ tabs: tools, active: 'browser:s1' }))).toEqual(['terminal:s1', 'browser:s1']);
});

test('Review opens from the header: no panel starts with it, and one kept before that loses it once', () => {
  expect(START_TABS.tabs.map((tab) => tab.key)).toEqual(['artifacts', 'apps', 'tasks']);
  const kept = { agents: { 'p:b': { tabs: [{ key: 'artifacts' }, { key: 'review' }, { key: 'skills' }], active: 'review' } } };
  expect(withoutKeptReview(kept)).toEqual({ agents: { 'p:b': { tabs: [{ key: 'artifacts' }, { key: 'skills' }], active: 'skills' } } });
});
