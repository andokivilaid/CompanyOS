import { expect, test } from 'bun:test';
import type { SessionAsk } from '@kortix/sdk';
import { askRow, changesOlderThan, filterCount, filterOptions, groupRows, itemRow, matchesRow, NO_FILTERS, orderRows, requestRow, type ReviewFilters } from './review-rows';
import type { ReviewItem } from './types';

const item = (id: string, over: Partial<ReviewItem> = {}) =>
  ({ id, kind: 'change', title: id, status: 'needs_you', risk: 'low', agent: 'pilot', createdAt: '2026-03-01T00:00:00Z', detail: { advanced: {} }, ...over }) as unknown as ReviewItem;
const ask = { id: 'question:q', kind: 'question', title: 'Which one?', session_id: 'child', surface_session_id: 's1', session_title: 'Plan', request_id: 'q', asked_at: '2026-03-04T00:00:00Z', expires_at: null } as SessionAsk;
const label = (id: string) => (id === 's1' ? 'Plan' : undefined);

test('every kind sorts in one list by when it was asked', () => {
  const rows = [
    itemRow(item('cr:a'), label),
    itemRow(item('cr:b', { createdAt: '2026-03-03T00:00:00Z', risk: 'high' }), label),
    askRow(ask, label),
    requestRow({ id: 'request:r', title: 'Access', agent: null, askedAt: '2026-03-02T00:00:00Z' }),
  ];
  const ids = (order: Parameters<typeof orderRows>[1]) => orderRows(rows, order).map((row) => row.id);
  expect(ids('newest')).toEqual(['question:q', 'cr:b', 'request:r', 'cr:a']);
  expect(ids('oldest')).toEqual(['cr:a', 'request:r', 'cr:b', 'question:q']);
  expect(ids('highest')[0]).toBe('cr:b');
});

test('groups hold a session under the one the person opens, and name what has none last', () => {
  const rows = [itemRow(item('cr:none'), label), itemRow(item('cr:s1', { sessionId: 's1' }), label), askRow(ask, label)];
  const groups = groupRows(rows, 'session')!;
  expect(groups.map((g) => [g.key, g.rows.length])).toEqual([['s1', 2], [null, 1]]);
  const options = filterOptions(rows);
  expect([...options.agents]).toEqual([['pilot', 2]]);
  expect([...options.sessions]).toEqual([['s1', { title: 'Plan', count: 2 }]]);
});

test('old changes: only open changes past the age', () => {
  const now = Date.parse('2026-03-20T00:00:00Z');
  const rows = [
    itemRow(item('cr:old'), label),
    itemRow(item('cr:new', { createdAt: '2026-03-15T00:00:00Z' }), label),
    itemRow(item('rv-output', { kind: 'output' } as Partial<ReviewItem>), label),
    askRow(ask, label),
  ];
  expect(changesOlderThan(rows, 14, now).map((row) => row.id)).toEqual(['cr:old']);
});

test('values in one filter widen the list, and two filters narrow each other', () => {
  const rows = [
    itemRow(item('cr:quick', { createdBy: 'ann' }), label),
    itemRow(item('cr:risky', { risk: 'high', agent: 'finance', createdBy: 'bo' }), label),
    itemRow(item('rv-output', { kind: 'output', agent: 'finance', createdBy: 'ann' } as Partial<ReviewItem>), label),
    askRow(ask, label),
  ];
  const ids = (f: Partial<ReviewFilters>) => rows.filter((row) => matchesRow(row, { query: '', ...NO_FILTERS, ...f })).map((row) => row.id);
  expect(ids({})).toHaveLength(4);
  expect(ids({ types: ['quick', 'question'] })).toEqual(['cr:quick', 'question:q']);
  expect(ids({ agents: ['pilot', 'finance'] })).toHaveLength(3);
  // An ask names no person: it never matches one.
  expect(ids({ people: ['ann'] })).toEqual(['cr:quick', 'rv-output']);
  expect(ids({ people: ['ann'], agents: ['finance'] })).toEqual(['rv-output']);
  expect(ids({ since: { preset: 'custom', from: new Date(2026, 2, 4), to: new Date(2026, 2, 5) } })).toEqual(['question:q']);
  expect(filterCount({ ...NO_FILTERS, types: ['quick', 'question'], since: { preset: 'today' } })).toBe(3);
});
