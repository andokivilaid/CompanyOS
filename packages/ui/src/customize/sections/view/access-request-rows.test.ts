import { expect, test } from 'bun:test';
import type { NeedsYouItem } from '@kortix/sdk';

import { feedRequestRows, isRequestId, requestIdOf } from './access-request-rows';

const item = (id: string, extra: Partial<NeedsYouItem> = {}) =>
  ({ id, kind: 'grant', title: `title of ${id}`, session_id: null, agent_name: null, created_at: '2026-01-01T00:00:00Z', ...extra }) as NeedsYouItem;
const named = [
  { id: 'request:1', title: 'Avery asks for App sales', agent: null, askedAt: '2026-01-01T00:00:00Z' },
  { id: 'request:9', title: 'Past the page', agent: null, askedAt: '2026-01-01T00:00:00Z' },
];

test('access and join requests come from the feed, with the translated title when it is loaded', () => {
  const items = [item('ask:grant:1'), item('join:2', { kind: 'join' }), item('cr:3', { kind: 'change_request' })];
  expect(feedRequestRows({ items }, named).map((row) => [row.id, row.title])).toEqual([
    ['request:1', 'Avery asks for App sales'],
    ['join:2', 'title of join:2'],
  ]);
  // Its Approve and Deny did not load: a row would open on nothing.
  expect(feedRequestRows({ items }, []).map((row) => row.id)).toEqual(['join:2']);
});

test("a session's own request stays that session's ask", () => {
  expect(requestIdOf(item('ask:grant:1', { session_id: 's' }))).toBeNull();
});

test('a partial feed keeps the requests it does not list', () => {
  const ids = (feed: Parameters<typeof feedRequestRows>[0]) => feedRequestRows(feed, named).map((row) => row.id);
  expect(ids({ items: [item('ask:grant:1')], failed_sources: ['asks'] })).toEqual(['request:1', 'request:9']);
  expect(ids({ items: [item('ask:grant:1')], next_cursor: 'more' })).toEqual(['request:1', 'request:9']);
});

test('both request links are requests, a change is not', () => {
  expect([isRequestId('request:1'), isRequestId('join:1'), isRequestId('cr:1'), isRequestId(null)]).toEqual([true, true, false, false]);
});
