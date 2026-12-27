/**
 * The git proxy counts the reads it forwards to the git host
 * (`lib/config-git-reads.ts`, Config Volume Plan P3.11): a session's box clones
 * and fetches through `/v1/git/<project>`, and no git process starts for it.
 * One `info/refs` or `git-upload-pack` forward is one read of the project. A
 * push, and a request the proxy refuses before it forwards, count nothing.
 * Real `git push` against the real Hono app; the verdict and the git host are
 * stand-ins.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, setSystemTime, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';

const PROJECT_ID = 'b06a70f1-be0a-4fd0-b052-26fffb92713f';

/** What the authorizer answers; swapped per test. */
let verdict: { ok: true } | { ok: false; status: number; message: string } = { ok: true };
let upstreamHits: string[] = [];

const realActor = await import('../iam/actor');
mock.module('../iam/actor', () => ({ ...realActor, actorForToken: async () => ({ userId: 'u1' }) }));
const realAuthorize = await import('../iam/authorize');
mock.module('../iam/authorize', () => ({ ...realAuthorize, authorize: async () => ({ allowed: true }) }));
mock.module('../projects/lib/git-migration-lock', () => ({
  withProjectGitWrite: async (_projectId: string, action: () => Promise<unknown>) => action(),
  GitMigrationBusyError: class extends Error {},
}));
const realDb = await import('../shared/db');
mock.module('../shared/db', () => ({ ...realDb, db: {
  select: () => ({ from: () => ({ where: async () => [{ repoUrl: 'https://example.invalid/managed.git', metadata: {} }] }) }),
} }));
const realProjects = await import('../projects');
let upstreamUrl = '';
mock.module('../projects', () => ({
  ...realProjects,
  authorizeGitProxy: async () => verdict.ok
    ? {
        ok: true,
        principal: { kind: 'user', userId: 'user-1', tokenId: 'tok-1' },
        agentGrant: null,
        project: { projectId: PROJECT_ID, accountId: 'acc-1', defaultBranch: 'main', repoUrl: 'https://example.invalid/managed.git', metadata: {} },
      }
    : verdict,
  resolveProjectUpstream: async () => ({ url: upstreamUrl, headers: {} }),
}));
// A successful push starts background work (loadGitProject, refreshMirror, a clone with retries) that would
// count for this project inside a later test's window and write to the shared git cache. Nothing starts.
const realProjectGit = await import('../projects/lib/git');
mock.module('../projects/lib/git', () => ({
  ...realProjectGit,
  loadGitProject: async () => {
    throw new Error('stopped by the test: no background work after a push');
  },
}));
const realSurface = await import('../projects/surface');
mock.module('../projects/surface', () => ({ ...realSurface, markForeignSessionBranchPush: async () => 0 }));

const { gitProxyApp, __resetGitProxyMemosForTests } = await import('./index');
const { CONFIG_GIT_READS_WINDOW_MS, recordConfigGitRead, resetConfigGitReads } = await import('../lib/config-git-reads');
const { logger } = await import('../lib/logger');

const info = spyOn(logger, 'info').mockImplementation(() => {});
spyOn(console, 'warn').mockImplementation(() => {});
const pkt = (s: string) => (Buffer.byteLength(s, 'utf8') + 4).toString(16).padStart(4, '0') + s;
const REMOTE_SHA = 'c'.repeat(39) + '7';

let upstreamServer: ReturnType<typeof Bun.serve>;
let proxyServer: ReturnType<typeof Bun.serve>;
let proxyBase = '';
let workdir = '';
const BASIC = `Basic ${Buffer.from('x-access-token:kortix_test_token').toString('base64')}`;

beforeAll(async () => {
  upstreamServer = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      upstreamHits.push(`${req.method} ${url.pathname}`);
      if (url.pathname.endsWith('/info/refs')) {
        const service = url.searchParams.get('service') ?? 'git-upload-pack';
        const body = pkt(`# service=${service}\n`) + '0000' + pkt(`${REMOTE_SHA} refs/heads/main\0report-status delete-refs side-band-64k ofs-delta object-format=sha1\n`) + '0000';
        return new Response(body, { headers: { 'content-type': `application/x-${service}-advertisement` } });
      }
      const body = Buffer.from(await req.arrayBuffer()).toString('latin1');
      if (url.pathname.endsWith('/git-upload-pack')) return new Response('0008NAK\n', { headers: { 'content-type': 'application/x-git-upload-pack-result' } });
      const refs = [...body.matchAll(/[0-9a-f]{40} [0-9a-f]{40} (refs\/[^\0\n]+)/g)].map((m) => m[1]!);
      const inner = pkt('unpack ok\n') + refs.map((r) => pkt(`ok ${r}\n`)).join('') + '0000';
      const framed = Buffer.concat([Buffer.from((Buffer.byteLength(inner) + 5).toString(16).padStart(4, '0') + '\x01', 'latin1'), Buffer.from(inner, 'latin1'), Buffer.from('0000', 'latin1')]);
      return new Response(framed, { headers: { 'content-type': 'application/x-git-receive-pack-result' } });
    },
  });
  upstreamUrl = `http://127.0.0.1:${upstreamServer.port}/upstream.git`;
  const host = new Hono();
  host.route('/', gitProxyApp);
  proxyServer = Bun.serve({ port: 0, fetch: (req) => host.fetch(req) });
  proxyBase = `http://127.0.0.1:${proxyServer.port}/${PROJECT_ID}.git`;

  workdir = mkdtempSync(join(tmpdir(), 'kortix-proxy-count-'));
  await git(['init', '-q', '-b', 'main', '.']);
  await Bun.write(join(workdir, 'f.txt'), 'line\n');
  await git(['add', '-A']);
  await git(['-c', 'user.email=t@k.ai', '-c', 'user.name=t', 'commit', '-qm', 'c1']);
  await git(['remote', 'add', 'origin', proxyBase]);
});

afterAll(() => {
  proxyServer?.stop(true);
  upstreamServer?.stop(true);
  if (workdir) rmSync(workdir, { recursive: true, force: true });
});

/** Async: a synchronous git process and the proxy it talks to would deadlock on one event loop. */
async function git(args: string[]): Promise<{ code: number; output: string }> {
  const proc = Bun.spawn(['git', ...args], { cwd: workdir, stdout: 'pipe', stderr: 'pipe', env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'echo', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, output: `${stdout}${stderr}` };
}

const authed = { authorization: BASIC };
const discover = (service: string) => fetch(`${proxyBase}/info/refs?service=${service}`, { headers: authed });
const uploadPack = () => fetch(`${proxyBase}/git-upload-pack`, { method: 'POST', headers: { ...authed, 'content-type': 'application/x-git-upload-pack-request' }, body: `0032want ${REMOTE_SHA}\n00000009done\n` });

/** The lines of the window, written by closing it. */
function lines() {
  setSystemTime(new Date(Date.now() + CONFIG_GIT_READS_WINDOW_MS + 1_000));
  recordConfigGitRead({ op: 'fetch', projectId: 'closer' });
  return info.mock.calls.filter(([message]) => message === 'config git reads').map(([, fields]) => fields as Record<string, unknown>);
}

beforeEach(() => {
  verdict = { ok: true };
  upstreamHits = [];
  info.mockClear();
  resetConfigGitReads();
  __resetGitProxyMemosForTests();
  setSystemTime(new Date('2026-01-01T00:00:00Z'));
});
afterEach(() => {
  setSystemTime();
  resetConfigGitReads();
});

describe('git proxy read count', () => {
  test('a clone (info/refs, then upload-pack) counts 2 reads for its project, with those ops', async () => {
    expect((await discover('git-upload-pack')).status).toBe(200);
    expect((await uploadPack()).status).toBe(200);
    expect(upstreamHits).toEqual(['GET /upstream.git/info/refs', 'POST /upstream.git/git-upload-pack']);

    expect(lines()).toEqual([{ project_id: PROJECT_ID, reads: 2, by_op: { 'info-refs': 1, 'upload-pack': 1 }, window_s: 61, process_role: 'all' }]);
  });

  test('a push counts none', async () => {
    expect((await discover('git-receive-pack')).status).toBe(200);
    const push = await git(['-c', `http.extraHeader=Authorization: ${BASIC}`, 'push', 'origin', 'HEAD:refs/heads/feature']);
    expect(push.code).toBe(0);
    expect(upstreamHits.some((hit) => hit.endsWith('/git-receive-pack'))).toBe(true);

    expect(lines()).toEqual([]);
  });

  test('a request the proxy refuses before it forwards counts none', async () => {
    verdict = { ok: false, status: 403, message: 'forbidden' };
    expect((await discover('git-upload-pack')).status).toBe(403);
    expect((await uploadPack()).status).toBe(403);
    verdict = { ok: false, status: 404, message: 'not found' };
    expect((await discover('git-upload-pack')).status).toBe(404);
    expect((await fetch(`${proxyBase}/info/refs?service=git-upload-pack`)).status).toBe(401);
    expect(upstreamHits).toEqual([]);

    expect(lines()).toEqual([]);
  });
});
