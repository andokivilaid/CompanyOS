import { cliCommand } from './support/cli-command.ts';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { GitSyncState } from '@kortix/sdk';

// Black box: the real `kortix` process against a fake API of the GitHub sync
// routes. Synthetic ids only.

const PROJECT_ID = '5a1e0c0a-0000-4000-8000-00000000c0f1';
const TOKEN = 'kortix_pat_synthetic_sync_cli';
const SYNC = `/v1/workspaces/${PROJECT_ID}/git/sync`;

const OFF: GitSyncState = {
  enabled: false,
  status: 'off',
  repository: 'https://github.com/example-org/synthetic',
  branch: 'main',
  commit_sha: null,
  config_version_id: null,
  enabled_at: null,
  last_checked_at: null,
  last_synced_at: null,
  problem: null,
  deletes: null,
  conflicts: [],
  left_out: { total: 0, files: [] },
  can_manage: true,
};
const WAITS: GitSyncState = {
  ...OFF,
  enabled: true,
  status: 'needs_attention',
  commit_sha: '3f9a2c1d0b8e7a6f5c4d3e2f1a0b9c8d7e6f5a4b',
  problem: { code: 'large_delete', message: 'A large delete waits for a person.', paths: ['docs/a.md'] },
  deletes: { from: 'github', count: 12, total: 20, paths: ['docs/a.md', 'docs/b.md'], digest: 'digest-1' },
  conflicts: [{ path: 'docs/plan.md', winner: 'github', reason: 'newer', commit_sha: 'abcdef1234567890abcdef1234567890abcdef12', version_id: null, created_at: '2026-12-19T00:00:00.000Z' }],
  left_out: { total: 25, files: [{ path: 'notes/key.txt', reason: 'secret' }] },
};

let tmp: string;
let server: ReturnType<typeof Bun.serve>;
let state: GitSyncState;
let refusal: { status: number; body: Record<string, unknown> } | null;
let writes: Array<{ call: string; body: unknown }>;

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'kortix-sync-cli-'));
  writeFileSync(join(tmp, 'cli-config.json'), JSON.stringify({ active: 'cloud', hosts: {} }));
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const { pathname } = new URL(req.url);
      if (pathname === '/v1/me') return Response.json({ user_id: 'user-1', email: 'owner@example.test', token_context: { auth_type: 'pat', project_id: PROJECT_ID }, accounts: [] });
      if (!pathname.startsWith(SYNC)) return Response.json({ error: 'not found' }, { status: 404 });
      if (req.method !== 'GET') writes.push({ call: `${req.method} ${pathname.slice(SYNC.length) || '/'}`, body: await req.json().catch(() => null) });
      if (refusal) return Response.json(refusal.body, { status: refusal.status });
      if (pathname.endsWith('/run')) return Response.json({ status: 'due' }, { status: 202 });
      if (req.method === 'PUT') state = { ...state, enabled: writes.at(-1)!.body!['enabled' as never], status: writes.at(-1)!.body!['enabled' as never] ? 'starting' : 'off' };
      return Response.json(state);
    },
  });
});
afterAll(() => {
  server.stop(true);
  rmSync(tmp, { recursive: true, force: true });
});
beforeEach(() => {
  state = OFF;
  refusal = null;
  writes = [];
});

async function kortix(...args: string[]) {
  const proc = Bun.spawn({
    cmd: [...cliCommand, 'sync', ...args],
    cwd: tmp,
    env: {
      ...(process.env as Record<string, string>),
      NO_COLOR: '1',
      FORCE_COLOR: '0',
      KORTIX_NO_UPDATE_CHECK: '1',
      KORTIX_DISABLE_SANDBOX_ENV_FILE: '1',
      KORTIX_CONFIG_FILE: join(tmp, 'cli-config.json'),
      KORTIX_API_URL: `http://127.0.0.1:${server.port}`,
      KORTIX_TOKEN: TOKEN,
      KORTIX_PROJECT_ID: PROJECT_ID,
    },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, code };
}

describe('kortix sync', () => {
  test('on says who can change the workspace then, and turns it on only with --yes when nobody can answer', async () => {
    const asked = await kortix('on');
    expect(asked.code).toBe(2);
    expect(asked.stderr).toContain('anyone who can push to the repository can change agents, prompts and permissions');
    expect(writes).toEqual([]);

    const on = await kortix('on', '--yes');
    expect(on.code).toBe(0);
    expect(on.stdout).toContain('GitHub sync is on');
    expect((await kortix('off')).stdout).toContain('GitHub sync is off');
    expect(writes).toEqual([
      { call: 'PUT /', body: { enabled: true } },
      { call: 'PUT /', body: { enabled: false } },
    ]);
  });

  test('status names what waits, what both sides changed and what is left out; --json prints the answer', async () => {
    state = WAITS;
    const { stdout, code } = await kortix('status');
    expect(code).toBe(0);
    for (const text of ['A large delete waits for a person.', '12 of 20 files were deleted in GitHub', 'docs/b.md', 'and 10 more', 'docs/plan.md', 'commit abcdef1', 'notes/key.txt', 'looks like it holds a secret', 'and 24 more']) {
      expect(stdout).toContain(text);
    }
    expect(JSON.parse((await kortix('status', '--json')).stdout)).toEqual(WAITS);
  });

  test('confirm-deletes sends the digest the status named; without a waiting delete it sends nothing', async () => {
    expect((await kortix('confirm-deletes')).code).toBe(2);
    expect(writes).toEqual([]);
    state = WAITS;
    expect((await kortix('confirm-deletes')).code).toBe(0);
    expect(writes).toEqual([{ call: 'POST /deletes/confirm', body: { digest: 'digest-1' } }]);
  });

  test('run answers when it syncs; a refusal exits 1 with its message', async () => {
    expect(await kortix('run')).toMatchObject({ code: 0, stdout: expect.stringContaining('within about 20 seconds') });
    refusal = { status: 409, body: { status: 'refused', http_status: 409, code: 'git_sync_off', error: 'GitHub sync is off for this workspace.' } };
    const refused = await kortix('run');
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain('GitHub sync is off for this workspace.');
  });

  test('an unknown subcommand or argument exits 2 and calls nothing', async () => {
    expect((await kortix('start')).code).toBe(2);
    expect((await kortix('off', 'now')).code).toBe(2);
    expect(writes).toEqual([]);
  });
});
