import { afterEach, describe, expect, test } from 'bun:test';
import { NextRequest } from 'next/server';

import { middleware } from './middleware';

const ORIGIN = 'http://localhost:3000';
// Next's types declare NODE_ENV readonly; it is a normal writable string at
// runtime, the same escape hatch middleware-cookie-hardening.test.ts uses.
const env = process.env as Record<string, string | undefined>;
const originalNodeEnv = env.NODE_ENV;

afterEach(() => {
  if (originalNodeEnv === undefined) delete env.NODE_ENV;
  else env.NODE_ENV = originalNodeEnv;
});

function request(path: string): NextRequest {
  return new NextRequest(new Request(`${ORIGIN}${path}`));
}

describe('/debug visual harnesses', () => {
  test('a production build answers 404 for /debug and every harness page', async () => {
    env.NODE_ENV = 'production';
    for (const path of [
      '/debug',
      '/debug/',
      '/debug/tools',
      '/en/debug/session-fixture?view=compact',
      '/fr/debug/session-fixture',
    ]) {
      const response = await middleware(request(path));
      expect(response.status, path).toBe(404);
      expect(response.headers.get('location'), path).toBeNull();
      expect(response.headers.get('x-middleware-rewrite'), path).toBeNull();
    }
  });

  test('the development server serves every harness page publicly', async () => {
    env.NODE_ENV = 'development';
    for (const [path, rewrite] of [
      ['/debug', '/en/debug'],
      ['/debug/tools', '/en/debug/tools'],
      ['/en/debug/session-fixture?view=compact', '/en/debug/session-fixture?view=compact'],
      ['/fr/debug/session-fixture', '/fr/debug/session-fixture'],
    ] as const) {
      const response = await middleware(request(path));
      expect(response.status, path).not.toBe(404);
      expect(response.headers.get('location'), path).toBeNull();
      expect(response.headers.get('x-middleware-rewrite'), path).toBe(`${ORIGIN}${rewrite}`);
    }
  });
});
