/**
 * Integration test (real Postgres, the real app over HTTP, `git push` through
 * the git proxy, Platinum faked at `fetch`): what git still means for a
 * workspace once `config_volume` is on (projects/config-switch).
 *
 * - Each open change request that is a branch of the repository says that it
 *   cannot be merged as it is, once. None is closed. A held change says
 *   nothing: it merges. Off again takes the text out and the merge works.
 * - A change of the default branch that nobody would read is refused with
 *   `default_branch_not_read`: a push, a merge, a revert. A push to another
 *   branch lands. A push straight to GitHub waits in git for the sync. With GitHub sync on, or without `path_access`, it all lands.
 */
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type BareRepositoryServer, serveApi, serveBareRepository } from './helpers/git-http-upstream';

let upstreamUrl = '';
const realProjects = { ...(await import('../projects')) };
mock.module('../projects', () => ({
  ...realProjects,
  // The proxy forwards over smart HTTP; every other read takes the bare repository on disk.
  resolveProjectUpstream: async (...args: Parameters<typeof realProjects.resolveProjectUpstream>) =>
    upstreamUrl ? { url: upstreamUrl, headers: {} } : realProjects.resolveProjectUpstream(...args),
}));

const { installOneTreeSuite } = await import('./helpers/one-tree-switch');
const { gitWorkspace, IN_PROJECT, OTHER, pushNow, writeConfigVolume } = await import('./helpers/config-switch');
const { branchFiles, configFiles, folderFiles, settle, tip, turnOn } = await import('./helpers/repo-sync');
const { eq } = await import('drizzle-orm');
const { changeRequests } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { app } = await import('../index');

type Ws = Awaited<ReturnType<typeof gitWorkspace>>;
installOneTreeSuite('integration-config-switch-git');

let api: ReturnType<typeof serveApi>;
/** One server per repository: the proxy remembers where a workspace's repository is. */
const upstreams = new Map<string, BareRepositoryServer>();
const work = mkdtempSync(join(tmpdir(), 'kortix-switch-git-'));
beforeAll(() => {
  api = serveApi((req) => app.fetch(req));
});
afterAll(() => {
  api.stop(true);
  for (const { server } of upstreams.values()) server.stop(true);
  rmSync(work, { recursive: true, force: true });
});

/** A branch of the repository that changes `path`, and its open change request. */
async function request(ws: Ws, number: number, path: string, headRef = `change-${number}`): Promise<void> {
  if (!headRef.startsWith('held:')) {
    const cwd = join(ws.repo.root, 'seed');
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@kortix.invalid', ...args], { cwd });
    git('checkout', '--quiet', '-b', headRef);
    writeFileSync(join(cwd, path), `# Changed by ${number}\n`);
    git('commit', '--quiet', '-am', `change ${number}`);
    git('push', '--quiet', 'origin', headRef);
    git('checkout', '--quiet', 'main');
  }
  await db.insert(changeRequests).values({ accountId: ws.accountId, projectId: ws.projectId, number, title: `Change ${number}`, description: `Why ${number}`, baseRef: 'main', headRef, status: 'open', createdBy: ws.owner.id });
}

const requestsOf = async (ws: Ws) =>
  Object.fromEntries((await db.select().from(changeRequests).where(eq(changeRequests.projectId, ws.projectId))).map((cr) => [cr.number, cr]));

async function act(ws: Ws, number: number, what: 'merge' | 'revert'): Promise<{ status: number; body: Record<string, any> }> {
  const res = await app.request(`/v1/projects/${ws.projectId}/change-requests/${number}/${what}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${ws.owner.token}`, 'Content-Type': 'application/json' },
    body: '{}',
  });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

/** The owner's `git push` of one more commit from a clone, through the git proxy. */
async function push(ws: Ws, path: string, ref: string): Promise<{ ok: boolean; output: string }> {
  const clone = mkdtempSync(join(work, 'clone-'));
  execFileSync('git', ['clone', '--quiet', ws.repo.upstream, clone]);
  writeFileSync(join(clone, path), `# Pushed to ${ref}\n`);
  execFileSync('git', ['add', '-A'], { cwd: clone });
  execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@kortix.invalid', 'commit', '--quiet', '-m', 'pushed'], { cwd: clone });
  const upstream = upstreams.get(ws.projectId) ?? serveBareRepository(ws.repo.upstream);
  upstreams.set(ws.projectId, upstream);
  try {
    upstreamUrl = upstream.url;
    const proc = Bun.spawn(['git', 'push', `http://x-access-token:${ws.owner.token}@127.0.0.1:${api.port}/v1/git/${ws.projectId}.git`, `HEAD:refs/heads/${ref}`], {
      cwd: clone, stdout: 'pipe', stderr: 'pipe', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { ok: code === 0, output: out + err };
  } finally {
    upstreamUrl = '';
  }
}

describe('open change requests', () => {
  test('each branch request says that it cannot be merged as it is, once; none is closed; off again they read and merge as before', async () => {
    const ws = await gitWorkspace();
    await request(ws, 1, 'workflows/daily.md');
    await request(ws, 2, 'docs/guide.md');
    await request(ws, 3, '', 'held:synthetic');
    await db.update(changeRequests).set({ status: 'closed' }).where(eq(changeRequests.number, 2));
    await request(ws, 4, 'docs/guide.md');
    await writeConfigVolume(ws.projectId, true);
    await writeConfigVolume(ws.projectId, true);
    const on = await requestsOf(ws);
    for (const n of [1, 4]) {
      expect(on[n]!.status).toBe('open');
      expect(on[n]!.description).toStartWith(`Why ${n}\n`);
      expect(on[n]!.description.split('cannot be merged as it is')).toHaveLength(2);
    }
    expect([on[2]!.description, on[3]!.description]).toEqual(['Why 2', 'Why 3']);
    expect(await act(ws, 1, 'merge')).toMatchObject({ status: 409, body: { code: 'served_from_config_volume' } });

    await writeConfigVolume(ws.projectId, false);
    const off = await requestsOf(ws);
    expect([1, 2, 3, 4].map((n) => off[n]!.description)).toEqual(['Why 1', 'Why 2', 'Why 3', 'Why 4']);
    expect((await act(ws, 1, 'merge')).status).toBe(200);
    expect(branchFiles(ws.repo)['workflows/daily.md']).toBe('# Changed by 1\n');
  });
});

describe('a change of the default branch that nobody would read', () => {
  test('a merge, a revert and a push are refused and move nothing; another branch takes a push', async () => {
    const ws = await gitWorkspace();
    await request(ws, 1, 'docs/guide.md');
    await request(ws, 2, 'README.md');
    expect((await act(ws, 1, 'merge')).status).toBe(200);
    await writeConfigVolume(ws.projectId, true);
    const before = tip(ws);
    expect(await act(ws, 2, 'merge')).toMatchObject({ status: 409, body: { code: 'default_branch_not_read' } });
    expect(await act(ws, 1, 'revert')).toMatchObject({ status: 409, body: { code: 'default_branch_not_read' } });
    const refused = await push(ws, 'docs-new.md', 'main');
    expect(refused.ok).toBe(false);
    expect(refused.output).toContain('default_branch_not_read');
    expect(tip(ws)).toBe(before);
    expect(await push(ws, 'docs-new.md', 'another')).toMatchObject({ ok: true });
  });

  test('pushed straight to GitHub after the switch: it stays in git, and GitHub sync brings it in once a person turns it on', async () => {
    const ws = await gitWorkspace();
    await writeConfigVolume(ws.projectId, true);
    pushNow(ws, { 'docs/later.md': '# Later\n', 'workflows/later.md': '# Later\n' });
    expect(await folderFiles(ws.projectId)).toEqual(IN_PROJECT);
    await turnOn(ws.projectId);
    await settle();
    expect(await folderFiles(ws.projectId)).toEqual({ ...IN_PROJECT, 'docs/later.md': '# Later\n' });
    expect((await configFiles(ws.projectId))['workflows/later.md']).toBe('# Later\n');
    expect(branchFiles(ws.repo)).toMatchObject({ ...OTHER, 'docs/later.md': '# Later\n' });
  });

  test('GitHub sync on: a merge and a push land, for the sync to bring in', async () => {
    const ws = await gitWorkspace();
    await request(ws, 1, 'docs/guide.md');
    await writeConfigVolume(ws.projectId, true);
    await turnOn(ws.projectId);
    expect((await act(ws, 1, 'merge')).status).toBe(200);
    expect(await push(ws, 'docs-new.md', 'main')).toMatchObject({ ok: true });
  });

  test('git serves, or sessions still get the repository (`path_access` stored off): both land', async () => {
    const off = await gitWorkspace();
    await request(off, 1, 'docs/guide.md');
    expect((await act(off, 1, 'merge')).status).toBe(200);
    expect(await push(off, 'docs-new.md', 'main')).toMatchObject({ ok: true });

    const clones = await gitWorkspace(undefined, { flags: { path_access: false } });
    await request(clones, 1, 'docs/guide.md');
    await writeConfigVolume(clones.projectId, true);
    expect((await act(clones, 1, 'merge')).status).toBe(200);
    expect(await push(clones, 'docs-new.md', 'main')).toMatchObject({ ok: true });
  });
});
