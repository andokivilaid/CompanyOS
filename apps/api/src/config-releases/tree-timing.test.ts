import { afterEach, expect, jest, spyOn, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { runWithContext } from '../lib/request-context';
import { requestTimingLogField } from '../lib/request-log-level';
import { stageSnapshot } from '../lib/server-timing';
import { upstreamTiming } from '../middleware/upstream-timing';
import { TreeJobBusyError, TreeJobs } from './tree-jobs';

let jobs: TreeJobs | undefined;
let root: string | undefined;

afterEach(async () => {
  await jobs?.close();
  if (root) rmSync(root, { recursive: true, force: true });
  jobs = undefined;
  root = undefined;
});

function repository() {
  root = mkdtempSync(join(tmpdir(), 'tree-timing-'));
  const git = (...args: string[]) => {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    if (result.status !== 0) throw new Error(result.stderr);
    return result.stdout.trim();
  };
  git('init', '-q');
  writeFileSync(join(root, 'kortix.yaml'), 'project:\n  name: timing-test\n');
  git('add', 'kortix.yaml');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'seed');
  return { mirror: root, manifestPath: 'kortix.yaml', commit: git('rev-parse', 'HEAD') };
}

test('real tree jobs separate queue from execution and keep the admitting request scope', async () => {
  const args = repository();
  const firstStarted = Promise.withResolvers<void>();
  const first = Promise.withResolvers<void>();
  const secondStarted = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  let downloads = 0;
  jobs = new TreeJobs({
    threads: 1, env: { PATH: process.env.PATH },
    objects: {
      ensureObjects: async () => 0, faultIn: async () => false,
      ensureCommitTrees: async () => {
        if (++downloads === 1) { firstStarted.resolve(); await first.promise; }
        else { secondStarted.resolve(); await second.promise; }
      },
    },
  });
  let now = 0;
  const clock = spyOn(performance, 'now').mockImplementation(() => now);
  try {
    const a = runWithContext('POST', '/a', async () => {
      await jobs?.run('same-project', 'resolveSource', { ...args, manifestPath: 'first.yaml' });
      return stageSnapshot();
    });
    await firstStarted.promise;
    now = 10;
    const app = new Hono();
    app.use('*', (c, next) => runWithContext(c.req.method, c.req.path, () => next()));
    app.use('*', upstreamTiming);
    app.post('/b', async (c) => {
      const result = await jobs?.run('same-project', 'resolveSource', args);
      c.header('x-completion-timing', requestTimingLogField(1_001, 200));
      expect(requestTimingLogField(0, 200)).toBe('');
      return c.json(result);
    });
    const b = app.request('/b', { method: 'POST' });
    // The request handler has entered synchronously through the middleware.
    await Promise.resolve();
    now = 110;
    first.resolve();
    await secondStarted.promise;
    now = 147;
    second.resolve();
    const response = await b;
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ composed: false });
    for (const header of ['server-timing', 'x-completion-timing']) {
      expect(response.headers.get(header)).toContain('tree_queue;dur=100;desc="n=1"');
      expect(response.headers.get(header)).toContain('tree_work;dur=37;desc="n=1"');
    }
    expect(await a).toMatchObject({ tree_queue: { count: 1, wallMs: 0 }, tree_work: { count: 1, wallMs: 110 } });
  } finally {
    first.resolve(); second.resolve();
    await jobs.close();
    clock.mockRestore();
  }
});

test('queued expiration closes queue only; running failure closes work; rejected admission has no stages', async () => {
  const args = repository();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  jobs = new TreeJobs({
    threads: 1, env: { PATH: process.env.PATH }, maxWaitMillis: 100, maxWaiting: 1,
    objects: {
      ensureObjects: async () => 0, faultIn: async () => false,
      ensureCommitTrees: async () => { started.resolve(); await release.promise; throw new Error('download failed'); },
    },
  });
  let now = 0;
  const clock = spyOn(performance, 'now').mockImplementation(() => now);
  try {
    const running = runWithContext('POST', '/running', async () => {
      const error = await jobs?.run('p', 'resolveSource', args).catch((error: unknown) => error);
      expect(error).toBeInstanceOf(Error);
      expect(String(error)).toContain('download failed');
      const snapshot = stageSnapshot();
      now += 20;
      expect(stageSnapshot()).toEqual(snapshot);
      expect(requestTimingLogField(0, 500)).toContain('tree_work;dur=125');
      return snapshot;
    });
    await started.promise;
    jest.useFakeTimers();
    now = 5;
    const queued = runWithContext('POST', '/queued', async () => {
      const error = await jobs?.run('p', 'resolveSource', args).catch((error: unknown) => error);
      expect(error).toBeInstanceOf(TreeJobBusyError);
      const snapshot = stageSnapshot();
      now += 20;
      expect(stageSnapshot()).toEqual(snapshot);
      return snapshot;
    });
    await runWithContext('POST', '/not-admitted', async () => {
      await expect(jobs?.run('other', 'resolveSource', args)).rejects.toBeInstanceOf(TreeJobBusyError);
      expect(stageSnapshot()).toEqual({});
    });
    now = 105;
    jest.advanceTimersByTime(100);
    jest.useRealTimers();
    expect(await queued).toEqual({ tree_queue: { count: 1, wallMs: 100 } });
    release.resolve();
    expect(await running).toEqual({ tree_queue: { count: 1, wallMs: 0 }, tree_work: { count: 1, wallMs: 125 } });
  } finally {
    release.resolve();
    await jobs.close();
    clock.mockRestore();
    jest.useRealTimers();
  }
});

test('a thread that cannot be constructed settles only its admitted queue interval', async () => {
  const args = repository();
  jobs = new TreeJobs({ env: {}, objects: {
    ensureObjects: async () => 0, ensureCommitTrees: async () => undefined, faultIn: async () => false,
  } });
  let now = 0;
  const clock = spyOn(performance, 'now').mockImplementation(() => now);
  const worker = globalThis.Worker;
  Object.defineProperty(globalThis, 'Worker', { configurable: true, writable: true, value: class {
    constructor() {
      now = 23;
      throw new Error('thread unavailable');
    }
  } });
  try {
    await runWithContext('POST', '/cannot-start', async () => {
      await expect(jobs?.run('p', 'resolveSource', args)).rejects.toThrow('thread unavailable');
      expect(stageSnapshot()).toEqual({ tree_queue: { count: 1, wallMs: 23 } });
      now = 50;
      expect(stageSnapshot()).toEqual({ tree_queue: { count: 1, wallMs: 23 } });
    });
  } finally {
    globalThis.Worker = worker;
    clock.mockRestore();
  }
});
