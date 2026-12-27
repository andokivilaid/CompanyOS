import { beforeEach, expect, mock, test } from 'bun:test';
import { configureKortix } from '../../http/config';
import {
  getBrowserDefaults,
  getSessionBrowser,
  releaseSessionBrowser,
  sessionBrowserLiveLink,
  takeOverSessionBrowser,
  updateBrowserDefaults,
  type SessionBrowserStatus,
} from './session-browser';

type Call = { url: string; method: string; body: unknown };
let calls: Call[] = [];
let next: { status: number; body: unknown } = { status: 200, body: {} };

beforeEach(() => {
  calls = [];
  next = { status: 200, body: {} };
  globalThis.fetch = mock(async (input: unknown, init: RequestInit = {}) => {
    calls.push({ url: String(input instanceof Request ? input.url : input), method: init.method ?? 'GET', body: init.body });
    return new Response(JSON.stringify(next.body), { status: next.status, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
});

configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });
const last = () => calls[calls.length - 1]!;

test('the session browser status: GET on the session, never a link', async () => {
  const status: SessionBrowserStatus = {
    enabled: true,
    browser: { kind: 'session', state: 'running', account: null, headful: true, country: 'US', proxy: 'managed', takeover: null },
  };
  next.body = status;
  expect(await getSessionBrowser('p1', 's/1')).toEqual(status);
  expect(last()).toMatchObject({ method: 'GET' });
  expect(last().url).toContain('/workspaces/p1/sessions/s%2F1/browser');
});

test('a live link names its mode; view by default', async () => {
  next.body = { url: 'https://live.example.test/#x', expires_at: '2026-12-05T13:00:00Z' };
  await sessionBrowserLiveLink('p1', 's1');
  expect(last()).toMatchObject({ method: 'POST', body: JSON.stringify({ mode: 'view' }) });
  expect(last().url).toContain('/workspaces/p1/sessions/s1/browser/live-url');
  await sessionBrowserLiveLink('p1', 's1', 'drive');
  expect(last().body).toBe(JSON.stringify({ mode: 'drive' }));
});

test('take control names a handoff only when asked to; the handoff id goes back on release', async () => {
  next.body = { live_url: 'https://live.example.test/#d', expires_at: '2026-12-05T13:00:00Z', handoff_id: 'hnd_1' };
  expect(await takeOverSessionBrowser('p1', 's1')).toMatchObject({ handoff_id: 'hnd_1' });
  expect(last().url).toContain('/browser/takeover');
  expect(last().body).toBe('{}');
  await takeOverSessionBrowser('p1', 's1', 'hnd_1');
  expect(last()).toMatchObject({ method: 'POST', body: JSON.stringify({ handoff_id: 'hnd_1' }) });
  next.body = { released: true };
  await releaseSessionBrowser('p1', 's1', 'hnd_1');
  expect(last()).toMatchObject({ method: 'POST', body: JSON.stringify({ handoff_id: 'hnd_1' }) });
  await releaseSessionBrowser('p1', 's1');
  expect(last().body).toBe('{}');
});

test('workspace defaults: GET, then PUT only the fields that change', async () => {
  await getBrowserDefaults('p1');
  expect(last()).toMatchObject({ method: 'GET' });
  expect(last().url).toContain('/workspaces/p1/browser-defaults');
  await updateBrowserDefaults('p1', { country: 'DE', display: 'headless' });
  expect(last()).toMatchObject({ method: 'PUT', body: JSON.stringify({ settings: { country: 'DE', display: 'headless' } }) });
});
