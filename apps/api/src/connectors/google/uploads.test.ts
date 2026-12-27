import { describe, expect, test } from 'bun:test';
import { createGoogleClient, type GoogleFetch } from './client';
import { DOCS_TOOLS } from './docs';
import { DRIVE_TOOLS } from './drive';

const GOOGLE_TOOLS = { docs: DOCS_TOOLS, drive: DRIVE_TOOLS };

for (const [service, name, field] of [['docs', 'upload_drive_file', 'file'], ['drive', 'upload_file', 'file_to_upload']] as const) {
  describe(`${service} uploads`, () => {
    for (const size of [12, 5 * 1024 * 1024, 5 * 1024 * 1024 + 1]) {
      test(`${size} bytes retain their contents`, async () => {
        const bytes = Buffer.alloc(size, 173);
        const calls: Array<{ url: URL; init: RequestInit }> = [];
        const fetchImpl: GoogleFetch = async (input, init) => {
          const url = new URL(input);
          calls.push({ url, init });
          if (url.searchParams.get('uploadType') === 'resumable') return new Response(null, { headers: { Location: 'https://www.googleapis.com/upload/drive/v3/files?upload_id=synthetic' } });
          return Response.json({ id: 'synthetic', name: 'sample.bin' });
        };
        const tool = GOOGLE_TOOLS[service].find((item) => item.name === name);
        if (!tool) throw new Error(`missing ${name}`);
        await tool.run({ [field]: { filename: 'sample.bin', content: bytes.toString('base64') } }, { google: createGoogleClient({ token: 'synthetic', fetchImpl }) });
        if (size > 5 * 1024 * 1024) {
          expect(calls).toHaveLength(2);
          expect(calls[0]?.url.searchParams.get('uploadType')).toBe('resumable');
          expect(calls[1]?.init.method).toBe('PUT');
          expect(Buffer.from(new Uint8Array(await new Response(calls[1]?.init.body).arrayBuffer()))).toEqual(bytes);
        } else {
          expect(calls).toHaveLength(1);
          expect(calls[0]?.url.searchParams.get('uploadType')).toBe('multipart');
          const body = Buffer.from(await new Response(calls[0]?.init.body).arrayBuffer());
          expect(body.includes(bytes)).toBe(true);
        }
      });
    }
  });
}

for (const stage of ['initiation', 'upload'] as const) {
  test(`upstream ${stage} errors surface to the caller`, async () => {
    const google = createGoogleClient({ token: 'synthetic', fetchImpl: async (url) => {
      if (stage === 'upload' && !url.includes('upload_id')) return new Response(null, { headers: { Location: 'https://www.googleapis.com/upload/drive/v3/files?upload_id=test' } });
      return Response.json({ error: { message: 'synthetic rejection' } }, { status: 400 });
    } });
    await expect(google.upload({ method: 'POST', url: 'https://www.googleapis.com/upload/drive/v3/files', body: {} }, { contentType: 'application/octet-stream', data: new Uint8Array([1]) })).rejects.toThrow('synthetic rejection');
  });
}

for (const location of [null, 'https://untrusted.example/upload', 'http://www.googleapis.com/upload']) {
  test(`invalid session location ${location} never receives media or credentials`, async () => {
    let calls = 0;
    const google = createGoogleClient({ token: 'synthetic', fetchImpl: async () => {
      calls++;
      return new Response(null, { headers: location ? { Location: location } : {} });
    } });
    await expect(google.upload({ method: 'POST', url: 'https://www.googleapis.com/upload/drive/v3/files', body: {} }, { contentType: 'text/plain', data: new Uint8Array([1]) })).rejects.toThrow();
    expect(calls).toBe(1);
  });
}

test('Drive replacement keeps metadata, conversion media type and query options', async () => {
  const calls: Array<{ url: URL; init: RequestInit }> = [];
  const google = createGoogleClient({ token: 'synthetic', fetchImpl: async (input, init) => {
    calls.push({ url: new URL(input), init });
    return calls.length === 1
      ? new Response(null, { headers: { Location: 'https://www.googleapis.com/upload/drive/v3/files?upload_id=test' } })
      : Response.json({ id: 'existing' });
  } });
  const tool = DRIVE_TOOLS.find((item) => item.name === 'resumable_upload');
  if (!tool) throw new Error('missing resumable_upload');
  await tool.run({ file_id: 'existing', metadata: { name: 'converted', mimeType: 'application/vnd.google-apps.document' }, queryParams: { ocrLanguage: 'en' }, file_to_upload: { filename: 'source.html', content_type: 'application/vnd.google-apps.document', content: Buffer.alloc(5 * 1024 * 1024 + 1, 120).toString('base64') } }, { google });
  expect(calls[0]?.init.method).toBe('PATCH');
  expect(calls[0]?.url.pathname).toEndWith('/existing');
  expect(calls[0]?.url.searchParams.get('ocrLanguage')).toBe('en');
  expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ name: 'converted', mimeType: 'application/vnd.google-apps.document' });
  expect(new Headers(calls[0]?.init.headers).get('X-Upload-Content-Type')).toBe('text/html');
  expect(new Headers(calls[1]?.init.headers).get('Content-Type')).toBe('text/html');
});

test('native MCP dispatch returns the completed upload result for both services', async () => {
  const { dispatchGoogleMcp } = await import('./server');
  for (const [service, name, field] of [['docs', 'upload_drive_file', 'file'], ['drive', 'upload_file', 'file_to_upload']] as const) {
    const request = new Request(`https://google.mcp.kortix.com/${service}`, {
      method: 'POST', headers: { Authorization: 'Bearer synthetic', 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { [field]: { filename: 'synthetic.bin', content: Buffer.alloc(5 * 1024 * 1024 + 1, 23).toString('base64') } } } }),
    });
    const result = await dispatchGoogleMcp(request, { fetchImpl: async (url) => new URL(url).searchParams.has('upload_id')
      ? Response.json({ id: 'completed-synthetic' })
      : new Response(null, { headers: { Location: 'https://www.googleapis.com/upload/drive/v3/files?upload_id=test' } }) });
    const body = await result.json();
    expect(body.result.isError).toBeUndefined();
    expect(body.result.structuredContent.id).toBe('completed-synthetic');
  }
});
