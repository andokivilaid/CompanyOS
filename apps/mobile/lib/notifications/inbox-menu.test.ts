import { expect, test } from 'bun:test';
import { inboxFilterOptions, inboxItems, type InboxRowLike } from '@kortix/shared/notification-inbox';

import { DEFAULT_INBOX_VIEW, inboxFacets, pickInboxChoice, sinceLabel } from './inbox-menu';

const row = (id: string, over: Partial<InboxRowLike> = {}): InboxRowLike => ({
  id, kind: 'turn_done', project_id: 'p1', project_name: 'Website', session_id: id, trigger_slug: null, read: true, created_at: '2026-12-20T10:00:00Z', ...over,
});
const options = inboxFilterOptions(inboxItems([row('a'), row('b', { kind: 'question', read: false }), row('c', { project_id: 'p2', project_name: 'Finance' })]));
const facet = (key: string, view = DEFAULT_INBOX_VIEW, from = options) => inboxFacets(view, from).find((one) => one.key === key);

test('a filter lists only what the rows hold, with counts', () => {
  expect(facet('types')!.choices.map((c) => [c.label, c.count])).toEqual([['Question', 1], ['Finished', 2]]);
  expect(facet('projects')!.choices.map((c) => c.label)).toEqual(['Finance', 'Website']);
  expect(facet('status')!.summary).toBeNull();
});

test('a filter with one choice is hidden, unless it is on', () => {
  const single = inboxFilterOptions(inboxItems([row('a')]));
  expect(facet('projects', DEFAULT_INBOX_VIEW, single)).toBeUndefined();
  const on = pickInboxChoice(DEFAULT_INBOX_VIEW, 'projects', 'gone');
  expect(facet('projects', on, single)!.choices.find((c) => c.value === 'gone')!.checked).toBe(true);
});

test('a filter choice toggles, several add up, a sort replaces', () => {
  let view = pickInboxChoice(DEFAULT_INBOX_VIEW, 'types', 'question');
  expect(facet('types', view)!.summary).toBe('Question');
  view = pickInboxChoice(view, 'types', 'finished');
  expect(facet('types', view)!.summary).toBe('2');
  view = pickInboxChoice(view, 'types', 'question');
  expect(view.filters.types).toEqual(['finished']);
  expect(pickInboxChoice(view, 'sort', 'oldest')).toEqual({ ...view, order: 'oldest' });
});

test('since: a second tap clears it, Custom waits for the calendar', () => {
  const on = pickInboxChoice(DEFAULT_INBOX_VIEW, 'since', 'yesterday');
  expect(facet('since', on)!.summary).toBe('Yesterday');
  expect(pickInboxChoice(on, 'since', 'yesterday').filters.since).toBeNull();
  expect(pickInboxChoice(on, 'since', 'custom')).toBe(on);
  const from = new Date(2026, 11, 3);
  expect(sinceLabel({ preset: 'custom', from, to: from })).toBe(sinceLabel({ preset: 'custom', from }));
  expect(sinceLabel({ preset: 'custom', from, to: new Date(2026, 11, 9) })).toContain('–');
});
