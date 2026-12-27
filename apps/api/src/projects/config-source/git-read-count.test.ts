/**
 * The API logs a per-project count of its git reads (`lib/config-git-reads.ts`,
 * Config Volume Plan P3.11). One workspace read through git (a real local
 * upstream, real `git` processes) writes one `config git reads` line; a
 * workspace served from its config volume writes none. The clock is faked.
 */
import { afterEach, beforeEach, describe, expect, mock, setSystemTime, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from '../../config';
import { CONFIG_GIT_READS_WINDOW_MS, recordConfigGitRead, resetConfigGitReads } from '../../lib/config-git-reads';
import { logger } from '../../lib/logger';
import type { GitBackedProject } from '../git/types';
import type { ProjectRow } from '../lib/serializers';
import { useGitStoreFixtures } from './__tests__/git-store-fixture';

const VOLUME_HEAD = 'vc_00000000000000000000000001';

// A workspace with a config volume head, served by a fake volume: no database, no Platinum.
const volumeModule = await import('../config-volume/index');
mock.module('../config-volume/index', () => ({
  ...volumeModule,
  findConfigVolume: async (projectId: string) => ({ projectId, volume: {}, head: VOLUME_HEAD }),
  readConfigFile: async () => 'served by the config volume\n',
}));
const { configSourceFor } = await import('./index');
const { listBranches, resolveRemoteBranchTip } = await import('../git/branches');
const { copyMigrationRefs } = await import('../lib/git-migration-copy');
const { inspectOwnRepository } = await import('../own-host-provision');

const { fixture } = useGitStoreFixtures();

const previousKey = config.PLATINUM_API_KEY;
const info = spyOn(logger, 'info').mockImplementation(() => {});

/** A projects-view row for `project` with the flag `config_volume` on or off. */
function rowFor(project: GitBackedProject, flag: boolean): ProjectRow {
  return { ...project, accountId: 'account-synthetic', metadata: { experimental: { config_volume: flag } } } as unknown as ProjectRow;
}

/** The `config git reads` lines written so far. */
const lines = () => info.mock.calls.filter(([message]) => message === 'config git reads').map(([, fields]) => fields as Record<string, unknown>);

beforeEach(() => {
  config.PLATINUM_API_KEY = 'synthetic-key';
  info.mockClear();
  resetConfigGitReads();
  setSystemTime(new Date('2026-01-01T00:00:00Z'));
});

afterEach(() => {
  setSystemTime();
  resetConfigGitReads();
  config.PLATINUM_API_KEY = previousKey;
});

describe('config git read count', () => {
  test('a git-served workspace writes one line with its git reads; a volume-served workspace writes none', async () => {
    const git = await fixture();
    const volume = await fixture();

    expect(await configSourceFor(rowFor(git.project, false)).readFile('kortix.yaml')).toBe('connectors: []\n');
    expect(await configSourceFor(rowFor(volume.project, true)).readFile('kortix.yaml')).toBe('served by the config volume\n');
    expect(lines()).toEqual([]);

    // The window is over: the next read anywhere writes the lines of the window.
    setSystemTime(new Date(Date.now() + CONFIG_GIT_READS_WINDOW_MS + 1_000));
    await configSourceFor(rowFor(git.project, false)).readFile('agents/worker.md');

    const written = lines();
    expect(written).toHaveLength(1);
    const [line] = written;
    expect(line!.project_id).toBe(git.project.projectId);
    expect(line!.window_s).toBe(61);
    const byOp = line!.by_op as Record<string, number>;
    expect(byOp.clone).toBe(1);
    expect(byOp.show).toBeGreaterThanOrEqual(1);
    expect(line!.reads).toBe(Object.values(byOp).reduce((sum, count) => sum + count, 0));
    expect(JSON.stringify(line)).not.toContain(git.upstream);
    expect(JSON.stringify(written)).not.toContain(volume.project.projectId);
  });

  test('a remote branch read has no store directory: it counts for its project, and a write does not count', async () => {
    const git = await fixture();
    await listBranches(git.project);
    recordConfigGitRead({ op: 'push', projectId: git.project.projectId });
    setSystemTime(new Date(Date.now() + CONFIG_GIT_READS_WINDOW_MS));
    recordConfigGitRead({ op: 'fetch', projectId: 'other-project' });

    expect(lines()).toEqual([{ project_id: git.project.projectId, reads: 1, by_op: { 'ls-remote': 1 }, window_s: 60, process_role: 'all' }]);
  });
});

describe('every git process passes the trace', () => {
  const dirs: string[] = [];
  afterEach(() => {
    config.KORTIX_GIT_TRACE = previousTrace;
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const previousTrace = config.KORTIX_GIT_TRACE;

  /** An empty bare repository and a trace file that records the git processes started while it is set. */
  function scratch() {
    const dir = mkdtempSync(join(tmpdir(), 'kortix-git-read-count-'));
    dirs.push(dir);
    const repo = join(dir, 'repo.git');
    execFileSync('git', ['init', '-q', '--bare', repo]);
    const trace = join(dir, 'git.trace');
    config.KORTIX_GIT_TRACE = trace;
    return { dir, repo, traced: () => (existsSync(trace) ? readFileSync(trace, 'utf8') : '').split('\n').filter(Boolean).map((line) => line.split(' ')[2]) };
  }

  test('the own-host inspection starts traced git processes', async () => {
    const { repo, traced } = scratch();
    expect(await inspectOwnRepository({ url: `file://${repo}`, headers: { Authorization: 'Basic c3ludGhldGljOnRva2Vu' } }, 'main')).toBe(false);
    expect(traced()).toEqual(['ls-remote']);
  });

  test('the migration copy starts traced git processes', async () => {
    const { dir, repo, traced } = scratch();
    const target = join(dir, 'target.git');
    execFileSync('git', ['init', '-q', '--bare', target]);
    const identity = ['-c', 'user.name=Test', '-c', 'user.email=test@example.test'];
    const commit = execFileSync('git', ['--git-dir', repo, ...identity, 'commit-tree', execFileSync('git', ['--git-dir', repo, 'mktree'], { input: '' }).toString().trim(), '-m', 'root']).toString().trim();
    execFileSync('git', ['--git-dir', repo, 'update-ref', 'refs/heads/main', commit]);
    await copyMigrationRefs({ url: repo, headers: {} }, { url: target, headers: {} });
    expect(traced().length).toBeGreaterThan(0);
  });
});

describe('a remote branch tip', () => {
  test('resolveRemoteBranchTip counts one ls-remote for its project', async () => {
    const git = await fixture();
    expect(await resolveRemoteBranchTip(git.project, 'main')).toMatch(/^[0-9a-f]{40}$/);
    setSystemTime(new Date(Date.now() + CONFIG_GIT_READS_WINDOW_MS));
    recordConfigGitRead({ op: 'fetch', projectId: 'other-project' });

    expect(lines()).toEqual([{ project_id: git.project.projectId, reads: 1, by_op: { 'ls-remote': 1 }, window_s: 60, process_role: 'all' }]);
  });
});
