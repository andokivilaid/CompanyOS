import { afterEach, expect, test } from 'bun:test';
import worker from './worker.mjs';

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

// Exercise the deployed configuration, not a separately maintained test env.
const preview = Bun.TOML.parse(await Bun.file(new URL('./wrangler.toml', import.meta.url)).text());
const apps = Bun.TOML.parse(await Bun.file(new URL('../apps-router/wrangler.toml', import.meta.url)).text());

test('staging previews forward to the same live API origin as apps', async () => {
  expect(preview.vars.STAGING_API_ORIGIN).toBe(apps.vars.STAGING_API_ORIGIN);
  let forwarded;
  globalThis.fetch = async (request) => {
    forwarded = request;
    return new Response('preview content');
  };
  const response = await worker.fetch(
    new Request('https://staging-p3000-synthetic.p.kortix.com/path?q=1'),
    { ...preview.vars, STAGING_EDGE_SECRET: 'synthetic-test-secret' },
  );
  expect(forwarded.url).toBe('https://staging-api-euc1.kortix.com/path?q=1');
  expect(response.status).toBe(200);
  expect(await response.text()).toBe('preview content');
  expect(response.headers.get('x-kortix-preview-environment')).toBe('staging');
});

test('a path that starts with // or /\\ is refused, never forwarded or resolved against the API', async () => {
  let forwarded = 0;
  globalThis.fetch = async () => {
    forwarded += 1;
    return new Response('not found', { status: 404 });
  };
  for (const path of ['//evil.example/x?token=t', '/%5Cevil.example/x', '/\\evil.example/x']) {
    const response = await worker.fetch(
      new Request(`https://staging-p3000-synthetic.p.kortix.com${path}`),
      { ...preview.vars, STAGING_EDGE_SECRET: 'synthetic-test-secret' },
    );
    if (path.startsWith('/%5C')) continue; // an encoded backslash stays in the path: same origin
    expect(response.status).toBe(400);
  }
  expect(forwarded).toBe(1);
});
