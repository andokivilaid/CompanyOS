/**
 * The git read counter (`config-git-reads.ts`): what an op is, what counts as
 * a read, the process role on the line, the metric line, and the timer that
 * closes a window nobody reads after. The clock, the timer and stdout are faked.
 */
import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test';
import { CONFIG_GIT_READS_WINDOW_MS, flushConfigGitReads, recordConfigGitRead, registerGitStore, resetConfigGitReads, setConfigGitReadsMetricWriter, setConfigGitReadsProcessRole, setConfigGitReadsScheduler } from './config-git-reads';
import { traceGitCall } from './git-trace';
import { logger } from './logger';

const info = spyOn(logger, 'info').mockImplementation(() => {});
const STORE = '/scratch/cache/0123456789abcdef.git';
const PROJECT = 'project-p1';

/** The stdout metric lines written so far, parsed. */
let metricLines: string[] = [];
const metrics = () => metricLines.map((line) => JSON.parse(line) as Record<string, unknown>);
/** The `config git reads` lines written so far. */
const lines = () => info.mock.calls.filter(([message]) => message === 'config git reads').map(([, fields]) => fields as Record<string, unknown>);
const afterWindow = () => setSystemTime(new Date(Date.now() + CONFIG_GIT_READS_WINDOW_MS + 1_000));
/** Close the open window: the next read of any project writes it. */
const closeWindow = () => {
  afterWindow();
  recordConfigGitRead({ op: 'fetch', projectId: 'closer' });
};

beforeEach(() => {
  info.mockClear();
  metricLines = [];
  setConfigGitReadsMetricWriter((line) => metricLines.push(line));
  resetConfigGitReads();
  registerGitStore(STORE, PROJECT);
  setSystemTime(new Date('2026-01-01T00:00:00Z'));
});

afterEach(() => {
  setSystemTime();
  setConfigGitReadsScheduler();
  setConfigGitReadsMetricWriter();
  resetConfigGitReads();
});

describe('op', () => {
  test('a global option value is never the op: --git-dir <store> show counts show, and no field names the store', () => {
    traceGitCall(['--git-dir', STORE, 'show', 'HEAD:kortix.yaml'], undefined);
    traceGitCall(['--work-tree', '/scratch/tree', '--namespace', 'ns', '--config-env', 'k=V', '--super-prefix', 'p/', 'ls-tree', '-r', STORE], undefined);
    closeWindow();

    const [line] = lines();
    expect(line!.project_id).toBe(PROJECT);
    expect(line!.by_op).toEqual({ show: 1, 'ls-tree': 1 });
    expect(JSON.stringify(lines())).not.toContain('0123456789abcdef');
    expect(JSON.stringify(lines())).not.toContain('/scratch');
  });

  test('an op that is not a git subcommand name counts as other', () => {
    recordConfigGitRead({ op: '/synthetic/cache/x.git', projectId: PROJECT });
    recordConfigGitRead({ op: 'refs/heads/main', projectId: PROJECT });
    closeWindow();

    expect(lines()[0]!.by_op).toEqual({ other: 2 });
  });

  test('a branch name that slips past the option list is other, never an op', () => {
    recordConfigGitRead({ op: 'main', projectId: PROJECT });
    recordConfigGitRead({ op: 'release-x', projectId: PROJECT });
    recordConfigGitRead({ op: 'ls-tree', projectId: PROJECT });
    closeWindow();

    expect(lines()[0]!.by_op).toEqual({ other: 2, 'ls-tree': 1 });
  });
});

describe('what is a read', () => {
  test('writes of objects and refs are not counted; fetch and merge-tree are', () => {
    for (const op of ['update-index', 'index-pack', 'unpack-objects', 'mktag', 'fast-import', 'push', 'commit-tree', 'update-ref', 'hash-object', 'rm', 'mv', 'pack-refs']) {
      recordConfigGitRead({ op, projectId: PROJECT });
    }
    recordConfigGitRead({ op: 'merge-tree', projectId: PROJECT });
    recordConfigGitRead({ op: 'fetch', projectId: PROJECT });
    closeWindow();

    expect(lines()[0]).toMatchObject({ project_id: PROJECT, reads: 2, by_op: { 'merge-tree': 1, fetch: 1 } });
  });
});

describe('the line', () => {
  test('names the process role', () => {
    recordConfigGitRead({ op: 'fetch', projectId: PROJECT });
    closeWindow();

    expect(lines()[0]!.process_role).toBe('all');

    info.mockClear();
    setConfigGitReadsProcessRole('worker');
    recordConfigGitRead({ op: 'fetch', projectId: PROJECT });
    closeWindow();
    expect(lines()[0]!.process_role).toBe('worker');
  });
});

describe('the metric line', () => {
  test('one JSON line sums the reads of every project in the window and names no project', () => {
    recordConfigGitRead({ op: 'fetch', projectId: PROJECT });
    recordConfigGitRead({ op: 'ls-tree', projectId: PROJECT });
    recordConfigGitRead({ op: 'show', projectId: 'project-p2' });
    recordConfigGitRead({ op: 'push', projectId: 'project-p3' });
    flushConfigGitReads();

    expect(lines()).toHaveLength(2);
    expect(metrics()).toEqual([{ kortix_metric: 'config_git_reads', reads: 3, projects: 2, window_s: 1, process_role: 'all' }]);
    expect(metricLines.join('\n')).not.toContain('project-p');
  });

  test('a window with no read writes no metric line', () => {
    flushConfigGitReads();
    recordConfigGitRead({ op: 'push', projectId: PROJECT });
    flushConfigGitReads();

    expect(metricLines).toEqual([]);
  });

  test('a metric line that cannot be written changes nothing for the caller', () => {
    setConfigGitReadsMetricWriter(() => {
      throw new Error('stdout closed');
    });
    recordConfigGitRead({ op: 'fetch', projectId: PROJECT });

    expect(() => flushConfigGitReads()).not.toThrow();
    expect(lines()).toHaveLength(1);
  });
});

describe('the window timer', () => {
  test('with no read after the first, the timer writes the window at 60 s', () => {
    const scheduled: Array<{ run: () => void; ms: number; cancelled: boolean }> = [];
    setConfigGitReadsScheduler((run, ms) => {
      const entry = { run, ms, cancelled: false };
      scheduled.push(entry);
      return () => {
        entry.cancelled = true;
      };
    });

    recordConfigGitRead({ op: 'ls-tree', projectId: PROJECT });
    recordConfigGitRead({ op: 'ls-tree', projectId: PROJECT });
    expect(scheduled.map((entry) => entry.ms)).toEqual([CONFIG_GIT_READS_WINDOW_MS]);
    expect(lines()).toEqual([]);

    setSystemTime(new Date(Date.now() + CONFIG_GIT_READS_WINDOW_MS));
    scheduled[0]!.run();

    expect(lines()).toEqual([{ project_id: PROJECT, reads: 2, by_op: { 'ls-tree': 2 }, window_s: 60, process_role: 'all' }]);
  });

  test('a lazy flush cancels the timer, so the window is written once', () => {
    const scheduled: Array<{ cancelled: boolean }> = [];
    setConfigGitReadsScheduler(() => {
      const entry = { cancelled: false };
      scheduled.push(entry);
      return () => {
        entry.cancelled = true;
      };
    });

    recordConfigGitRead({ op: 'fetch', projectId: PROJECT });
    closeWindow();

    expect(scheduled[0]!.cancelled).toBe(true);
    expect(lines()).toHaveLength(1);
  });
});

describe('shutdown', () => {
  test('the shutdown flush writes the open window once, and the timer that follows does not write it again', () => {
    const scheduled: Array<{ run: () => void; cancelled: boolean }> = [];
    setConfigGitReadsScheduler((run) => {
      const entry = { run, cancelled: false };
      scheduled.push(entry);
      return () => {
        entry.cancelled = true;
      };
    });
    recordConfigGitRead({ op: 'fetch', projectId: PROJECT });
    expect(lines()).toEqual([]);

    flushConfigGitReads();
    expect(lines()).toEqual([{ project_id: PROJECT, reads: 1, by_op: { fetch: 1 }, window_s: 1, process_role: 'all' }]);

    info.mockClear();
    scheduled[0]!.run();
    flushConfigGitReads();
    expect(lines()).toEqual([]);
  });
});

describe('a log that cannot be written', () => {
  test('flushConfigGitReads returns, drops that window, and the next window starts empty', () => {
    recordConfigGitRead({ op: 'fetch', projectId: PROJECT });
    recordConfigGitRead({ op: 'fetch', projectId: PROJECT });
    info.mockImplementationOnce(() => {
      throw new Error('log transport down');
    });

    expect(() => flushConfigGitReads()).not.toThrow();
    info.mockClear();

    // The next window holds only what was read after the failed flush.
    recordConfigGitRead({ op: 'ls-tree', projectId: PROJECT });
    closeWindow();
    expect(lines()).toEqual([{ project_id: PROJECT, reads: 1, by_op: { 'ls-tree': 1 }, window_s: 61, process_role: 'all' }]);
  });
});
