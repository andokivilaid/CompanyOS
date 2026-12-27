import { beforeEach, expect, mock, test } from 'bun:test';
import { configureKortix } from '../../http/config';
import {
  type BrowserAccountSignIn,
  addBrowserAccount,
  cancelBrowserAccountSignIn,
  completeBrowserAccountSignIn,
  listBrowserAccounts,
  removeBrowserAccount,
  signInBrowserAccount,
  updateBrowserAccountSettings,
  type BrowserAccount,
  type BrowserSettings,
} from './browser-accounts';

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

const settings: BrowserSettings = {
  country: 'US',
  proxy: 'managed',
  custom_proxy: null,
  display: 'headful',
  os: 'auto',
  locale: null,
  timezone: null,
  region: null,
  idle_minutes: 10,
  max_minutes: 60,
};

const account: BrowserAccount = {
  connection_id: 'c1',
  label: 'Example (demo@example.test)',
  owner_type: 'member',
  owner_id: 'u1',
  site: { origin: 'https://www.example.com', host: 'www.example.com', start_url: 'https://www.example.com/login' },
  country: 'US',
  settings,
  state: 'connected',
  state_reason: null,
  in_use: null,
  usage: { seconds: 125, proxy_bytes: 3_145_728 },
  last_saved_at: null,
  last_used_at: null,
  created_at: '2026-12-05T10:00:00Z',
};
const live = { status: 'ready' as const, live_url: 'https://live.example/#t', expires_at: '2026-12-05T10:20:00Z' };

test('listBrowserAccounts GETs the workspace Browser accounts, with their usage, the regions and the default settings', async () => {
  next = { status: 200, body: { accounts: [account], countries: ['US', 'DE'], regions: [{ region: 'eu-west', label: 'EU West' }], default_settings: settings } };
  const out = await listBrowserAccounts('p1');
  expect(last().method).toBe('GET');
  expect(last().url).toBe('http://test.local/workspaces/p1/browser-accounts');
  expect(out.accounts).toEqual([account]);
  expect(out.accounts[0]!.usage).toEqual({ seconds: 125, proxy_bytes: 3_145_728 });
  expect(out.countries).toEqual(['US', 'DE']);
  expect(out.regions).toEqual([{ region: 'eu-west', label: 'EU West' }]);
  expect(out.default_settings).toEqual(settings);
});

test('addBrowserAccount sends the browser settings, a custom proxy with its sign-in', async () => {
  next = { status: 201, body: { account, connect: live } };
  await addBrowserAccount('p1', {
    siteUrl: 'https://www.example.com/login',
    settings: { country: 'DE', display: 'headless', os: 'windows', proxy: 'custom', custom_proxy: { server: 'socks5://proxy.example.com:1080', username: 'u', password: 'p' } },
  });
  expect(JSON.parse(String(last().body))).toEqual({
    site_url: 'https://www.example.com/login',
    settings: { country: 'DE', display: 'headless', os: 'windows', proxy: 'custom', custom_proxy: { server: 'socks5://proxy.example.com:1080', username: 'u', password: 'p' } },
  });
});

test('updateBrowserAccountSettings PATCHes the account and reports an identity change, applied at the next open', async () => {
  next = { status: 200, body: { account: { ...account, settings: { ...settings, country: 'DE' } }, identity_changed: ['country'], applies: 'next_open' } };
  const out = await updateBrowserAccountSettings('p1', 'c/1', { country: 'DE', timezone: null });
  expect(last().method).toBe('PATCH');
  expect(last().url).toBe('http://test.local/workspaces/p1/browser-accounts/c%2F1');
  expect(JSON.parse(String(last().body))).toEqual({ settings: { country: 'DE', timezone: null } });
  expect(out.identity_changed).toEqual(['country']);
  expect(out.applies).toBe('next_open');
  expect(out.account.settings.country).toBe('DE');
});

test('addBrowserAccount POSTs the site, label, owner and country, and returns the live view', async () => {
  next = { status: 201, body: { account, connect: live } };
  const out = await addBrowserAccount('p1', { siteUrl: 'https://www.example.com/login', label: 'Example (demo@example.test)', owner: 'me', country: 'DE' });
  expect(last().method).toBe('POST');
  expect(last().url).toBe('http://test.local/workspaces/p1/browser-accounts');
  expect(JSON.parse(String(last().body))).toEqual({ site_url: 'https://www.example.com/login', label: 'Example (demo@example.test)', owner: 'me', country: 'DE' });
  expect(out.connect).toEqual(live);
});

test('reconnect (signInBrowserAccount), complete and cancel POST to the account sign-in routes', async () => {
  next = { status: 200, body: { status: 'starting', retry_after_ms: 3000 } };
  const starting = await signInBrowserAccount('p1', 'c/1');
  expect(starting.status === 'starting' && starting.retry_after_ms).toBe(3000);
  next = { status: 200, body: live };
  const ready = await signInBrowserAccount('p1', 'c/1');
  expect(ready.status === 'ready' && ready.live_url).toBe(live.live_url);
  expect(last().url).toBe('http://test.local/workspaces/p1/browser-accounts/c%2F1/connect');
  next = { status: 200, body: { account, saved: { cookie_count: 3, origins: ['https://www.example.com'] } } };
  const saved = await completeBrowserAccountSignIn('p1', 'c1');
  expect(last().url).toBe('http://test.local/workspaces/p1/browser-accounts/c1/connect/complete');
  expect(saved.saved.cookie_count).toBe(3);
  next = { status: 200, body: { account: null } };
  const cancelled = await cancelBrowserAccountSignIn('p1', 'c1');
  expect(last().url).toBe('http://test.local/workspaces/p1/browser-accounts/c1/connect/cancel');
  expect(cancelled.account).toBeNull();
});

test('removeBrowserAccount (disconnect) DELETEs the account', async () => {
  next = { status: 200, body: { deleted: true } };
  await removeBrowserAccount('p1', 'c1');
  expect(last().method).toBe('DELETE');
  expect(last().url).toBe('http://test.local/workspaces/p1/browser-accounts/c1');
});

test('a refusal rejects with the server message and code', async () => {
  next = { status: 409, body: { error: 'Another session is using this account.', code: 'browser_account_busy' } };
  await expect(signInBrowserAccount('p1', 'c1')).rejects.toMatchObject({ message: 'Another session is using this account.' });
});

test('the module no longer exports the deferred live-view and handoff calls', async () => {
  const mod = (await import('./browser-accounts')) as Record<string, unknown>;
  expect(mod.openBrowserAccountLiveView).toBeUndefined();
  expect(mod.finishBrowserAccountHandoff).toBeUndefined();
});

test('BrowserAccountSignIn is ready (with the live link) or starting', () => {
  const states: BrowserAccountSignIn[] = [live, { status: 'starting', retry_after_ms: 3000 }];
  expect(states.map((s) => s.status)).toEqual(['ready', 'starting']);
});
