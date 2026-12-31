import { expect, test } from 'bun:test';
import {
  groupInboxItems, inboxFilterOptions, inboxItems, inboxNeedsYou, type InboxRowLike, matchesInboxFilters, mergeInboxRows, needsOlderInboxPage, NO_INBOX_FILTERS, sortInboxItems,
} from './notification-inbox';

const now = new Date(2026, 11, 25, 15);
let next = 0;
const row = (over: Partial<InboxRowLike> & { hoursAgo?: number }): InboxRowLike => {
  const { hoursAgo = 1, ...rest } = over;
  return {
    id: `n${next++}`, kind: 'turn_done', project_id: 'p1', project_name: 'Website', session_id: null, trigger_slug: null, read: true,
    created_at: new Date(now.getTime() - hoursAgo * 3_600_000).toISOString(), ...rest,
  };
};
const kinds = (rows: InboxRowLike[]) => inboxItems(rows).map((item) => [item.lead.kind, item.status, item.rows.length]);

test('a session is one item: the open question leads, older updates fold under it', () => {
  expect(kinds([
    row({ session_id: 's1', kind: 'turn_done' }),
    row({ session_id: 's1', kind: 'question', hoursAgo: 2 }),
    row({ session_id: 's2', kind: 'turn_done', hoursAgo: 3 }),
  ])).toEqual([['question', 'needs_you', 2], ['turn_done', 'updates', 1]]);
});

test('an answered question and a failure the session moved past no longer wait', () => {
  expect(kinds([row({ session_id: 's1' }), row({ session_id: 's1', kind: 'question', resolved: true, hoursAgo: 2 })])).toEqual([['turn_done', 'updates', 2]]);
  expect(kinds([row({ session_id: 's1' }), row({ session_id: 's1', kind: 'turn_error', hoursAgo: 2 })])).toEqual([['turn_done', 'updates', 2]]);
  expect(kinds([row({ session_id: 's1', kind: 'turn_error' })])).toEqual([['turn_error', 'needs_you', 1]]);
});

test('a trigger that works again no longer waits; alerts about nothing in common never fold', () => {
  expect(kinds([row({ kind: 'automation_recovered', trigger_slug: 'nightly' }), row({ kind: 'automation_failed', trigger_slug: 'nightly', hoursAgo: 2 })]))
    .toEqual([['automation_recovered', 'updates', 2]]);
  expect(inboxItems([row({ kind: 'automation_failed', trigger_slug: 'nightly' }), row({ kind: 'automation_failed', trigger_slug: 'nightly', project_id: 'p2' })])).toHaveLength(2);
  expect(inboxItems([row({ kind: 'channel_failed' }), row({ kind: 'channel_failed' })])).toHaveLength(2);
});

test('a session is unread while any of its updates is', () => {
  expect(inboxItems([row({ session_id: 's1' }), row({ session_id: 's1', read: false })])[0]!.unread).toBe(true);
});

test('the bell waits on you only while something open is unread', () => {
  expect(inboxNeedsYou([row({ kind: 'question', read: false })])).toBe(true);
  expect(inboxNeedsYou([row({ kind: 'question', read: true })])).toBe(false);
  expect(inboxNeedsYou([row({ kind: 'question', read: false, resolved: true })])).toBe(false);
  expect(inboxNeedsYou([row({ read: false })])).toBe(false);
});

test('each filter narrows alone, and two filters must both hold', () => {
  const items = inboxItems([
    row({ kind: 'question', read: false }),
    row({ kind: 'turn_done', project_id: 'p2', hoursAgo: 24 }),
    row({ kind: 'automation_failed', project_id: 'p2', hoursAgo: 24 * 9 }),
  ]);
  const kept = (over: Partial<typeof NO_INBOX_FILTERS>) =>
    items.filter((item) => matchesInboxFilters(item, { ...NO_INBOX_FILTERS, ...over }, now)).map((item) => item.lead.kind);
  expect(kept({})).toHaveLength(3);
  expect(kept({ status: ['needs_you'] })).toEqual(['question', 'automation_failed']);
  expect(kept({ types: ['finished', 'question'] })).toEqual(['question', 'turn_done']);
  expect(kept({ state: ['unread'] })).toEqual(['question']);
  expect(kept({ projects: ['p2'] })).toEqual(['turn_done', 'automation_failed']);
  expect(kept({ since: { preset: 'yesterday' } })).toEqual(['turn_done']);
  expect(kept({ projects: ['p2'], since: { preset: 'week' } })).toEqual(['turn_done']);
  expect(kept({ projects: ['p1'], types: ['finished'] })).toEqual([]);
});

test('sort and groups', () => {
  const items = inboxItems([row({ id: 'a' }), row({ id: 'b', kind: 'question', hoursAgo: 2, project_id: 'p2', project_name: 'Shop' }), row({ id: 'c', read: false, hoursAgo: 3 })]);
  const ids = (list: typeof items) => list.map((item) => item.lead.id).join('');
  expect(ids(sortInboxItems(items, 'newest'))).toBe('abc');
  expect(ids(sortInboxItems(items, 'oldest'))).toBe('cba');
  expect(ids(sortInboxItems(items, 'unread'))).toBe('cab');
  expect(groupInboxItems(items, 'status').map((group) => [group.key, ids(group.items)])).toEqual([['needs_you', 'b'], ['updates', 'ac']]);
  expect(groupInboxItems(items, 'workspace').map((group) => [group.name, ids(group.items)])).toEqual([['Website', 'ac'], ['Shop', 'b']]);
  expect(groupInboxItems(items, 'none')).toHaveLength(1);
  expect(inboxFilterOptions(items).projects.get('p1')).toEqual({ name: 'Website', count: 2 });
});

test('a filtered list reads on until it has enough matches or is past the days it keeps', () => {
  const ask = (over: Partial<Parameters<typeof needsOlderInboxPage>[0]>) =>
    needsOlderInboxPage({ oldest: row({ hoursAgo: 48 }), matches: 0, filters: NO_INBOX_FILTERS, order: 'newest', now, ...over });
  expect(ask({})).toBe(false);
  expect(ask({ filters: { ...NO_INBOX_FILTERS, types: ['shared'] } })).toBe(true);
  expect(ask({ filters: { ...NO_INBOX_FILTERS, types: ['shared'] }, matches: 30 })).toBe(false);
  expect(ask({ filters: { ...NO_INBOX_FILTERS, since: { preset: 'today' } } })).toBe(false);
  expect(ask({ filters: { ...NO_INBOX_FILTERS, since: { preset: 'older' } } })).toBe(true);
  expect(ask({ order: 'oldest', matches: 500 })).toBe(true);
  expect(ask({ oldest: undefined, order: 'oldest' })).toBe(false);
});

test('the live page stands over the older pages, each row once', () => {
  const [a, b, c] = [row({}), row({}), row({})];
  const staleB = { ...b, read: false };
  expect(mergeInboxRows([a, b], [{ notifications: [staleB, c] }])).toEqual([a, b, c]);
  expect(mergeInboxRows(undefined, undefined)).toEqual([]);
});
