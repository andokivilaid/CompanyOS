import type { ApiReviewItem, NeedsYouItem } from '@kortix/sdk';
import { expect, test } from 'bun:test';

import { listedAgents, reviewMatches, reviewOrder, reviewRows, rowGroup, toggleAgent, type PanelReviewRow, type ReviewPanelView } from './review-panel-view';

const iso = (day: number) => new Date(2026, 11, day, 12).toISOString();
const item = (id: string, status: ApiReviewItem['status'], day: number, over: Partial<ApiReviewItem> = {}, updated = day) =>
  ({ review_item_id: id, kind: 'change', title: `Change ${id}`, status, risk: 'low', detail: { number: day }, metadata: {}, created_at: iso(day), updated_at: iso(updated), ...over }) as ApiReviewItem;
const ask = (id: string, kind: NeedsYouItem['kind'], href: string, over: Partial<NeedsYouItem> = {}) =>
  ({ id, kind, title: id, detail: null, agent_name: 'ops', bot_id: 'ops', session_id: 's1', created_at: iso(4), resolved_at: null, href, ...over }) as NeedsYouItem;
const files = (files_changed: number, number: number) => ({ detail: { number, files_changed } });
const ROWS = reviewRows([item('merged', 'approved', 5, files(2, 5)), item('old', 'needs_you', 1, files(9, 1), 8), item('new', 'needs_you', 3)], []);
const ids = (rows: PanelReviewRow[]) => rows.map((row) => row.id);

test('what waits on the person and the reviews are one list, each thing once', () => {
  const rows = reviewRows(
    [item('cr:7', 'needs_you', 1, files(3, 7)), item('call:9', 'waiting', 2, { kind: 'approval' }), item('done', 'rejected', 2, { kind: 'output' })],
    [ask('cr:7', 'change_request', '/review?id=cr%3A7'), ask('ask:question:1', 'question', '/sessions/s1'), ask('review:u1', 'review', '/review?id=u1', { review_kind: 'output' })],
  );
  expect(rows.map((row) => [row.id, row.kind, rowGroup(row), row.number])).toEqual([
    ['cr:7', 'change', 'needs_you', 7],
    ['ask:question:1', 'question', 'needs_you', null],
    ['u1', 'output', 'needs_you', null],
    ['call:9', 'approval', 'waiting', 2],
    ['done', 'output', 'done', 2],
  ]);
});

test('each order runs both ways, and a row with no file count is last in both', () => {
  expect(ids(reviewOrder(ROWS))).toEqual(['merged', 'new', 'old']);
  expect(ids(reviewOrder(ROWS, 'created', 'asc'))).toEqual(['old', 'new', 'merged']);
  expect(ids(reviewOrder(ROWS, 'updated', 'desc'))).toEqual(['old', 'merged', 'new']);
  expect(ids(reviewOrder(ROWS, 'files', 'desc'))).toEqual(['old', 'merged', 'new']);
  expect(ids(reviewOrder(ROWS, 'files', 'asc'))).toEqual(['merged', 'old', 'new']);
});

test('checking Agents keeps the scope toggle in step', () => {
  expect(listedAgents('agent', [], 'me')).toEqual(['me']);
  expect(listedAgents('all', [], 'me')).toEqual([]);
  expect(toggleAgent(['me'], 'other', 'me')).toEqual({ scope: 'all', agents: ['me', 'other'] });
  expect(toggleAgent(['me', 'other'], 'other', 'me')).toEqual({ scope: 'agent', agents: [] });
  expect(toggleAgent(['me'], 'me', 'me')).toEqual({ scope: 'all', agents: [] });
  expect(toggleAgent([], 'other', 'me')).toEqual({ scope: 'all', agents: ['other'] });
});

test('types, statuses, a date range and the search narrow together', () => {
  const match = (view: Partial<Pick<ReviewPanelView, 'kinds' | 'statuses' | 'dates'>>, needle = '') =>
    ids(ROWS.filter((row) => reviewMatches(row, needle, { kinds: [], statuses: [], dates: { from: '', to: '' }, ...view })));
  expect(match({ statuses: ['needs_you', 'approved'] })).toEqual(['merged', 'old', 'new']);
  expect(match({ statuses: ['needs_you'], dates: { from: '2026-12-02', to: '2026-12-05' } })).toEqual(['new']);
  expect(match({ dates: { from: '2026-12-03T12:01', to: '2026-12-05' } })).toEqual(['merged']);
  expect(match({ kinds: ['output'] })).toEqual([]);
  expect(match({}, '#1')).toEqual(['old']);
});

test('an open review waits on someone else when the person decides nothing but their asks', () => {
  const items = [item('cr:7', 'needs_you', 1), item('u1', 'needs_you', 2, { kind: 'output' })];
  const feed = [ask('cr:7', 'change_request', '/review?id=cr%3A7')];
  const groups = (asksOnly: boolean) => reviewRows(items, feed, asksOnly).map((row) => [row.id, rowGroup(row)]);
  expect(groups(true)).toEqual([['cr:7', 'needs_you'], ['u1', 'waiting']]);
  expect(groups(false)).toEqual([['cr:7', 'needs_you'], ['u1', 'needs_you']]);
});
