import { afterAll, afterEach, beforeAll, beforeEach, expect, mock, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { accounts, projectGitConnections, projectSessions } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../../shared/db';
import { deleteProjectRows, insertProjectRow, projectsView } from '../../workspaces/rows';
import type { GitHubRepo } from '../github';
import type { UpstreamGit } from '../git-backends/types';

// KRTX-5472: one synthetic managed -> own repository journey with real Git and
// a real database. Only the github.com host is swapped: each repository URL
// resolves to a local bare repository, so every ref, credential and row below
// is the one the product writes and reads.
const accountId = '00000000-0000-4000-a000-000000005472';
const projectId = '00000000-0000-4000-a000-000000005473';
const actorId = '00000000-0000-4000-a000-000000005474';
const managedUrl = 'https://github.com/kortix-managed/workspace.git';
const ownUrl = 'https://github.com/example-org/own.git';
const secondUrl = 'https://github.com/example-org/second.git';
const noManifestUrl = 'https://github.com/example-org/no-manifest.git';
const unrelatedUrl = 'https://github.com/example-org/unrelated.git';
const token = 'synthetic-destination-token';

let dir = '';
const local = (url: string) => join(dir, `${new URL(url).pathname.slice(1).replace('/', '-')}`);
const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const refs = (url: string) => git('ls-remote', '--refs', local(url));

// mock.module rebinds the live exports, so keep the real functions first.
const realRegistry = await import('../git-backends/registry');
const realGetBackend = realRegistry.getBackend;
mock.module('../git-backends/registry', () => ({ ...realRegistry,
  getBackend: (provider: string) => {
    const backend = realGetBackend(provider);
    return { ...backend, buildUpstream: (...args: Parameters<typeof backend.buildUpstream>): UpstreamGit => {
      const upstream = backend.buildUpstream(...args);
      return { ...upstream, url: local(upstream.url) };
    } };
  },
}));
// The managed source's GitHub App credential is the one other network call.
const realGit = await import('./git');
const resolveProjectUpstream = realGit.resolveProjectUpstream;
mock.module('./git', () => ({ ...realGit,
  resolveProjectUpstream: async (...[project, scope]: Parameters<typeof resolveProjectUpstream>): ReturnType<typeof resolveProjectUpstream> =>
    project.repoUrl === managedUrl ? { url: local(managedUrl), headers: {} } : resolveProjectUpstream(project, scope),
  resolveGitHubImportWithPat: async ({ repoUrl }: { repoUrl: string }) => {
    const name = /^\/[^/]+\/([^/]+?)(?:\.git)?$/.exec(new URL(repoUrl).pathname)?.[1];
    if (!name) throw new Error(`not an owner/repository GitHub URL: ${repoUrl}`);
    const repo: GitHubRepo = { id: name.length, name, full_name: `example-org/${name}`, private: true,
      html_url: `https://github.com/example-org/${name}`, clone_url: repoUrl, ssh_url: `git@github.com:example-org/${name}.git`,
      default_branch: 'trunk', description: null };
    return { repo, defaultBranch: 'trunk' };
  },
}));
const realGithub = await import('../github');
mock.module('../github', () => ({ ...realGithub,
  // GitHub's contents API answers from the repository itself.
  getFileSha: async ({ repo, path, branch }: { repo: string; path: string; branch: string }) => {
    try { return git('--git-dir', local(`https://github.com/example-org/${repo}.git`), 'rev-parse', `${branch}:${path}`); } catch { return null; }
  },
}));
const realHosting = await import('../git-hosting');
mock.module('../git-hosting', () => ({ ...realHosting, gitHostingRepository: async () => ({ writable: true }) }));

const { migrateProjectGit } = await import('./git-migration');
const { replaceProjectRepository, RepositoryChangedError, RepositoryManifestMissingError } = await import('./repository-replacement');
const { GitMigrationCopyError } = await import('./git-migration-copy');

async function reload() {
  const [project] = await db.select().from(projectsView).where(eq(projectsView.projectId, projectId));
  const [connection] = await db.select().from(projectGitConnections).where(eq(projectGitConnections.projectId, projectId));
  if (!project || !connection) throw new Error('project rows missing');
  return { project, connection };
}

/** What a new session does first: resolve the project's upstream and clone its default branch. */
async function newSessionClone(name: string) {
  const { project } = await reload();
  const upstream = await resolveProjectUpstream(project, 'write');
  if (!upstream) throw new Error('no upstream');
  expect(upstream.headers.Authorization).toBe(`Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`);
  git('clone', '--quiet', '--branch', project.defaultBranch, upstream.url, name);
  return { url: upstream.url, head: git('-C', name, 'rev-parse', 'HEAD') };
}

async function cleanup() {
  await db.delete(projectSessions).where(eq(projectSessions.projectId, projectId));
  await deleteProjectRows(eq(projectsView.projectId, projectId));
  await db.delete(accounts).where(eq(accounts.accountId, accountId));
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'krtx-5472-roundtrip-'));
});
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

beforeEach(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('TEST_DATABASE_URL is required');
  git('init', '-q', '-b', 'trunk', 'work');
  git('-C', 'work', 'config', 'user.name', 'Synthetic');
  git('-C', 'work', 'config', 'user.email', 'synthetic@example.com');
  await writeFile(join(dir, 'work', 'kortix.yaml'), 'name: synthetic\n');
  git('-C', 'work', 'add', '.'); git('-C', 'work', 'commit', '-qm', 'root');
  await writeFile(join(dir, 'work', 'notes.md'), 'second\n');
  git('-C', 'work', 'add', '.'); git('-C', 'work', 'commit', '-qm', 'second');
  git('-C', 'work', 'branch', 'session/feature');
  git('-C', 'work', 'tag', '-a', 'v1', '-m', 'release');
  git('-C', 'work', 'update-ref', 'refs/kortix/snapshot', 'HEAD~1');
  git('clone', '-q', '--mirror', 'work', local(managedUrl));
  git('init', '-q', '--bare', local(ownUrl));
  git('clone', '-q', '--mirror', 'work', local(secondUrl));
  git('init', '-q', '-b', 'trunk', 'other');
  git('-C', 'other', '-c', 'user.name=x', '-c', 'user.email=x@example.com', 'commit', '-q', '--allow-empty', '-m', 'unrelated');
  git('clone', '-q', '--mirror', 'other', local(unrelatedUrl));
  git('clone', '-q', '--mirror', 'other', local(noManifestUrl));

  await cleanup();
  await db.insert(accounts).values({ accountId, name: 'KRTX-5472 synthetic round trip' });
  await insertProjectRow({ splitPending: true, projectId, accountId, name: 'Synthetic', repoUrl: managedUrl,
    defaultBranch: 'trunk', manifestPath: 'kortix.yaml', status: 'active', metadata: { git: { managed: true } } });
  await db.insert(projectGitConnections).values({ accountId, projectId, provider: 'github', repoUrl: managedUrl,
    upstreamUrl: managedUrl, managed: true, defaultBranch: 'trunk', authMethod: 'managed', status: 'connected' });
});
afterEach(async () => {
  await cleanup();
  for (const name of ['work', 'other', 'session-a', 'session-b']) await rm(join(dir, name), { recursive: true, force: true });
  for (const url of [managedUrl, ownUrl, secondUrl, noManifestUrl, unrelatedUrl]) await rm(local(url), { recursive: true, force: true });
});

const migrate = (repoUrl: string) => migrateProjectGit({ projectId, accountId, actorId, provider: 'github',
  repoUrl, expectedRepoUrl: managedUrl, token });

test('managed -> own repository: destination persists after reload, every ref and commit is copied, a new session clones it', async () => {
  const managedRefs = refs(managedUrl);
  await migrate(ownUrl);

  const { project, connection } = await reload();
  expect(project.repoUrl).toBe(ownUrl);
  expect(connection).toMatchObject({ provider: 'github', repoUrl: ownUrl, managed: false, authMethod: 'project_credential' });
  expect(project.metadata?.git_migration).toMatchObject({ source_repo_url: managedUrl, destination_repo_url: ownUrl });
  expect(refs(ownUrl)).toBe(managedRefs);
  expect(refs(ownUrl)).toContain('refs/heads/session/feature');
  expect(refs(ownUrl)).toContain('refs/kortix/snapshot');
  expect(git('--git-dir', local(ownUrl), 'log', '--format=%H %s', 'trunk'))
    .toBe(git('--git-dir', local(managedUrl), 'log', '--format=%H %s', 'trunk'));
  // The managed repository is retained untouched as the archive.
  expect(refs(managedUrl)).toBe(managedRefs);

  const session = await newSessionClone('session-a');
  expect(session.url).toBe(local(ownUrl));
  expect(session.head).toBe(git('--git-dir', local(managedUrl), 'rev-parse', 'trunk'));
});

test('invalid migration destinations change nothing', async () => {
  const unrelated = refs(unrelatedUrl);
  await expect(migrate(unrelatedUrl)).rejects.toBeInstanceOf(GitMigrationCopyError);
  expect(refs(unrelatedUrl)).toBe(unrelated);
  await expect(migrate('https://gitlab.com/example-org/own.git')).rejects.toBeInstanceOf(GitMigrationCopyError);
  await expect(migrateProjectGit({ projectId, accountId, actorId, provider: 'github', repoUrl: ownUrl,
    expectedRepoUrl: secondUrl, token })).rejects.toBeInstanceOf(RepositoryChangedError);
  await db.insert(projectSessions).values({ sessionId: '00000000-0000-4000-a000-000000005475',
    accountId, projectId, branchName: 'session', status: 'running' });
  await expect(migrate(ownUrl)).rejects.toThrow('Stop active sessions');

  const { project, connection } = await reload();
  expect(project.repoUrl).toBe(managedUrl);
  expect(connection).toMatchObject({ repoUrl: managedUrl, managed: true });
  expect(refs(ownUrl)).toBe('');
});

test('repository replacement after migration: a valid repository persists, one without the manifest is refused', async () => {
  await migrate(ownUrl);
  await expect(replaceProjectRepository({ projectId, accountId, actorId, expectedRepoUrl: ownUrl,
    repoUrl: noManifestUrl, token })).rejects.toBeInstanceOf(RepositoryManifestMissingError);
  await expect(replaceProjectRepository({ projectId, accountId, actorId, expectedRepoUrl: managedUrl,
    repoUrl: secondUrl, token })).rejects.toBeInstanceOf(RepositoryChangedError);
  expect((await reload()).project.repoUrl).toBe(ownUrl);
  // A migrated repository is no longer managed, so it cannot be migrated again.
  await expect(migrateProjectGit({ projectId, accountId, actorId, provider: 'github', repoUrl: secondUrl,
    expectedRepoUrl: ownUrl, token })).rejects.toThrow('Only managed');

  await replaceProjectRepository({ projectId, accountId, actorId, expectedRepoUrl: ownUrl, repoUrl: secondUrl, token });
  const { project, connection } = await reload();
  expect(project.repoUrl).toBe(secondUrl);
  expect(connection).toMatchObject({ repoUrl: secondUrl, managed: false });
  const session = await newSessionClone('session-b');
  expect(session.url).toBe(local(secondUrl));
});
