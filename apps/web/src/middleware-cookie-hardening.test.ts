import { afterEach, describe, expect, test } from 'bun:test';
import { NextRequest } from 'next/server';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import {
  ENVIRONMENT_ACCESS_COOKIE,
  ENVIRONMENT_PROTECTION_USERNAME,
} from '@/lib/environment-protection';
import { AUTH_BOUNCE_COOKIE } from '@kortix/ui/internal/lib/onboarding/landing-destination';
import { SESSION_ENDED_COOKIE } from '@/lib/auth/session-expiry';
import { KORTIX_SUPABASE_AUTH_COOKIE } from '@/lib/supabase/constants';
import { middleware } from './middleware';

/**
 * JAY: Task 8. Three independent cookie-hardening fixes on the auth surface:
 *
 *  1. The Supabase session cookie, and the auth-bounce cookie, were written
 *     WITHOUT `Secure` on production HTTPS — `@supabase/ssr` never adds it
 *     itself (grepped its installed `dist/`: zero matches for `secure`).
 *  2. `__Secure-kortix_test_access` was the only `Domain`-scoped cookie in
 *     the repo (`.kortix.com`), so dev's middleware wrote a cookie that was
 *     also sent to staging, prod, and api.kortix.com.
 *
 * `kortix_auth_bounce` and `__Secure-kortix_test_access` are both set
 * unconditionally by middleware's own code (no Supabase network call in the
 * path that sets them), so both are driven through the REAL middleware —
 * same pattern as `middleware-auth-bounce.test.ts` ("no Supabase mock"). The
 * three `@supabase/ssr` `cookieOptions.secure` sites cannot be driven this
 * way: the actual `Set-Cookie` only happens deep inside that SDK's own
 * refresh-cookie logic, reachable only against a live Supabase session — so
 * those are covered by a source assertion instead (this file's last
 * `describe`), matching this repo's documented preference (behavioral where
 * possible, source assertion — comments stripped first — where it is not).
 */

const FOREIGN_PROJECT = '/workspaces/319395c1-9c3f-41b4-ac6c-9539a12dbb7c';

function setCookieFor(response: Response, name: string): string | undefined {
  return response.headers.getSetCookie().find((value) => value.startsWith(`${name}=`));
}

// Next's bundled types declare `NODE_ENV` readonly on `ProcessEnv`. It is
// still an ordinary, writable string at runtime — the same escape hatch
// `middleware.ts` itself uses (`Reflect.get(process.env, ...)`) for other
// dynamically-read vars.
const env = process.env as Record<string, string | undefined>;
const originalNodeEnv = env.NODE_ENV;

afterEach(() => {
  // `process.env` is a single shared object across every file bun test runs
  // in this process (no `--isolate` at HEAD — see the repo's own test
  // isolation notes). Every mutated var is restored exactly, every test,
  // regardless of pass/fail.
  if (originalNodeEnv === undefined) delete env.NODE_ENV;
  else env.NODE_ENV = originalNodeEnv;
  delete env.WEB_PROTECTION_ENABLED;
  delete env.WEB_PROTECTION_PASSWORD;
});

describe('kortix_auth_bounce: Secure on production HTTPS', () => {
  test('carries Secure when NODE_ENV=production', async () => {
    env.NODE_ENV = 'production';
    const request = new NextRequest(new Request(`https://dev.kortix.com${FOREIGN_PROJECT}`));

    const response = await middleware(request);

    const cookie = setCookieFor(response, AUTH_BOUNCE_COOKIE);
    expect(cookie).toBeDefined();
    expect(cookie).toContain('Secure');
  });

  test("control: omits Secure outside production (matches bun test's own NODE_ENV=test)", async () => {
    env.NODE_ENV = 'test';
    const request = new NextRequest(new Request(`https://dev.kortix.com${FOREIGN_PROJECT}`));

    const response = await middleware(request);

    const cookie = setCookieFor(response, AUTH_BOUNCE_COOKIE);
    expect(cookie).toBeDefined();
    expect(cookie).not.toContain('Secure');
  });
});

describe('kortix_session_ended: Secure and HttpOnly on production HTTPS', () => {
  test('the bounce of a request that carried a session sets the marker with both flags', async () => {
    env.NODE_ENV = 'production';
    const request = new NextRequest(new Request(`https://dev.kortix.com${FOREIGN_PROJECT}`));
    // An expired session: the bounce needs no Supabase call (KRTX-2111).
    const session = { access_token: 'synthetic', refresh_token: 'synthetic', expires_at: 1 };
    request.cookies.set(
      KORTIX_SUPABASE_AUTH_COOKIE,
      `base64-${Buffer.from(JSON.stringify(session)).toString('base64url')}`,
    );

    const cookie = setCookieFor(await middleware(request), SESSION_ENDED_COOKIE);
    expect(cookie).toContain('Secure');
    expect(cookie).toContain('HttpOnly');
  });
});

describe('__Secure-kortix_test_access: never minted on an open path', () => {
  test('the exempted auth callback response sets no access cookie and no Basic challenge', async () => {
    process.env.WEB_PROTECTION_ENABLED = 'true';
    process.env.WEB_PROTECTION_PASSWORD = 'test-protection-pw';

    const response = await middleware(
      new NextRequest(new Request('https://dev.kortix.com/auth/callback?code=_some_code')),
    );

    // The callback path is exempt from the gate, so it must not 401 — and it
    // must not hand out the access cookie either: the cookie value IS the
    // gate credential, and minting it on an open path would open every other
    // path.
    expect(response.status).not.toBe(401);
    expect(setCookieFor(response, ENVIRONMENT_ACCESS_COOKIE)).toBeUndefined();
    expect(response.headers.get('www-authenticate')).toBeNull();
  });

  test('a gated path next to it still challenges', async () => {
    process.env.WEB_PROTECTION_ENABLED = 'true';
    process.env.WEB_PROTECTION_PASSWORD = 'test-protection-pw';

    const response = await middleware(
      new NextRequest(new Request('https://dev.kortix.com/workspaces')),
    );

    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toContain('Basic');
  });
});

describe('__Secure-kortix_test_access: host-only, no Domain', () => {
  function basicAuthRequest(path: string): NextRequest {
    const credentials = Buffer.from(
      `${ENVIRONMENT_PROTECTION_USERNAME}:test-protection-pw`,
    ).toString('base64');
    return new NextRequest(
      new Request(`https://dev.kortix.com${path}`, {
        headers: { authorization: `Basic ${credentials}` },
      }),
    );
  }

  test('a valid Basic-auth request mints the cookie WITHOUT a Domain attribute', async () => {
    process.env.WEB_PROTECTION_ENABLED = 'true';
    process.env.WEB_PROTECTION_PASSWORD = 'test-protection-pw';

    const response = await middleware(basicAuthRequest('/help'));

    const cookie = setCookieFor(response, ENVIRONMENT_ACCESS_COOKIE);
    expect(cookie).toBeDefined();
    // Host-only: no Domain attribute at all — not even the origin's own host,
    // since RFC 6265 host-only cookies simply omit the attribute.
    expect(cookie?.toLowerCase()).not.toContain('domain=');
    // Every other attribute this cookie is supposed to carry stays intact —
    // this proves the fix removed exactly `Domain`, not the whole options
    // object.
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('Secure');
    expect(cookie?.toLowerCase()).toContain('samesite=lax');
  });
});

describe('the Supabase session cookie is written only by the server, HttpOnly', () => {
  // Cannot be driven behaviorally (see file doc comment) — `@supabase/ssr`
  // only writes this cookie from inside its own token-refresh logic, which
  // needs a live Supabase session. The attributes come from
  // `sessionCookieOptions` (asserted in `lib/supabase/session-cookie-options.test.ts`);
  // these source assertions pin that every writer uses it. Comments are
  // stripped first, line comments before block comments: `middleware.ts` has
  // `//` comments with path globs like `/auth/*` that would otherwise read as
  // a block-comment open.
  function stripComments(source: string): string {
    return source.replace(/(^|[^:])\/\/.*$/gm, '$1').replace(/\/\*[\s\S]*?\*\//g, '');
  }
  const read = (path: string) => stripComments(readFileSync(resolve(import.meta.dir, path), 'utf8'));

  test('lib/supabase/server.ts: the createServerClient() cookieOptions are the HttpOnly session options', () => {
    expect(read('lib/supabase/server.ts')).toContain('...sessionCookieOptions(panel, secure),');
  });

  test('middleware.ts: the createServerClient() cookieOptions are the HttpOnly session options', () => {
    expect(read('middleware.ts')).toContain('...sessionCookieOptions(panelRequest, requestIsHttps(request.headers)),');
  });

  test('lib/supabase/client.ts: the browser client never writes a cookie', () => {
    const source = read('lib/supabase/client.ts');
    expect(source).not.toContain('createBrowserClient');
    expect(source).not.toContain('document.cookie');
  });
});
