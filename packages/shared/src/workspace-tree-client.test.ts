import { afterEach, describe, expect, test } from 'bun:test';
import { sessionTreeSource, SessionTreeApiError } from './workspace-tree-client';

const servers: Array<{ stop(force?: boolean): void }> = [];
afterEach(() => void servers.splice(0).forEach((server) => server.stop(true)));
function serve(handler: (req: Request) => Response | Promise<Response>) {
  const seen: Array<{ url: string; auth: string | null; body: string }> = [];
  const server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      seen.push({ url: new URL(req.url).pathname + new URL(req.url).search, auth: req.headers.get('authorization'), body: await req.text() });
      return handler(req);
    },
  });
  servers.push(server);
  return { origin: `http://127.0.0.1:${server.port}`, seen };
}
const source = (apiUrl: string, extra = {}) => sessionTreeSource({ apiUrl, workspaceId: 'w1', sessionId: 's1', token: 'tok', ...extra });
async function text(stream: AsyncIterable<Uint8Array>) {
  const parts: Uint8Array[] = [];
  for await (const part of stream) parts.push(part);
  return Buffer.concat(parts).toString();
}
const V = `vc_${'0'.repeat(25)}1`;
const K = 'a'.repeat(64);

describe('sessionTreeSource', () => {
  test('asks the session route with the credential, for an API URL with or without /v1', async () => {
    const api = serve(() => Response.json({ status: 'current', version: V, view: K }));
    for (const url of [api.origin, `${api.origin}/v1`, `${api.origin}/v1/`]) expect(await source(url).ask({ since: V, view: K })).toEqual({ status: 'current', version: V, view: K });
    expect(api.seen).toEqual(Array(3).fill({ url: '/v1/workspaces/w1/sessions/s1/config-tree', auth: 'Bearer tok', body: JSON.stringify({ since: V, view: K }) }));
  });

  test('404 is no tree; any other refusal is an error with its code and its wait', async () => {
    expect(await source(serve(() => new Response('x', { status: 404 })).origin).ask({})).toBeNull();
    const busy = serve(() => Response.json({ error: 'busy', code: 'config_tree_building' }, { status: 503, headers: { 'Retry-After': '3' } }));
    const error = await source(busy.origin).ask({}).catch((e) => e);
    expect(error).toBeInstanceOf(SessionTreeApiError);
    expect(error).toMatchObject({ status: 503, code: 'config_tree_building', retryAfterMs: 3000, message: 'busy' });
  });

  test('an answer that is not the contract is an error, never a tree', async () => {
    const api = serve(() => Response.json({ status: 'full', version: V }));
    await expect(source(api.origin).ask({})).rejects.toBeInstanceOf(SessionTreeApiError);
  });

  test('the archive follows one redirect and gives the store no credential', async () => {
    const store = serve(() => new Response('bytes'));
    const api = serve(() => Response.redirect(`${store.origin}/signed?x=1`, 302));
    expect(await text(await source(api.origin).archive('/v1/a?version=1'))).toBe('bytes');
    expect(api.seen[0]).toMatchObject({ url: '/v1/a?version=1', auth: 'Bearer tok' });
    expect(store.seen[0]).toMatchObject({ url: '/signed?x=1', auth: null });
  });

  test('an archive address outside the API is refused before any request', async () => {
    const other = serve(() => new Response('x'));
    for (const url of [`${other.origin}/v1/a`, '//evil.test/v1/a', '/other']) await expect(source('http://127.0.0.1:1').archive(url)).rejects.toThrow('not an API path');
    expect(other.seen).toEqual([]);
  });

  test('a body that stalls ends in an error', async () => {
    const api = serve(() => new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode('a')) })));
    const stream = await source(api.origin, { archiveTimeoutMs: 80 }).archive('/v1/a');
    await expect(text(stream)).rejects.toThrow();
  });
});
