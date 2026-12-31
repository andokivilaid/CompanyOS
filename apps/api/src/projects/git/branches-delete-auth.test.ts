import { expect, mock, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { repoCachePath } from './mirror';
import { RepositoryDisconnectedError } from '../../shared/repository-health';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

test('GC uses the resolved upstream rather than the stale project URL', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kortix-gc-auth-'));
  const remote = join(root, 'remote.git');
  git('init', '--bare', remote);
  const tree = git('--git-dir', remote, 'mktree');
  const commit = git('--git-dir', remote, '-c', 'user.name=Synthetic', '-c', 'user.email=test@example.invalid', 'commit-tree', tree, '-m', 'seed');
  git('--git-dir', remote, 'update-ref', 'refs/heads/expired', commit);
  let resolutions = 0;
  // Spread the real module: other modules this import graph loads read its other exports.
  const realGit = await import('../lib/git');
  mock.module('../lib/git', () => ({
    ...realGit,
    resolveProjectGitAccessById: async () => {
      resolutions++;
      return { repoUrl: remote, token: 'synthetic', headers: {} };
    },
  }));
  try {
    const { deleteRemoteSessionBranch } = await import('./branches');
    const project = { projectId: crypto.randomUUID(), repoUrl: join(root, 'stale.git'), defaultBranch: 'main', manifestPath: 'kortix.yaml' };
    expect(await deleteRemoteSessionBranch(project, 'expired')).toBe(true);
    expect(existsSync(repoCachePath(project))).toBe(false);
    expect(resolutions).toBe(1);
    expect(git('ls-remote', '--heads', remote, 'refs/heads/expired')).toBe('');
  } finally {
    mock.restore();
    await rm(root, { recursive: true, force: true });
  }
});


test('GC defers an anonymous hosted remote without reading or deleting its branch', async () => {
  const realGit = await import('../lib/git');
  mock.module('../lib/git', () => ({
    ...realGit,
    resolveProjectGitAccessById: async () => ({ repoUrl: 'https://github.com/synthetic/repository.git', token: null, headers: {} }),
  }));
  try {
    const { deleteRemoteSessionBranch } = await import('./branches');
    expect(await deleteRemoteSessionBranch({ projectId: crypto.randomUUID(), repoUrl: '/synthetic', defaultBranch: 'main', manifestPath: 'kortix.yaml' }, 'expired')).toBeNull();
  } finally {
    mock.restore();
  }
});

test('GC preserves a known disconnect instead of attempting anonymous git', async () => {
  const realGit = await import('../lib/git');
  const disconnected = new RepositoryDisconnectedError({ reason: 'app_uninstalled', repository: 'synthetic/repository', installationId: null });
  mock.module('../lib/git', () => ({
    ...realGit,
    resolveProjectGitAccessById: async () => { throw disconnected; },
  }));
  try {
    const { deleteRemoteSessionBranch } = await import('./branches');
    await expect(deleteRemoteSessionBranch({ projectId: crypto.randomUUID(), repoUrl: '/nonexistent-synthetic-repository', defaultBranch: 'main', manifestPath: 'kortix.yaml' }, 'expired')).rejects.toBe(disconnected);
  } finally {
    mock.restore();
  }
});

test('GC defers rejected credentials without treating the remote branch as absent', async () => {
  const root = await mkdtemp(join(tmpdir(), 'gc-rejected-auth-'));
  const key = join(root, 'key.pem');
  const cert = join(root, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'ignore' });
  const previousCA = process.env.GIT_SSL_CAINFO;
  process.env.GIT_SSL_CAINFO = cert;
  const requests: string[] = [];
  let status = 401;
  const server = Bun.serve({
    port: 0,
    tls: { key: await readFile(key), cert: await readFile(cert) },
    fetch(request) {
      requests.push(request.headers.get('authorization') ?? '');
      return new Response('Credentials no longer accepted', {
        status,
        headers: { 'WWW-Authenticate': 'Basic realm="synthetic"' },
      });
    },
  });
  try {
    const { deleteRemoteSessionBranch } = await import('./branches');
    const project = {
      projectId: crypto.randomUUID(),
      repoUrl: `https://127.0.0.1:${server.port}/repository.git`,
      defaultBranch: 'main',
      manifestPath: 'kortix.yaml',
      gitAuthToken: 'rejected-synthetic-token',
    };
    expect(await deleteRemoteSessionBranch(project, 'expired')).toBeNull();
    expect(requests.length).toBeGreaterThan(0);
    expect(requests.every(header => header === `Basic ${Buffer.from('x-access-token:rejected-synthetic-token').toString('base64')}`)).toBe(true);
    status = 503;
    await expect(deleteRemoteSessionBranch(project, 'expired')).rejects.toThrow('503');
  } finally {
    server.stop(true);
    if (previousCA === undefined) delete process.env.GIT_SSL_CAINFO;
    else process.env.GIT_SSL_CAINFO = previousCA;
    await rm(root, { recursive: true, force: true });
  }
});
