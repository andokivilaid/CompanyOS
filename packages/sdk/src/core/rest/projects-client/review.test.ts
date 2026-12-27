import { beforeEach, expect, mock, test } from 'bun:test';
import { configureKortix } from '../../http/config';
import { getNeedsYou } from './needs-you';
import { bulkActReviewItems, getReviewSummary, listReviewItems } from './review';

let urls: string[] = [];
let nextBody: unknown = {};

beforeEach(() => {
  urls = [];
  globalThis.fetch = mock(async (url: unknown) => {
    urls.push(String(url));
    return new Response(JSON.stringify(nextBody), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
});

configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });

test('getReviewSummary reads the needs-you counts, not the list', async () => {
  nextBody = { needs_you_total: 3, needs_you_by_session: { s1: 2 } };
  const summary = await getReviewSummary('P1');
  expect(urls).toEqual(['http://test.local/workspaces/P1/review/summary']);
  expect(summary).toEqual({ needs_you_total: 3, needs_you_by_session: { s1: 2 } });
});

test('getReviewSummary carries how many items Waiting and Done hold', async () => {
  nextBody = { needs_you_total: 3, needs_you_by_session: {}, segment_totals: { waiting: 0, done: 12 } };
  const summary = await getReviewSummary('P1');
  const totals: { waiting: number; done: number } | undefined = summary.segment_totals;
  expect(totals).toEqual({ waiting: 0, done: 12 });
});

test('listReviewItems sends the page query and returns next_cursor', async () => {
  nextBody = { review_items: [], next_cursor: 'c2' };
  const page = await listReviewItems('P1', {
    segment: 'done',
    kind: 'change',
    sessionId: 's1',
    limit: 200,
    cursor: 'c1',
  });
  expect(urls).toEqual([
    'http://test.local/workspaces/P1/review/items?segment=done&kind=change&session_id=s1&limit=200&cursor=c1',
  ]);
  expect(page.next_cursor).toBe('c2');
});

test('the review list and the needs-you list narrow to one agent or one session', async () => {
  nextBody = { review_items: [], items: [], resolved_today: [], by_bot: {} };
  await listReviewItems('P1', { kind: 'output', agent: 'product designer' });
  await getNeedsYou('P1', { session: 's1' });
  expect(urls).toEqual([
    'http://test.local/workspaces/P1/review/items?kind=output&agent=product+designer',
    'http://test.local/workspaces/P1/needs-you?session=s1',
  ]);
});

test('listReviewItems with no params stays a bare GET', async () => {
  nextBody = { review_items: [] };
  await listReviewItems('P1');
  expect(urls).toEqual(['http://test.local/workspaces/P1/review/items']);
});

test('bulkActReviewItems returns one typed result per id', async () => {
  nextBody = {
    updated: 1,
    review_items: [],
    results: [
      { id: 'r1', ok: true },
      { id: 'call:e1', ok: false, code: 'expired' },
    ],
  };
  const res = await bulkActReviewItems('P1', { ids: ['r1', 'call:e1'], verdict: 'approve' });
  expect(urls).toEqual(['http://test.local/workspaces/P1/review/bulk']);
  // Typed: a renamed or dropped code fails tsc here.
  const code: 'expired' | 'already_resolved' | 'preview_unavailable' | 'forbidden' | 'not_found' | 'not_bulk_actionable' | undefined =
    res.results?.[1]?.code;
  expect(code).toBe('expired');
  expect(res.updated).toBe(1);
});

test('listReviewItems returns low_risk_ready_total over every page', async () => {
  nextBody = { review_items: [], next_cursor: null, low_risk_ready_total: 45 };
  const page = await listReviewItems('P1', { segment: 'needs_you' });
  const total: number | undefined = page.low_risk_ready_total;
  expect(total).toBe(45);
});

test('submitting a replacement and commenting bind the visible review revision', async () => {
  const { submitReviewItem, actReviewItem } = await import('./review');
  const bodies: unknown[] = [];
  const files = [{ path: 'cut.mp4', ref: 'b'.repeat(40) }];
  globalThis.fetch = mock(async (_url: unknown, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return Response.json({ metadata: { work: { revision: 2 } } });
  }) as unknown as typeof fetch;
  const work = { key: 'replace-cut', files, next: 'Save draft', review_item_id: 'rv1', expected_revision: 1 };
  const item = await submitReviewItem('p', { kind: 'output', title: 'Review cut', session_id: 's', work });
  const note = { verdict: 'comment', key: 'note-1', revision: 2, feedback: 'Use this frame', anchor: { path: 'cut.mp4', ms: 120 } } as const;
  await actReviewItem('p', 'rv1', note);
  expect(item.metadata.work?.revision).toBe(2);
  expect(bodies).toEqual([{ kind: 'output', title: 'Review cut', session_id: 's', work }, note]);
});

test('reviewer lookup checks the selected members and reassign binds the target to a revision', async () => {
  const { getReviewItem, actReviewItem } = await import('./review');
  nextBody = { review_item: { metadata: { work: { eligible_reviewer_ids: ['b'] } } } };
  const detail = await getReviewItem('p', 'rv1', { reviewerIds: ['a', 'b'] });
  expect(urls).toEqual(['http://test.local/workspaces/p/review/items/rv1?reviewer_ids=a%2Cb']);
  expect(detail.review_item.metadata.work?.eligible_reviewer_ids).toEqual(['b']);
  const action = { verdict: 'reassign', key: 'handoff', revision: 2, reviewer_id: 'b' } as const;
  let body: unknown;
  globalThis.fetch = mock(async (_url: unknown, init: RequestInit) => {
    body = JSON.parse(String(init.body));
    return Response.json({ metadata: { work: { reviewer_id: 'b' } } });
  }) as unknown as typeof fetch;
  await actReviewItem('p', 'rv1', action);
  expect(body).toEqual(action);
});

test('a snooze is set with its end, or none, and taken back', async () => {
  const { snoozeReviewItem, unsnoozeReviewItem } = await import('./review');
  const calls: [string, string, unknown][] = [];
  globalThis.fetch = mock(async (url: unknown, init: RequestInit) => {
    calls.push([String(init.method), String(url), init.body ? JSON.parse(String(init.body)) : undefined]);
    return Response.json({ snooze: { until: null } });
  }) as unknown as typeof fetch;
  const item = await snoozeReviewItem('P1', 'r1', '2026-12-26T09:00:00.000Z');
  const until: string | null | undefined = item.snooze?.until;
  expect(until).toBeNull();
  await snoozeReviewItem('P1', 'r1', null);
  await unsnoozeReviewItem('P1', 'r1');
  const url = 'http://test.local/workspaces/P1/review/items/r1/snooze';
  expect(calls).toEqual([
    ['PUT', url, { until: '2026-12-26T09:00:00.000Z' }],
    ['PUT', url, { until: null }],
    ['DELETE', url, undefined],
  ]);
});
