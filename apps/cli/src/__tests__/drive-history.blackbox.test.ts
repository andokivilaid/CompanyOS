import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { cliCommand } from './support/cli-command.ts';

// Black box: the real `kortix` process against a fake Files API. `kortix drive
// history` lists the versions of a file, `cat --at` prints one, and `put
// --etag` never replaces a file someone changed since it was read.

const PROJECT_ID = '5a1e0c0a-0000-4000-8000-0000000d0b01';
const DRIVE_ID = '5a1e0c0a-0000-4000-8000-0000000d0b02';
const PATH = '/Project/notes.md';
const NOW = '000000000000000b0000';
const OLD = '000000000000000affff';

let tmp: string;
let server: ReturnType<typeof Bun.serve>;
let current: { text: string; etag: string };

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'kortix-drive-history-'));
  current = { text: 'from B\n', etag: '"v2"' };
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === '/v1/drives') {
        return Response.json({ drives: [{ driveId: DRIVE_ID, accountId: 'a', projectId: PROJECT_ID, kind: 'project', name: 'Files', access: 'manage', personalFolder: '/Users/owner', createdAt: '', updatedAt: '' }] });
      }
      if (url.searchParams.get('path') !== PATH) return Response.json({ error: true, message: 'File or folder not found' }, { status: 404 });
      if (url.pathname.endsWith('/files/history')) {
        return Response.json({ versions: [{ id: NOW, deleted: false, size: 7, mtime: 1_700_000_000_000 }, { id: OLD, deleted: true, size: 0, mtime: 0 }], complete: false });
      }
      if (req.method === 'GET') return new Response(url.searchParams.get('at') === OLD ? 'from A\n' : current.text, { headers: { etag: current.etag } });
      const match = req.headers.get('if-match');
      if (match && match !== current.etag) return Response.json({ error: true, message: 'This file changed since you opened it.', code: 'file_changed' }, { status: 409 });
      current = { text: await req.text(), etag: '"v3"' };
      return Response.json({ path: PATH, size: current.text.length });
    },
  });
});
afterEach(() => {
  server.stop(true);
  rmSync(tmp, { recursive: true, force: true });
});

async function kortix(...args: string[]) {
  const proc = Bun.spawn([...cliCommand, 'drive', ...args], {
    env: { PATH: process.env.PATH ?? '', HOME: tmp, KORTIX_CONFIG_FILE: join(tmp, 'config.json'), KORTIX_API_URL: `http://127.0.0.1:${server.port}/v1`, KORTIX_TOKEN: 'kortix_pat_synthetic', KORTIX_PROJECT_ID: PROJECT_ID, NO_COLOR: '1' },
    stdout: 'pipe', stderr: 'pipe', cwd: tmp,
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { out, err, code };
}

test('history lists the versions, and cat --at prints one', async () => {
  const listed = await kortix('history', PATH);
  expect(listed.code).toBe(0);
  expect(listed.out).toContain(NOW);
  expect(listed.out).toMatch(new RegExp(`${OLD}.*deleted`));
  expect(listed.out).toContain(`--before ${OLD}`);
  expect(JSON.parse((await kortix('history', PATH, '--json')).out).versions).toHaveLength(2);
  expect((await kortix('cat', PATH, '--at', OLD)).out).toBe('from A\n');
});

test('put --etag refuses to replace a change it has not read', async () => {
  const file = join(tmp, 'mine.md');
  writeFileSync(file, 'mine\n');
  const read = await kortix('cat', PATH, '--show-etag');
  expect(read.out).toBe('from B\n');
  expect(read.err).toContain('etag: "v2"');
  current = { text: 'from C\n', etag: '"v9"' };
  const refused = await kortix('put', file, PATH, '--etag', '"v2"');
  expect(refused.code).toBe(1);
  expect(refused.err).toContain('changed since');
  expect(current.text).toBe('from C\n');
  expect((await kortix('put', file, PATH, '--etag', '"v9"')).code).toBe(0);
  expect(current.text).toBe('mine\n');
});
