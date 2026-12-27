import { describe, expect, test } from 'bun:test';

import { KORTIX_SESSION_PRESENT_COOKIE, KORTIX_SUPABASE_AUTH_COOKIE } from './constants';
import {
  isSessionCookieName,
  requestIsHttps,
  sessionCookieOptions,
  sessionPresenceWrite,
} from './session-cookie-options';

const headers = (values: Record<string, string>) => new Headers(values);

describe('sessionCookieOptions (CASA ASVS 2.3.2)', () => {
  test('the session cookie is HttpOnly and SameSite=Lax, Secure on HTTPS', () => {
    expect(sessionCookieOptions(false, true)).toEqual({ path: '/', sameSite: 'lax', secure: true, httpOnly: true });
    expect(sessionCookieOptions(false, false)).toEqual({ path: '/', sameSite: 'lax', secure: false, httpOnly: true });
  });

  test('the Kortix in Chrome side panel keeps its partitioned cookie, also HttpOnly', () => {
    expect(sessionCookieOptions(true, false)).toEqual({
      path: '/',
      sameSite: 'none',
      secure: true,
      partitioned: true,
      httpOnly: true,
    });
  });
});

describe('requestIsHttps', () => {
  test('the forwarded scheme decides, client hop first', () => {
    expect(requestIsHttps(headers({ 'x-forwarded-proto': 'https' }))).toBe(true);
    expect(requestIsHttps(headers({ 'x-forwarded-proto': 'https, http' }))).toBe(true);
    // Next dev stamps http on a plain-HTTP local stack.
    expect(requestIsHttps(headers({ 'x-forwarded-proto': 'http' }))).toBe(false);
  });

  test("Cloudflare's cf-visitor decides when the proxy dropped x-forwarded-proto", () => {
    expect(requestIsHttps(headers({ 'cf-visitor': '{"scheme":"https"}' }))).toBe(true);
    expect(requestIsHttps(headers({ 'cf-visitor': '{"scheme":"http"}' }))).toBe(false);
  });
});

describe('the session presence hint', () => {
  test('names the session cookie and its chunks, never the PKCE verifier', () => {
    expect(isSessionCookieName(KORTIX_SUPABASE_AUTH_COOKIE)).toBe(true);
    expect(isSessionCookieName(`${KORTIX_SUPABASE_AUTH_COOKIE}.0`)).toBe(true);
    expect(isSessionCookieName(`${KORTIX_SUPABASE_AUTH_COOKIE}.12`)).toBe(true);
    expect(isSessionCookieName(`${KORTIX_SUPABASE_AUTH_COOKIE}-code-verifier`)).toBe(false);
    expect(isSessionCookieName(`${KORTIX_SUPABASE_AUTH_COOKIE}.x`)).toBe(false);
  });

  test('follows a session write: present on a set, expired on a removal-only batch', () => {
    const set = sessionPresenceWrite(
      [
        { name: `${KORTIX_SUPABASE_AUTH_COOKIE}.1`, value: '', options: { maxAge: 0 } },
        { name: `${KORTIX_SUPABASE_AUTH_COOKIE}.0`, value: 'base64-x', options: { maxAge: 100 } },
      ],
      false,
      true,
    );
    expect(set?.name).toBe(KORTIX_SESSION_PRESENT_COOKIE);
    expect(set?.value).toBe('1');
    expect(set?.options.maxAge).toBeGreaterThan(0);
    // Script-readable on purpose: it carries no token.
    expect((set?.options as { httpOnly?: boolean }).httpOnly).toBeUndefined();

    const cleared = sessionPresenceWrite(
      [{ name: KORTIX_SUPABASE_AUTH_COOKIE, value: '', options: { maxAge: 0 } }],
      false,
      true,
    );
    expect(cleared?.value).toBe('');
    expect(cleared?.options.maxAge).toBe(0);
  });

  test('a batch that touches only the PKCE verifier leaves the hint alone', () => {
    expect(
      sessionPresenceWrite([{ name: `${KORTIX_SUPABASE_AUTH_COOKIE}-code-verifier`, value: 'v' }], false, true),
    ).toBeNull();
  });
});
