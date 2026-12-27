import { expect, mock, test } from 'bun:test';
import { OpenAPIHono } from '@hono/zod-openapi';
import { parseManifestText, resolveManifestImports } from '@kortix/manifest-schema';

const captured: unknown[] = [];
mock.module('../lib/sentry', () => ({
  captureException: (error: unknown) => captured.push(error),
  isSentryIgnoredError: () => false,
}));
const { installHttpErrors } = await import('../http-errors');

for (const [name, content] of [
  ['unsupported key', 'policies: {}\n'],
  ['invalid collection', 'agents: []\n'],
]) {
  test(`invalid manifest import (${name}) answers a non-paging 409`, async () => {
    captured.length = 0;
    const app = new OpenAPIHono();
    installHttpErrors(app);
    app.get('/config', async (c) => {
      const resolved = await resolveManifestImports(
        { path: 'kortix.yaml', raw: parseManifestText('imports: [team.yaml]\n') },
        { list: async () => [{ path: 'team.yaml' }], read: async () => content ?? '' },
      );
      return c.json(resolved.raw);
    });
    const response = await app.request('/config');
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      code: 'manifest_invalid', error: expect.stringContaining('team.yaml'),
    });
    expect(captured).toHaveLength(0);
  });
}

test('an unexpected failure remains a paging 500', async () => {
  captured.length = 0;
  const app = new OpenAPIHono();
  installHttpErrors(app);
  app.get('/config', () => { throw new Error('unexpected manifest reader failure'); });
  expect((await app.request('/config')).status).toBe(500);
  expect(captured).toHaveLength(1);
});
