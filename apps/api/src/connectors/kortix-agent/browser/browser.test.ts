/**
 * The Browser connector: the decisions that are easy to get wrong. The sign-in
 * page a person may add, the browser settings a person may set, the one-browser
 * lease, the per-call token that names the account and the session, and the
 * browser Kortix asks Platinum for.
 */
import { afterEach, describe, expect, setSystemTime, test } from 'bun:test';

process.env.API_KEY_SECRET ||= 'browser-accounts-test-secret-0123456789abcdef';
// Config is read once, at import: name a Platinum org before anything loads it.
process.env.PLATINUM_API_URL = 'https://platinum.invalid';
process.env.PLATINUM_API_KEY = 'pt_test_browsers';

const { parseCountry, parseSiteUrl, defaultAccountLabel } = await import('./site');
const { agentLeaseMinutes, decideLease, holderFor } = await import('./lease');
const settingsModule = await import('./settings');
const { DEFAULT_BROWSER_SETTINGS, browserCreateFields, identityChanges, parseBrowserSettings, parseCustomProxy, readCustomProxySecret, settingsFromStored, settingsToStored } = settingsModule;
const { mintBrowserCallToken, readBrowserCallToken } = await import('./call-token');
const platinum = await import('./platinum');
const { captchaForAgent, waitForCaptcha, CAPTCHA_APPEAR_MS } = await import('./captcha');
const { asAccountError } = await import('./accounts');

describe('the sign-in page of an account', () => {
  test('a public https site, with or without a scheme, keeps its start page and drops the fragment', () => {
    expect(parseSiteUrl('www.example.com/login#top')).toEqual({
      ok: true,
      origin: 'https://www.example.com',
      startUrl: 'https://www.example.com/login',
      host: 'www.example.com',
    });
    expect(parseSiteUrl('https://App.Example.COM')).toMatchObject({ ok: true, origin: 'https://app.example.com' });
  });

  test('http, a port, a sign-in in the URL, an IP, localhost and private suffixes are refused', () => {
    for (const bad of [
      'http://www.example.com',
      'https://www.example.com:8443',
      'https://me:pw@www.example.com',
      'https://10.0.0.7',
      'https://[::1]',
      'https://localhost',
      'https://intranet.local',
      'https://wiki.corp.internal',
      'https://site.test',
      'ftp://www.example.com',
      '',
      42,
    ]) {
      expect(parseSiteUrl(bad).ok).toBe(false);
    }
  });

  test('country: default US, any case, refusal of an unknown code; label defaults to the host', () => {
    expect(parseCountry(undefined)).toBe('US');
    expect(parseCountry('de')).toBe('DE');
    expect(parseCountry('XX')).toBeNull();
    expect(parseCountry(7)).toBeNull();
    expect(defaultAccountLabel('www.linkedin.com')).toBe('linkedin.com');
  });
});

describe('one browser per account', () => {
  const now = new Date('2026-12-05T10:00:00Z');
  const later = new Date('2026-12-05T10:30:00Z');
  const earlier = new Date('2026-12-05T09:30:00Z');

  test('a free or expired lease is free', () => {
    expect(decideLease({ leaseKind: null, leaseHolder: null, leaseExpiresAt: null, platinumBrowserId: null }, 'session:a', 'agent', now)).toEqual({ kind: 'free' });
    expect(decideLease({ leaseKind: 'agent', leaseHolder: 'session:b', leaseExpiresAt: earlier, platinumBrowserId: 'brw_1' }, 'session:a', 'agent', now)).toEqual({ kind: 'free' });
  });

  test('the holder gets its own browser back; anyone else, or the same holder in another role, is busy', () => {
    const row = { leaseKind: 'agent' as const, leaseHolder: 'session:a', leaseExpiresAt: later, platinumBrowserId: 'brw_1' };
    expect(decideLease(row, 'session:a', 'agent', now)).toEqual({ kind: 'mine', browserId: 'brw_1' });
    expect(decideLease(row, 'session:b', 'agent', now)).toEqual({ kind: 'busy', heldBy: 'agent', until: later });
    expect(decideLease({ ...row, leaseKind: 'connect', leaseHolder: 'user:u' }, 'user:u', 'agent', now)).toEqual({ kind: 'busy', heldBy: 'connect', until: later });
  });

  test('the holder is the session, else the person; lease length is clamped to 5 … 240 minutes', () => {
    expect(holderFor({ sessionId: 's1', userId: 'u1' })).toBe('session:s1');
    expect(holderFor({ sessionId: null, userId: 'u1' })).toBe('user:u1');
    expect(holderFor({ sessionId: null, userId: null })).toBeNull();
    expect(agentLeaseMinutes(undefined)).toBe(30);
    expect(agentLeaseMinutes(1)).toBe(5);
    expect(agentLeaseMinutes(10_000)).toBe(240);
    expect(agentLeaseMinutes('60')).toBe(30);
  });

  test('an account\'s longest lease caps what an agent asks for, and the default when shorter', () => {
    expect(agentLeaseMinutes(undefined, 20)).toBe(20);
    expect(agentLeaseMinutes(90, 60)).toBe(60);
    expect(agentLeaseMinutes(45, 60)).toBe(45);
    expect(agentLeaseMinutes(undefined, 1_000)).toBe(30);
  });
});

describe('browser settings', () => {
  const ctx = { current: DEFAULT_BROWSER_SETTINGS, regions: ['eu-west', 'us-east'], euBoundary: false };

  test('defaults: managed residential exit in the US, headless, auto OS, follow the country, no idle pause, 60 max minutes', () => {
    expect(parseBrowserSettings(undefined, ctx)).toEqual({ ok: true, customProxy: null, settings: { ...DEFAULT_BROWSER_SETTINGS } });
    expect(DEFAULT_BROWSER_SETTINGS).toMatchObject({ proxy: 'managed', display: 'headless', os: 'auto', locale: null, timezone: null, region: null, idle_minutes: 0, max_minutes: 60 });
  });

  test('an update changes only the fields it names', () => {
    const first = parseBrowserSettings({ country: 'de', display: 'headless', os: 'windows', locale: 'de-DE', timezone: 'Europe/Berlin', region: 'eu-west', idle_minutes: 0, max_minutes: 120 }, ctx);
    expect(first).toMatchObject({ ok: true, settings: { country: 'DE', display: 'headless', os: 'windows', locale: 'de-DE', timezone: 'Europe/Berlin', region: 'eu-west', idle_minutes: 0, max_minutes: 120 } });
    const next = parseBrowserSettings({ display: 'headful', locale: '' }, { ...ctx, current: (first as { settings: typeof DEFAULT_BROWSER_SETTINGS }).settings });
    expect(next).toMatchObject({ ok: true, settings: { country: 'DE', display: 'headful', os: 'windows', locale: null, region: 'eu-west' } });
  });

  test('every bad value is refused with its field', () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ country: 'XX' }, 'country'],
      [{ proxy: 'tor' }, 'proxy'],
      [{ display: 'vr' }, 'display'],
      [{ os: 'android' }, 'os'],
      [{ locale: 'German' }, 'locale'],
      [{ timezone: 'Mars/Olympus' }, 'timezone'],
      [{ region: 'ap-south' }, 'region'],
      [{ idle_minutes: -1 }, 'idle_minutes'],
      [{ idle_minutes: 2.5 }, 'idle_minutes'],
      [{ max_minutes: 4 }, 'max_minutes'],
      [{ max_minutes: 241 }, 'max_minutes'],
      [{ proxy: 'custom' }, 'custom_proxy'],
    ];
    for (const [input, field] of cases) expect(parseBrowserSettings(input, ctx)).toMatchObject({ ok: false, field });
    expect(parseBrowserSettings([1], ctx)).toMatchObject({ ok: false, field: 'settings' });
  });

  test('a region is checked against the org\'s list; an unreadable list refuses a new region but keeps the stored one', () => {
    expect(parseBrowserSettings({ region: 'us-east' }, ctx)).toMatchObject({ ok: true, settings: { region: 'us-east' } });
    expect(parseBrowserSettings({ region: 'us-east' }, { ...ctx, regions: null })).toMatchObject({ ok: false, field: 'region' });
    expect(parseBrowserSettings({ region: 'us-east' }, { ...ctx, regions: null, current: { ...DEFAULT_BROWSER_SETTINGS, region: 'us-east' } })).toMatchObject({ ok: true });
  });

  test('the EU data boundary refuses a non-EU country or region, and says so', () => {
    const eu = { ...ctx, euBoundary: true, current: { ...DEFAULT_BROWSER_SETTINGS, country: 'DE' as const } };
    expect(parseBrowserSettings({ country: 'US' }, eu)).toMatchObject({ ok: false, field: 'country', boundary: true });
    expect(parseBrowserSettings({ region: 'us-east' }, eu)).toMatchObject({ ok: false, field: 'region', boundary: true });
    expect(parseBrowserSettings({ country: 'FR', region: 'eu-west' }, eu)).toMatchObject({ ok: true });
  });

  test('a custom proxy: http, https or socks5 with a public host and a port; credentials apart or in the URL, not both', () => {
    expect(parseCustomProxy({ server: 'socks5://proxy.example.com:1080', username: 'me', password: 'pw' })).toEqual({
      ok: true,
      display: 'socks5://proxy.example.com:1080',
      credentials: { server: 'socks5://proxy.example.com:1080', username: 'me', password: 'pw' },
    });
    expect(parseCustomProxy({ server: 'http://me:p%40ss@203.0.113.9:8080' })).toEqual({
      ok: true,
      display: 'http://203.0.113.9:8080',
      credentials: { server: 'http://203.0.113.9:8080', username: 'me', password: 'p@ss' },
    });
    for (const server of ['ftp://proxy.example.com:21', 'proxy.example.com:1080', 'http://proxy.example.com', 'http://proxy.example.com:80/path', 'socks5://127.0.0.1:1080', 'http://10.1.2.3:3128', 'http://[::1]:3128', 'http://localhost:3128', 'http://squid.internal:3128']) {
      expect(parseCustomProxy({ server }).ok).toBe(false);
    }
    expect(parseCustomProxy({ server: 'http://a:b@proxy.example.com:80', username: 'c' }).ok).toBe(false);
    expect(parseCustomProxy({ server: 'http://proxy.example.com:80', password: 'x'.repeat(256) }).ok).toBe(false);
    expect(parseCustomProxy({ server: 'http://proxy.example.com:80', username: 'a\nb' }).ok).toBe(false);
  });

  test('custom: the first time needs the server; later updates keep the stored proxy; leaving custom drops it', () => {
    const set = parseBrowserSettings({ proxy: 'custom', custom_proxy: { server: 'socks5://proxy.example.com:1080', password: 'pw' } }, ctx);
    expect(set).toMatchObject({ ok: true, settings: { proxy: 'custom', custom_proxy: { server: 'socks5://proxy.example.com:1080' } }, customProxy: { password: 'pw' } });
    const stored = { ...DEFAULT_BROWSER_SETTINGS, proxy: 'custom' as const, custom_proxy: { server: 'socks5://proxy.example.com:1080' } };
    expect(parseBrowserSettings({ os: 'mac' }, { ...ctx, current: stored })).toMatchObject({ ok: true, customProxy: null, settings: { custom_proxy: stored.custom_proxy } });
    expect(parseBrowserSettings({ proxy: 'none' }, { ...ctx, current: stored })).toMatchObject({ ok: true, settings: { proxy: 'none', custom_proxy: null } });
  });

  test('a proxy secret reads as JSON or as a pasted proxy URL; anything else is no proxy', () => {
    expect(readCustomProxySecret(JSON.stringify({ server: 'socks5://proxy.example.com:1080', username: 'u', password: 'p' }))).toEqual({ server: 'socks5://proxy.example.com:1080', username: 'u', password: 'p' });
    expect(readCustomProxySecret('http://u:p@proxy.example.com:3128')).toEqual({ server: 'http://proxy.example.com:3128', username: 'u', password: 'p' });
    expect(readCustomProxySecret('{nope')).toBeNull();
    expect(readCustomProxySecret('socks5://10.0.0.1:1080')).toBeNull();
  });

  test('stored settings read whole; a custom proxy without its secret falls back to no proxy', () => {
    expect(settingsFromStored('FR', {})).toEqual({ ...DEFAULT_BROWSER_SETTINGS, country: 'FR' });
    expect(settingsFromStored('XX', { display: 'vr', idle_minutes: 'x', locale: 'nonsense' })).toEqual({ ...DEFAULT_BROWSER_SETTINGS });
    expect(settingsFromStored('US', { proxy: 'custom' })).toMatchObject({ proxy: 'none', custom_proxy: null });
    const full = { ...DEFAULT_BROWSER_SETTINGS, country: 'JP' as const, display: 'headless' as const, region: 'us-east' };
    const { country, settings } = settingsToStored(full);
    expect(settingsFromStored(country, settings)).toEqual(full);
  });

  test('country, OS and proxy changes give the site another identity; locale, display and timeouts do not', () => {
    const a = { ...DEFAULT_BROWSER_SETTINGS };
    expect(identityChanges(a, { ...a, country: 'DE' })).toEqual(['country']);
    expect(identityChanges(a, { ...a, os: 'mac', proxy: 'none' })).toEqual(['os', 'proxy']);
    expect(identityChanges(a, { ...a, locale: 'en-GB', display: 'headless', idle_minutes: 0, max_minutes: 5 })).toEqual([]);
  });

  test('network auto: refused for a Browser account (one address for its sign-in), taken for the session-browser defaults', () => {
    const ctx = { current: DEFAULT_BROWSER_SETTINGS, regions: ['eu-west', 'us-east'], euBoundary: false };
    expect(parseBrowserSettings({ proxy: 'auto' }, ctx)).toMatchObject({ ok: false, field: 'proxy' });
    expect(parseBrowserSettings({ proxy: 'auto' }, { ...ctx, sessionDefaults: true })).toMatchObject({ ok: true, settings: { proxy: 'auto' } });
  });

  test('create fields: managed exit and fingerprint in the country, headless for an agent, headful for a sign-in, idle timeout only for an agent', () => {
    expect(browserCreateFields(DEFAULT_BROWSER_SETTINGS, { purpose: 'connect', customProxy: null })).toMatchObject({ headful: true });
    expect(browserCreateFields({ ...DEFAULT_BROWSER_SETTINGS, display: 'headful' }, { purpose: 'agent', customProxy: null })).toMatchObject({ headful: true });
    expect(browserCreateFields(DEFAULT_BROWSER_SETTINGS, { purpose: 'agent', customProxy: null })).toEqual({
      headful: false,
      fingerprint: { country: 'US' },
      proxy: { type: 'managed', country: 'US' },
    });
    // Network auto reaches Platinum as mode "auto" only for a browser without a profile (a session's own);
    // an account's browser (a profile) gets its one managed address.
    expect(browserCreateFields({ ...DEFAULT_BROWSER_SETTINGS, proxy: 'auto' }, { purpose: 'agent', customProxy: null, profile: false })).toEqual({
      headful: false,
      fingerprint: { country: 'US' },
      mode: 'auto',
    });
    expect(browserCreateFields({ ...DEFAULT_BROWSER_SETTINGS, proxy: 'auto' }, { purpose: 'agent', customProxy: null })).toEqual({
      headful: false,
      fingerprint: { country: 'US' },
      proxy: { type: 'managed', country: 'US' },
    });
    expect(browserCreateFields({ ...DEFAULT_BROWSER_SETTINGS, idle_minutes: 10 }, { purpose: 'agent', customProxy: null })).toMatchObject({ idle_timeout_minutes: 10 });
    expect(browserCreateFields({ ...DEFAULT_BROWSER_SETTINGS, idle_minutes: 10 }, { purpose: 'connect', customProxy: null })).not.toHaveProperty('idle_timeout_minutes');
    expect(browserCreateFields({ ...DEFAULT_BROWSER_SETTINGS, proxy: 'managed', country: 'DE', display: 'headless', os: 'windows', locale: 'de-AT', timezone: 'Europe/Vienna', region: 'eu-west' }, { purpose: 'connect', customProxy: null })).toEqual({
      headful: true,
      fingerprint: { country: 'DE', platform: 'windows', locale: 'de-AT', timezone: 'Europe/Vienna' },
      proxy: { type: 'managed', country: 'DE' },
      region: 'eu-west',
    });
    expect(browserCreateFields({ ...DEFAULT_BROWSER_SETTINGS, proxy: 'none', idle_minutes: 0 }, { purpose: 'agent', customProxy: null })).toEqual({ headful: false, fingerprint: { country: 'US' } });
    const custom = { ...DEFAULT_BROWSER_SETTINGS, country: 'GB' as const, proxy: 'custom' as const, custom_proxy: { server: 'socks5://proxy.example.com:1080' } };
    expect(browserCreateFields(custom, { purpose: 'agent', customProxy: { server: 'socks5://proxy.example.com:1080', username: 'u', password: 'p' } })).toMatchObject({
      proxy: { type: 'custom', server: 'socks5://proxy.example.com:1080', username: 'u', password: 'p', country: 'GB' },
    });
    expect(() => browserCreateFields(custom, { purpose: 'agent', customProxy: null })).toThrow();
  });
});

describe('the per-call token', () => {
  const claims = {
    projectId: '11111111-1111-4111-8111-111111111111',
    connectorId: '22222222-2222-4222-8222-222222222222',
    connectionId: '33333333-3333-4333-8333-333333333333',
    sessionId: 'sess_1',
    userId: '44444444-4444-4444-8444-444444444444',
  };

  test('it names the account, the session and the person', () => {
    expect(readBrowserCallToken(mintBrowserCallToken(claims))).toEqual({ ...claims, actingAs: false });
    expect(readBrowserCallToken(mintBrowserCallToken({ ...claims, actingAs: true }))?.actingAs).toBe(true);
    expect(readBrowserCallToken(mintBrowserCallToken({ ...claims, sessionId: null }))).toEqual({ ...claims, sessionId: null, actingAs: false });
    // create_account's token names no account; any other tool refuses it (tools.ts target()).
    expect(readBrowserCallToken(mintBrowserCallToken({ ...claims, connectionId: null }))?.connectionId).toBeNull();
  });

  test('a changed payload, a foreign token and garbage are refused', () => {
    const token = mintBrowserCallToken(claims);
    const [body, mac] = token.split('.');
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body!, 'base64url').toString()), c: claims.projectId })).toString('base64url');
    expect(readBrowserCallToken(`${forged}.${mac}`)).toBeNull();
    expect(readBrowserCallToken('ka1.something.else')).toBeNull();
    expect(readBrowserCallToken('')).toBeNull();
  });
});

describe('who pays for the managed exit', () => {
  test('the residential charge feed runs wherever Kortix charges and Browser accounts can open a browser', async () => {
    const { residentialProxyBillingRuns } = await import('../../../worker/jobs/residential-proxy-billing');
    const on = { KORTIX_BILLING_INTERNAL_ENABLED: true, PLATINUM_API_KEY: 'pt_x', PLATINUM_API_URL: 'https://platinum.invalid', KORTIX_PLATINUM_RESIDENTIAL_PROXY: false };
    expect(residentialProxyBillingRuns(on)).toBe(true);
    expect(residentialProxyBillingRuns({ ...on, PLATINUM_API_URL: '', KORTIX_PLATINUM_RESIDENTIAL_PROXY: true })).toBe(true);
    expect(residentialProxyBillingRuns({ ...on, PLATINUM_API_URL: '' })).toBe(false);
    // A deployment that charges nothing (self-host on its own Platinum key) runs no charge feed.
    expect(residentialProxyBillingRuns({ ...on, KORTIX_BILLING_INTERNAL_ENABLED: false })).toBe(false);
    expect(residentialProxyBillingRuns({ ...on, PLATINUM_API_KEY: '' })).toBe(false);
  });
});

describe('the browser Kortix asks Platinum for', () => {
  afterEach(() => platinum.setPlatinumBrowsersFetchForTests(null));

  test('restricted CDP and the account\'s settings, deleted at its hard stop', async () => {
    const seen: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
    platinum.setPlatinumBrowsersFetchForTests(async (url, init) => {
      seen.push({ url, headers: init?.headers as Record<string, string>, body: JSON.parse(String(init?.body ?? '{}')) });
      return Response.json({ id: 'brw_1', status: 'running', sandbox_id: 'sbx_1', cdp_url: 'wss://cdp.invalid/x' }, { status: 201 });
    });
    expect(platinum.browsersConfigured()).toBe(true);
    const fields = browserCreateFields({ ...DEFAULT_BROWSER_SETTINGS, proxy: 'managed', country: 'DE', display: 'headless', idle_minutes: 10 }, { purpose: 'agent', customProxy: null });
    const browser = await platinum.createBrowser({ profileId: 'bpf_1', fields, maxDurationMinutes: 70, metadata: { kortix_project: 'p' }, idempotencyKey: 'kortix-agent-x-1', waitMs: 5_000 });
    expect(browser).toMatchObject({ id: 'brw_1', sandbox_id: 'sbx_1' });
    expect(seen[0]!.url).toBe('https://platinum.invalid/v1/browsers');
    expect(seen[0]!.headers['Idempotency-Key']).toBe('kortix-agent-x-1');
    expect(seen[0]!.body).toEqual({
      profile_id: 'bpf_1',
      cdp_access: 'restricted',
      proxy: { type: 'managed', country: 'DE' },
      fingerprint: { country: 'DE' },
      headful: false,
      idle_timeout_minutes: 10,
      max_duration_minutes: 70,
      on_expire: 'delete',
      metadata: { kortix_project: 'p' },
    });
  });

  test('mode auto (a session browser): sent as is; a Platinum that refuses it (not granted, or older) opens on the datacenter network, remembered for a while', async () => {
    platinum.resetCreateRefusalsForTests();
    const seen: Record<string, unknown>[] = [];
    let answer: 'ok' | 'not_granted' | 'unknown_field' = 'ok';
    platinum.setPlatinumBrowsersFetchForTests(async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      seen.push(body);
      if (body.mode === 'auto' && answer === 'not_granted') return Response.json({ error: 'mode "auto" is not enabled for this organization', code: 'auto_mode_not_enabled' }, { status: 403 });
      if (body.mode === 'auto' && answer === 'unknown_field') return Response.json({ error: 'body: Unrecognized key: "mode"', code: 'bad_request' }, { status: 400 });
      return Response.json({ id: 'brw_1', status: 'running', sandbox_id: 'sbx_1', cdp_url: 'wss://cdp.invalid/x' }, { status: 201 });
    });
    const fields = browserCreateFields({ ...DEFAULT_BROWSER_SETTINGS, country: 'DE', proxy: 'auto' }, { purpose: 'agent', customProxy: null, profile: false });
    const input = { profileId: null, fields, maxDurationMinutes: 70, metadata: {}, idempotencyKey: 'kortix-agent-x-3', waitMs: 5_000 };
    await platinum.createBrowser(input);
    expect(seen.map((b) => [b.mode, b.proxy])).toEqual([['auto', undefined]]);
    answer = 'not_granted';
    seen.length = 0;
    expect(await platinum.createBrowser(input)).toMatchObject({ id: 'brw_1' });
    expect(seen.map((b) => [b.mode, b.proxy])).toEqual([['auto', undefined], [undefined, undefined]]);
    // Remembered: the next open goes direct at once.
    seen.length = 0;
    await platinum.createBrowser(input);
    expect(seen.map((b) => [b.mode, b.proxy])).toEqual([[undefined, undefined]]);
    platinum.resetCreateRefusalsForTests();
    answer = 'unknown_field';
    seen.length = 0;
    await platinum.createBrowser(input);
    expect(seen.map((b) => [b.mode, b.proxy])).toEqual([['auto', undefined], [undefined, undefined]]);
    // Any other refusal is the caller's, never retried.
    platinum.resetCreateRefusalsForTests();
    platinum.setPlatinumBrowsersFetchForTests(async () => Response.json({ error: 'body: Unrecognized key: "extra"', code: 'bad_request' }, { status: 400 }));
    expect(await platinum.createBrowser(input).catch((e) => (e as { code?: string }).code)).toBe('bad_request');
    platinum.resetCreateRefusalsForTests();
  });

  test('captcha: a not-granted refusal is remembered at most a minute, a passing one not at all, and a grant is asked for again', async () => {
    platinum.resetCreateRefusalsForTests();
    const seen: Array<unknown> = [];
    let answer: 'not_granted' | 'granted' | 'no_solver' = 'not_granted';
    let defaultCaptcha: unknown = null;
    platinum.setPlatinumBrowsersFetchForTests(async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      seen.push(body.captcha);
      if (body.captcha && answer === 'not_granted') return Response.json({ error: 'captcha solving is not enabled for this organization', code: 'captcha_solving_not_enabled' }, { status: 403 });
      if (body.captcha && answer === 'no_solver') return Response.json({ error: 'no solver right now', code: 'captcha_solving_unavailable' }, { status: 503 });
      return Response.json({ id: 'brw_1', status: 'running', sandbox_id: 'sbx_1', cdp_url: 'wss://cdp.invalid/x', captcha: body.captcha ?? defaultCaptcha }, { status: 201 });
    });
    const input = { profileId: null, fields: { captcha: { solve: 'auto', max_solves: 25 } }, maxDurationMinutes: 70, metadata: {}, idempotencyKey: 'kortix-agent-x-9', waitMs: 5_000 };
    const t0 = Date.parse('2026-12-07T01:00:00Z');
    try {
      setSystemTime(new Date(t0));
      await platinum.createBrowser(input);
      expect(seen).toEqual([{ solve: 'auto', max_solves: 25 }, undefined]);
      // Remembered: within the minute, creates go without asking.
      seen.length = 0;
      setSystemTime(new Date(t0 + 30_000));
      await platinum.createBrowser(input);
      expect(seen).toEqual([undefined]);
      // The org is granted; the first create after the minute asks again and gets it.
      answer = 'granted';
      seen.length = 0;
      setSystemTime(new Date(t0 + platinum.CAPTCHA_REFUSAL_MEMO_MS + 1_000));
      expect(await platinum.createBrowser(input)).toMatchObject({ captcha: { solve: 'auto' } });
      expect(seen).toEqual([{ solve: 'auto', max_solves: 25 }]);
      // A passing refusal (no solver this instant): this create goes without, the next one asks again.
      answer = 'no_solver';
      seen.length = 0;
      await platinum.createBrowser(input);
      await platinum.createBrowser(input);
      expect(seen).toEqual([{ solve: 'auto', max_solves: 25 }, undefined, { solve: 'auto', max_solves: 25 }, undefined]);
      // A create answer that shows captcha auto forgets a remembered refusal at once.
      answer = 'not_granted';
      seen.length = 0;
      await platinum.createBrowser(input);
      expect(seen).toEqual([{ solve: 'auto', max_solves: 25 }, undefined]);
      defaultCaptcha = { solve: 'auto' };
      await platinum.createBrowser({ ...input, fields: {} });
      answer = 'granted';
      seen.length = 0;
      await platinum.createBrowser(input);
      expect(seen).toEqual([{ solve: 'auto', max_solves: 25 }]);
    } finally {
      setSystemTime();
      platinum.resetCreateRefusalsForTests();
    }
  });

  test('a browser\'s calls go to its own region\'s API once an answer named it; creates stay global; an unreachable region falls back', async () => {
    platinum.resetBrowserRegionsForTests();
    const hosts: string[] = [];
    let usEast: 'up' | 'down' | 'gone' = 'up';
    let region = 'us-east';
    platinum.setPlatinumBrowsersFetchForTests(async (url, init) => {
      const u = new URL(url);
      hosts.push(`${init?.method ?? 'GET'} ${u.host}${u.pathname}`);
      if (u.host.startsWith('us-east.') && usEast === 'down') throw new TypeError('fetch failed');
      if (u.host.startsWith('us-east.') && usEast === 'gone') return Response.json({ error: 'no such browser', code: 'browser_not_found' }, { status: 404 });
      if (u.pathname === '/v1/browsers') return Response.json({ id: 'brw_r1', status: 'running', region: 'us-east', sandbox_id: 'sbx_r1', cdp_url: 'wss://cdp.invalid/x' }, { status: 201 });
      if (u.pathname.endsWith('/cdp-url')) return Response.json({ cdp_url: 'wss://cdp.invalid/fresh', expires_at: '2026-12-07T03:00:00Z' });
      return Response.json({ id: 'brw_r1', status: 'running', region });
    });
    try {
      await platinum.createBrowser({ profileId: null, fields: {}, maxDurationMinutes: 30, metadata: {}, idempotencyKey: 'kortix-agent-r-1', waitMs: 5_000 });
      await platinum.getBrowser('brw_r1');
      await platinum.mintCdpUrl('brw_r1', 60);
      await platinum.getBrowser('brw_other');
      expect(hosts).toEqual(['POST platinum.invalid/v1/browsers', 'GET us-east.platinum.invalid/v1/browsers/brw_r1', 'POST us-east.platinum.invalid/v1/browsers/brw_r1/cdp-url', 'GET platinum.invalid/v1/browsers/brw_other']);
      // The region's API cannot be reached: this call goes global, and so do the next ones for 10 minutes.
      usEast = 'down';
      hosts.length = 0;
      await platinum.getBrowser('brw_r1');
      await platinum.deleteBrowser('brw_r1');
      expect(hosts).toEqual(['GET us-east.platinum.invalid/v1/browsers/brw_r1', 'GET platinum.invalid/v1/browsers/brw_r1', 'DELETE platinum.invalid/v1/browsers/brw_r1']);
      // The region's API does not have the browser: the global API finds it, and the region is forgotten.
      platinum.resetBrowserRegionsForTests();
      await platinum.getBrowser('brw_r1');
      usEast = 'gone';
      hosts.length = 0;
      await platinum.mintCdpUrl('brw_r1', 60);
      expect(hosts).toEqual(['POST us-east.platinum.invalid/v1/browsers/brw_r1/cdp-url', 'POST platinum.invalid/v1/browsers/brw_r1/cdp-url']);
      // A region with no API host of its own (eu-west is the global API's): its browser's calls stay global, never <region>.<host>.
      usEast = 'up';
      region = 'eu-west';
      hosts.length = 0;
      await platinum.getBrowser('brw_r1');
      await platinum.mintCdpUrl('brw_r1', 60);
      expect(hosts).toEqual(['GET platinum.invalid/v1/browsers/brw_r1', 'POST platinum.invalid/v1/browsers/brw_r1/cdp-url']);
    } finally {
      platinum.resetBrowserRegionsForTests();
    }
  });

  test('a create still starting is not a failure: Platinum still on it, or this call stopped waiting', async () => {
    platinum.setPlatinumBrowsersFetchForTests(async () => Response.json({ error: 'still running', code: 'in_progress' }, { status: 409 }));
    const input = { profileId: 'bpf_1', fields: {}, maxDurationMinutes: 25, metadata: {}, idempotencyKey: 'kortix-connect-x-2', waitMs: 50 };
    expect(platinum.stillStarting(await platinum.createBrowser(input).catch((e) => e))).toBe(true);
    platinum.setPlatinumBrowsersFetchForTests((_url, init) => new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('timed out'), { name: 'TimeoutError' })))));
    expect(platinum.stillStarting(await platinum.createBrowser(input).catch((e) => e))).toBe(true);
    platinum.setPlatinumBrowsersFetchForTests(async () => Response.json({ error: 'bad', code: 'bad_request' }, { status: 400 }));
    expect(platinum.stillStarting(await platinum.createBrowser(input).catch((e) => e))).toBe(false);
  });

  test('a sealed profile; "already gone" counts as deleted', async () => {
    const seen: { method: string; body: unknown }[] = [];
    platinum.setPlatinumBrowsersFetchForTests(async (_url, init) => {
      seen.push({ method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : null });
      return init?.method === 'DELETE' ? Response.json({ error: 'not found', code: 'not_found' }, { status: 404 }) : Response.json({ id: 'bpf_9' }, { status: 201 });
    });
    expect(await platinum.createProfile({ name: 'kortix-x', metadata: {} })).toEqual({ id: 'bpf_9' });
    expect(seen[0]!.body).toMatchObject({ exportable: false });
    await platinum.deleteProfile('bpf_9');
    await platinum.deleteBrowser('brw_9');
  });

  test('Platinum refusals become refusals a person can act on, with no Platinum id in the text', async () => {
    platinum.setPlatinumBrowsersFetchForTests(async () =>
      Response.json({ error: 'buy credits first', code: 'residential_proxy_requires_payment' }, { status: 402 }),
    );
    const paid = asAccountError(await platinum.createBrowser({ profileId: 'bpf_1', fields: {}, maxDurationMinutes: 25, metadata: {}, idempotencyKey: 'kortix-connect-x-1', waitMs: 5_000 }).catch((e) => e));
    expect(paid).toMatchObject({ status: 402, code: 'browser_account_proxy_unavailable' });
    platinum.setPlatinumBrowsersFetchForTests(async () => Response.json({ error: 'exit gone', code: 'proxy_exit_unreachable' }, { status: 502 }));
    const exit = asAccountError(await platinum.createBrowser({ profileId: 'bpf_1', fields: {}, maxDurationMinutes: 25, metadata: {}, idempotencyKey: 'kortix-connect-x-1', waitMs: 5_000 }).catch((e) => e));
    expect(exit).toMatchObject({ status: 502, code: 'browser_account_exit_unreachable' });
    platinum.setPlatinumBrowsersFetchForTests(async () => Response.json({ error: 'slow down' }, { status: 429 }));
    expect(asAccountError(await platinum.mintCdpUrl('brw_01abc', 60).catch((e) => e))).toMatchObject({ status: 429, code: 'browser_account_capacity' });
    platinum.setPlatinumBrowsersFetchForTests(async () => Response.json({ error: 'no capacity: no host has enough free memory', code: 'capacity' }, { status: 503 }));
    expect(asAccountError(await platinum.mintCdpUrl('brw_01abc', 60).catch((e) => e))).toMatchObject({ status: 429, code: 'browser_account_capacity' });
    platinum.setPlatinumBrowsersFetchForTests(async () => Response.json({ error: 'boom' }, { status: 500 }));
    const failed = asAccountError(await platinum.saveProfile('brw_01abc', 'bpf_01def').catch((e) => e));
    expect(failed).toMatchObject({ status: 502, code: 'browser_account_platform_error' });
    expect(failed.message).not.toContain('brw_01abc');
  });
});

describe('what the agent reads about captcha auto', () => {
  const view = (last: Parameters<typeof captchaForAgent>[0] extends infer V ? (V extends { last: infer L } ? L : never) : never) =>
    captchaForAgent({ mode: 'auto', solved: 0, last });
  const note = (last: Parameters<typeof view>[0]) => String(view(last)?.captcha_note);
  const challenge = (status: string, code: string | null = null) => ({ type: 'recaptcha_v2', status, code, host: 'www.google.com', at: '2026-12-07T00:49:31Z' });

  test('never click it, and submit only once wait_captcha answers solved: a submit while it solves costs a second solve', () => {
    for (const last of [null, challenge('pending'), challenge('solved'), challenge('failed', 'timeout')]) {
      expect(note(last)).toContain('Never click a captcha, its box or its pictures.');
      expect(note(last)).toContain('run `kortix connectors call kortix-browser wait_captcha` and submit only once it answers captcha_state solved');
      expect(note(last)).not.toContain('carry on with the task');
    }
    expect(view(challenge('pending'))?.captcha_state).toBe('solving');
    expect(note(challenge('pending'))).toContain('It is solving one now (10 to 30 s): run wait_captcha, then submit.');
    expect(view(challenge('solved'))?.captcha_state).toBe('solved');
    expect(view(challenge('passed'))?.captcha_state).toBe('solved');
    expect(note(challenge('solved'))).toContain('The latest one is solved: submit now.');
    expect(view(challenge('failed', 'timeout'))?.captcha_state).toBe('failed');
    expect(note(challenge('failed', 'timeout'))).toContain('The latest one failed (timeout): call request_human.');
    expect(view(null)?.captcha_state).toBe('none');
    expect(captchaForAgent({ mode: 'off', solved: 0, last: null }).captcha_state).toBeUndefined();
  });
});

describe('wait_captcha: the wait for the browser’s solve', () => {
  /** A fake clock: each poll reads the report the script gives for that second. */
  function clock(script: (sec: number) => { status: string; atSec: number } | null) {
    let t = Date.parse('2026-12-07T12:00:00Z');
    const t0 = t;
    const reads: number[] = [];
    return {
      reads,
      opts: { now: () => t, sleep: async (ms: number) => void (t += ms) },
      read: async () => {
        const sec = Math.round((t - t0) / 1000);
        reads.push(sec);
        const c = script(sec);
        return { solved: c?.status === 'solved' ? 1 : 0, last: c ? { type: 'recaptcha_v2', status: c.status, code: null, host: 'www.google.com', at: new Date(t0 + c.atSec * 1000).toISOString() } : null };
      },
    };
  }

  test('a solve in progress: answers solved at the poll after it settles, never before', async () => {
    const c = clock((sec) => (sec < 17 ? { status: 'pending', atSec: -2 } : { status: 'solved', atSec: 17 }));
    const w = await waitForCaptcha(c.read, c.opts);
    expect(w).toMatchObject({ state: 'solved', timedOut: false, waitedMs: 17_000 });
  });

  test('the page just loaded and the browser has not met the captcha yet: waits for it to show up, then for the solve', async () => {
    const c = clock((sec) => (sec < 2 ? null : sec < 12 ? { status: 'pending', atSec: 2 } : { status: 'solved', atSec: 12 }));
    expect(await waitForCaptcha(c.read, c.opts)).toMatchObject({ state: 'solved', waitedMs: 12_000 });
  });

  test('a solve that ended moments ago answers at once; an old one on another page gives a new captcha time to show up', async () => {
    const recent = clock(() => ({ status: 'solved', atSec: -5 }));
    expect(await waitForCaptcha(recent.read, recent.opts)).toMatchObject({ state: 'solved', waitedMs: 0 });
    const old = clock((sec) => (sec < 2 ? { status: 'solved', atSec: -120 } : sec < 9 ? { status: 'pending', atSec: 2 } : { status: 'solved', atSec: 9 }));
    expect(await waitForCaptcha(old.read, old.opts)).toMatchObject({ state: 'solved', waitedMs: 9_000 });
    const oldOnly = clock(() => ({ status: 'solved', atSec: -120 }));
    expect(await waitForCaptcha(oldOnly.read, oldOnly.opts)).toMatchObject({ state: 'solved', waitedMs: CAPTCHA_APPEAR_MS });
  });

  test('no captcha at all: answers none after the short grace; a solve that never ends: still solving at the deadline', async () => {
    const none = clock(() => null);
    expect(await waitForCaptcha(none.read, none.opts)).toMatchObject({ state: 'none', waitedMs: CAPTCHA_APPEAR_MS, timedOut: false });
    const stuck = clock(() => ({ status: 'pending', atSec: 0 }));
    const w = await waitForCaptcha(stuck.read, { ...stuck.opts, timeoutMs: 10_000 });
    expect(w).toMatchObject({ state: 'solving', timedOut: true });
    expect(w.waitedMs).toBeLessThanOrEqual(10_000);
    const failed = clock((sec) => (sec < 3 ? { status: 'pending', atSec: 0 } : { status: 'failed', atSec: 3 }));
    expect(await waitForCaptcha(failed.read, failed.opts)).toMatchObject({ state: 'failed', waitedMs: 3_000 });
  });
});

describe('when Platinum starts billing a browser', () => {
  test('at its hand-out (created_at + started_in_ms); never when it was not handed out; at its sandbox start on an older Platinum', () => {
    const sandboxStart = new Date('2026-12-06T18:25:37.906Z');
    expect(platinum.billedFrom({ created_at: '2026-12-06T18:25:37.518Z', started_in_ms: 3_642 }, sandboxStart)?.toISOString()).toBe('2026-12-06T18:25:41.160Z');
    // A create that failed before its ready mark: Platinum bills it nothing.
    expect(platinum.billedFrom({ created_at: '2026-12-06T18:25:37.518Z', started_in_ms: null }, sandboxStart)).toBeNull();
    // A Platinum without the field bills from the sandbox's start.
    expect(platinum.billedFrom({ created_at: '2026-12-06T18:25:37.518Z' }, sandboxStart)).toBe(sandboxStart);
  });
});

describe('a paused restricted browser is resumed before it is handed out (Platinum raises the CDP filter generation, #4281)', () => {
  afterEach(() => platinum.setPlatinumBrowsersFetchForTests(null));
  /** A fake Platinum: the browser's status, whether its cdp-url refuses until a resume, and every call. */
  function fake(state: { status: string; refuseUntilResume: boolean }) {
    const calls: string[] = [];
    platinum.setPlatinumBrowsersFetchForTests(async (url, init) => {
      const path = new URL(url).pathname;
      calls.push(`${init?.method ?? 'GET'} ${path}`);
      if (path.endsWith('/resume')) {
        state.status = 'running';
        state.refuseUntilResume = false;
        return Response.json({ id: 'brw_1', status: 'running' });
      }
      if (path.endsWith('/cdp-url')) {
        if (state.refuseUntilResume) return Response.json({ error: 'the CDP port is not exposed; resume the browser first', code: 'browser_not_running' }, { status: 409 });
        return Response.json({ cdp_url: 'wss://cdp.invalid/fresh', expires_at: '2026-12-07T19:00:00Z' });
      }
      return Response.json({ id: 'brw_1', status: state.status });
    });
    return calls;
  }

  const funded = async () => {};
  const unfunded = async () => {
    throw Object.assign(new Error('the workspace has no credit'), { status: 402 });
  };

  test('paused when read: resumed first, then one URL', async () => {
    const calls = fake({ status: 'paused', refuseUntilResume: true });
    expect((await platinum.mintCdpUrlForUse('brw_1', 600, { status: 'paused', admit: funded })).cdp_url).toBe('wss://cdp.invalid/fresh');
    expect(calls).toEqual(['POST /v1/browsers/brw_1/resume', 'POST /v1/browsers/brw_1/cdp-url']);
  });

  test('paused since the read: the 409 resumes it once and mints again', async () => {
    const calls = fake({ status: 'paused', refuseUntilResume: true });
    expect((await platinum.mintCdpUrlForUse('brw_1', 600, { status: 'running', admit: funded })).cdp_url).toBe('wss://cdp.invalid/fresh');
    expect(calls).toEqual(['POST /v1/browsers/brw_1/cdp-url', 'GET /v1/browsers/brw_1', 'POST /v1/browsers/brw_1/resume', 'POST /v1/browsers/brw_1/cdp-url']);
  });

  test('every resume passes the billing admission first: refused, nothing is resumed (on the first read or after the 409)', async () => {
    let calls = fake({ status: 'paused', refuseUntilResume: true });
    expect(await platinum.mintCdpUrlForUse('brw_1', 600, { status: 'paused', admit: unfunded }).catch((e) => e.status)).toBe(402);
    expect(calls).toEqual([]);
    calls = fake({ status: 'paused', refuseUntilResume: true });
    expect(await platinum.mintCdpUrlForUse('brw_1', 600, { status: 'running', admit: unfunded }).catch((e) => e.status)).toBe(402);
    expect(calls).toEqual(['POST /v1/browsers/brw_1/cdp-url', 'GET /v1/browsers/brw_1']);
  });

  test('a status that cannot be read never resumes: the 409 stays a retry', async () => {
    const calls: string[] = [];
    platinum.setPlatinumBrowsersFetchForTests(async (url, init) => {
      const path = new URL(url).pathname;
      calls.push(`${init?.method ?? 'GET'} ${path}`);
      if (path.endsWith('/cdp-url')) return Response.json({ error: 'resume the browser first', code: 'browser_not_running' }, { status: 409 });
      return Response.json({ error: 'boom' }, { status: 500 });
    });
    const refused = await platinum.mintCdpUrlForUse('brw_1', 600, { status: null, admit: funded }).catch((error) => error);
    expect(platinum.notReadyYet(refused)).toBe(true);
    expect(calls.some((c) => c.endsWith('/resume'))).toBe(false);
  });

  test('a running browser that is still starting is not resumed: the 409 stays a retry', async () => {
    const calls = fake({ status: 'running', refuseUntilResume: true });
    const refused = await platinum.mintCdpUrlForUse('brw_1', 600, { status: 'running', admit: funded }).catch((error) => error);
    expect(platinum.notReadyYet(refused)).toBe(true);
    expect(calls).toEqual(['POST /v1/browsers/brw_1/cdp-url', 'GET /v1/browsers/brw_1']);
  });
});

describe('a hand-off that ended without the person is offered again once, and the person is told', () => {
  test('timeout and a stopped browser both re-offer the card; a second timeout stops', async () => {
    const { browserRequestEndedPrompt } = await import('./handoff');
    const timeout = browserRequestEndedPrompt('Enter the code sent to your phone', 'timeout');
    expect(timeout).toContain('call request_human again with the same reason');
    expect(timeout).toContain('tell them in one line that the earlier one expired');
    expect(timeout).toContain('if you already asked again once, tell the person what you still need from them and stop');
    const stopped = browserRequestEndedPrompt('Enter the code sent to your phone', 'browser_stopped');
    expect(stopped).toContain('call request_human again with the same reason');
    expect(stopped).toContain('the earlier card expired');
  });
});
