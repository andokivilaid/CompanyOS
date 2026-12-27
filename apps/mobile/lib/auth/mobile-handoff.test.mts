import { expect, test } from 'bun:test';

import { exchangeMobileHandoff, readMobileHandoffCode } from './mobile-handoff';

const VERIFIER = 'v'.repeat(43);
const STATE = `opaque.${'A'.repeat(43)}`;

test('reads the handoff code from the callback query or fragment, never a session token', () => {
  expect(readMobileHandoffCode('kortix://auth/callback?state=s&handoff_code=one-time')).toBe('one-time');
  expect(readMobileHandoffCode('https://kortix.com/auth/callback?mobile_callback=1&handoff_code=one-time')).toBe('one-time');
  expect(readMobileHandoffCode('kortix://auth/callback?state=s#handoff_code=one-time')).toBe('one-time');
  expect(readMobileHandoffCode('kortix://auth/callback?access_token=a&refresh_token=r')).toBeNull();
  expect(readMobileHandoffCode('not a url')).toBeNull();
});

test('exchanges the one-time code with the PKCE verifier and returns the session', async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return Response.json({
      session: { access_token: 'synthetic-access', refresh_token: 'synthetic-refresh' },
      user: { id: 'u1' },
    });
  }) as typeof fetch;

  const result = await exchangeMobileHandoff({
    apiUrl: 'https://api.example.test/v1/',
    code: 'one-time',
    codeVerifier: VERIFIER,
    state: STATE,
    fetchImpl,
  });

  expect(result).toEqual({
    session: { access_token: 'synthetic-access', refresh_token: 'synthetic-refresh' },
    error: null,
  });
  expect(calls[0].url).toBe('https://api.example.test/v1/auth/mobile-handoff/exchange');
  expect(JSON.parse(String(calls[0].init?.body))).toEqual({
    code: 'one-time',
    code_verifier: VERIFIER,
    state: STATE,
  });
});

test('a refused exchange answers the API error and never fabricates a session', async () => {
  const fetchImpl = (async () =>
    Response.json(
      { error: 'invalid_grant', error_description: 'This sign-in handoff was already used' },
      { status: 400 },
    )) as typeof fetch;
  const result = await exchangeMobileHandoff({
    apiUrl: 'https://api.example.test/v1',
    code: 'one-time',
    codeVerifier: VERIFIER,
    state: STATE,
    fetchImpl,
  });
  expect(result.session).toBeNull();
  expect(result.error?.code).toBe('invalid_grant');
  expect(result.error?.message).toContain('already used');
});

test('an invalid verifier is refused before any network call', async () => {
  let called = false;
  const fetchImpl = (async () => {
    called = true;
    return Response.json({});
  }) as typeof fetch;
  const result = await exchangeMobileHandoff({
    apiUrl: 'https://api.example.test/v1',
    code: 'one-time',
    codeVerifier: 'short',
    state: STATE,
    fetchImpl,
  });
  expect(result.session).toBeNull();
  expect(result.error?.message).toBeTruthy();
  expect(called).toBe(false);
});
