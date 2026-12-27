/**
 * The upload type policy where a file enters a running session
 * (`/v1/p/{sandbox}/8000/file/*`). The types themselves are tested in
 * `packages/shared/src/upload-types/upload-types.test.ts`; this covers which
 * name a part is checked under. Flow UPL-1 cannot: it runs without a sandbox.
 */
import { describe, expect, test } from 'bun:test';
import { refuseDaemonUpload } from './upload-type-gate';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC', 'base64');
const HTML = Buffer.from('<!doctype html><script>1</script>');
const ELF = Buffer.concat([Buffer.from([0x7f]), Buffer.from('ELF'), Buffer.from([2, 1, 1, 0]), Buffer.alloc(56)]);
const uuid = '00000000-0000-4000-8000-000000000001';

async function send(path: string, parts: Record<string, string | File> | Array<[string, string | File]>, port = 8000) {
  const form = new FormData();
  for (const [key, value] of Array.isArray(parts) ? parts : Object.entries(parts)) form.append(key, value);
  const request = new Request('http://proxy.test/', { method: 'POST', body: form });
  const response = await refuseDaemonUpload({ port, method: 'POST', path, headers: request.headers, body: await request.arrayBuffer(), origin: '' });
  return response ? { status: response.status, ...((await response.json()) as { code: string; message: string }) } : null;
}
const upload = (name: string, bytes: Buffer) => send('/file/upload', { path: '/workspace', file: new File([new Uint8Array(bytes)], name) });

describe('refuseDaemonUpload', () => {
  test('forwards a file whose content fits its name', async () => {
    expect(await upload('photo.png', PNG)).toBeNull();
    expect(await upload('page.html', HTML)).toBeNull();
  });

  test('refuses a program and a disguised page', async () => {
    expect(await upload('photo.png', ELF)).toMatchObject({ status: 415, code: 'upload_type_blocked' });
    expect(await upload('photo.png', HTML)).toMatchObject({ status: 415, code: 'upload_content_mismatch' });
  });

  // The client renames the file to its real name after the upload.
  test.each([`.photo.png.kortix-cp-${uuid}`, '.photo.png.kortix-write-ab12cd'])('checks the temporary name %s as photo.png', async (name) => {
    expect(await upload(name, PNG)).toBeNull();
    const refused = await upload(name, HTML);
    expect(refused).toMatchObject({ status: 415, code: 'upload_content_mismatch' });
    expect(refused!.message).toContain('photo.png.');
    expect(refused!.message).not.toContain('kortix-');
  });

  test('checks the first chunk of a large file by content and a later chunk by name', async () => {
    const chunk = (bytes: Buffer, filename: string, offset: string) => send('/file/append', { path: '/workspace', filename, offset, file: new File([new Uint8Array(bytes)], 'blob') });
    expect(await chunk(HTML, 'photo.png', '0')).toMatchObject({ code: 'upload_content_mismatch' });
    expect(await chunk(HTML, 'photo.png', '1024')).toBeNull();
    expect(await chunk(HTML, 'setup.exe', '1024')).toMatchObject({ code: 'upload_type_blocked' });
  });

  // The daemon reads a repeated field as absent: it would store the part under its field name, or start a file
  // from a chunk this gate took for a later one.
  test.each(['path', 'filename', 'offset', 'first'])('refuses a request that sends `%s` twice', async (repeated) => {
    const file = new File([new Uint8Array(PNG)], 'photo.png');
    const fields: Array<[string, string | File]> = [['path', '/workspace'], ['filename', 'photo.png'], ['offset', '1024'], ['first', 'false']];
    const twice = fields.filter(([name]) => name === repeated);
    for (const route of ['/file/upload', '/file/append']) {
      expect(await send(route, [...fields, ['file', file]])).toBeNull();
      expect(await send(route, [...fields, ...twice, ['file', file]])).toMatchObject({ status: 400, code: 'invalid_multipart' });
    }
  });

  test('leaves every other port and route alone', async () => {
    const file = { path: '/workspace', file: new File([new Uint8Array(ELF)], 'photo.png') };
    expect(await send('/file/upload', file, 3000)).toBeNull();
    expect(await send('/api/upload', file)).toBeNull();
  });
});
