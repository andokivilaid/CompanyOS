import { afterAll, expect, mock, test } from 'bun:test';
const realDb = await import('../shared/db');
mock.module('../shared/db', () => ({ ...realDb, db: { select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ projectId: 'project' }] }) }) }) } }));
const { runTool } = await import('./index');
afterAll(() => mock.restore());
const session = '00000000-0000-4000-8000-000000000001';
for (const binary of [false, true]) {
  for (const upload of [false, true]) {
    test(`${upload ? 'upload' : 'read'} expands home and preserves ${binary ? 'binary' : 'text'} bytes`, async () => {
      const paths: string[] = [];
      const bytes = binary ? new Uint8Array([0, 255, 42]) : new TextEncoder().encode('héllo');
      const result = await runTool({ authorization: 'Bearer synthetic', origin: 'http://api.test', headers: new Headers(), deadline: Date.now() + 55_000, dispatch: async (request) => {
        const url = new URL(request.url); paths.push(url.pathname);
        if (url.pathname.endsWith(`/sessions/${session}`)) return Response.json({ sandbox_url: '/v1/p/synthetic/8000' });
        if (url.pathname.endsWith('/kortix/env-rpc')) return Response.json({ ok: true, value: { stdout: '/home/synthetic', stderr: '', exitCode: 0 } });
        if (url.pathname.endsWith('/file/content')) { expect(url.searchParams.get('path')).toBe('/home/synthetic/data'); return Response.json({ type: binary ? 'binary' : 'text', content: binary ? Buffer.from(bytes).toString('base64') : 'héllo', mimeType: 'application/octet-stream', size: bytes.length }); }
        if (url.pathname.endsWith('/attachments')) { expect(new Uint8Array(await request.arrayBuffer())).toEqual(bytes); return Response.json({ ref: 'synthetic-attachment' }); }
        throw new Error(`unexpected ${url.pathname}`);
      } }, upload ? 'upload_connector_attachment' : 'read_file', { session_id: session, path: '~/data', project_id: '00000000-0000-4000-8000-000000000002', connector: 'gmail', filename: 'data' });
      expect(result.isError).not.toBe(true);
      expect(JSON.stringify(result)).toContain(upload ? 'synthetic-attachment' : binary ? 'AP8q' : 'héllo');
      expect(paths.filter((path) => path.endsWith('/file/content'))).toHaveLength(1);
    });
  }
}
for (const upload of [false, true]) test(`${upload ? 'upload' : 'read'} preserves session denial`, async () => {
  const paths: string[] = [];
  const result = await runTool({ authorization: 'Bearer synthetic', origin: 'http://api.test', headers: new Headers(), deadline: Date.now() + 55_000, dispatch: async (request) => { paths.push(new URL(request.url).pathname); return Response.json({ error: 'Forbidden' }, { status: 403 }); } }, upload ? 'upload_connector_attachment' : 'read_file', { session_id: session, path: '~/data', project_id: '00000000-0000-4000-8000-000000000002', connector: 'gmail', filename: 'data' });
  expect(result.isError).toBe(true); expect(JSON.stringify(result)).toContain('403'); expect(paths).toHaveLength(1);
});
for (const upload of [false, true]) test(`${upload ? 'upload' : 'read'} wakes a stopped sandbox once`, async () => {
  const paths: string[] = [];
  const result = await runTool({ authorization: 'Bearer synthetic', origin: 'http://api.test', headers: new Headers(), deadline: Date.now() + 55_000, dispatch: async (request) => {
    const path = new URL(request.url).pathname; paths.push(path);
    if (path.endsWith(`/sessions/${session}`)) return Response.json({ sandbox_url: null });
    if (path.endsWith('/start')) return Response.json({ runtime_url: '/v1/p/synthetic/8000' });
    if (path.endsWith('/file/content')) return Response.json({ type: 'text', content: 'awake', size: 5 });
    if (path.endsWith('/attachments')) return Response.json({ ref: 'awake' });
    throw new Error(`unexpected ${path}`);
  } }, upload ? 'upload_connector_attachment' : 'read_file', { session_id: session, path: '/workspace/data', project_id: '00000000-0000-4000-8000-000000000002', connector: 'gmail', filename: 'data' });
  expect(result.isError).not.toBe(true); expect(JSON.stringify(result)).toContain('awake'); expect(paths.filter((path) => path.endsWith('/start'))).toHaveLength(1);
});
