/**
 * Integration test (real Postgres, local bare git repositories as the
 * remotes, Platinum faked at `fetch`): the bounds of the config git export
 * (Config Volume Plan P7.1). One version exports at most
 * `CONFIG_EXPORT_MAX_FILES` files and `CONFIG_EXPORT_MAX_BYTES` bytes, and one
 * project's run stops at its deadline (`CONFIG_EXPORT_RUN_MS`).
 *
 * - A version over a cap, exported as one whole tree: the listing (in pages)
 *   stops past the cap, and the project is `failed` with `version_too_large`
 *   before any file of it is read. Nothing is pushed. The next version under
 *   the caps exports, as one whole tree.
 * - A listing that names no size, or a version exported from its changed
 *   paths (Platinum's diff names no size): the reads stop once the bytes read
 *   pass the cap. A version over a cap with a newer version after it: the run
 *   goes on with the newest version alone.
 * - The deadline: a run whose volume reads are slow (a fake clock, no real
 *   sleep) stops reading, pushes nothing it did not build, and is `retrying`
 *   with `deadline_exceeded`. A version after the deadline is never started:
 *   no Platinum call names it, and the versions built before it are pushed.
 *   The reads in flight at the deadline stop then, before their own timeout
 *   (5 minutes from their start).
 *
 * A diff too large to read path by path, and a large branch folder:
 * `integration-config-git-export-large.test.ts`.
 */
import { afterAll, afterEach, beforeAll, describe, expect, jest, test } from 'bun:test';

const { CONFIG_EXPORT_MAX_BYTES, CONFIG_EXPORT_MAX_FILES, CONFIG_EXPORT_RUN_MS, runConfigGitExportTick, setConfigExportClock } = await import(
  '../projects/config-git-export/export'
);
const { BASE, at, fake, filesAt, install, log, remove, retireAll, setHead, statusOf, tipOf, trailerOf, v, workspace } = await import('./helpers/config-git-export');
const { settledOnFakeClock, untilOnFakeClock } = await import('./helpers/fake-clock');

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-git-export-bounds');
  install();
});
afterEach(() => {
  setConfigExportClock(null);
  fake.listPage = null;
  fake.unsized.clear();
});
afterAll(remove);

/** `n` small files under `folder`. */
const many = (n: number, folder = 'skills/many') => Object.fromEntries(Array.from({ length: n }, (_, i) => [`${folder}/${String(i).padStart(5, '0')}.md`, `File ${i}.\n`]));
/** One config file's largest size: 5 MiB. One string for every such file, so the test holds it once. */
const FILE = 'x'.repeat(5 * 1024 * 1024);
/** `n` files of 5 MiB each. */
const large = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`prompts/large/${String(i).padStart(2, '0')}.md`, FILE]));
/** Files of 5 MiB past the byte cap: 21 of them hold 105 MiB. */
const OVER_BYTES = Math.floor(CONFIG_EXPORT_MAX_BYTES / FILE.length) + 1;
/** The file reads of `version` since read `from`. */
const readsOf = (version: string, from: number) => fake.reads.slice(from).filter((r) => r.route === 'content' && r.at === version).length;
const listingsOf = (version: string, from: number) => fake.reads.slice(from).filter((r) => r.route === 'list' && r.at === version).length;
/** Git before any export: the seed commit. */
const SEEDED = ['README.md', 'agents/writer.md', 'apps/site/index.html', 'kortix.yaml', 'notes/plan.txt', 'workflows/old.yaml'];

describe('the bounds of the config git export', () => {
  test(`a version of more than ${CONFIG_EXPORT_MAX_FILES} files: failed with version_too_large before any file is read; nothing is pushed`, async () => {
    await retireAll();
    const w = await workspace([{}, { ...BASE, ...many(CONFIG_EXPORT_MAX_FILES) }]);
    const tip = tipOf(w.bare);
    const seen = fake.reads.length;
    await runConfigGitExportTick(at(0));

    expect(await statusOf(w.projectId)).toMatchObject({ status: 'failed', attempts: 1, lastErrorCode: 'version_too_large', nextAttemptAt: null, failedHeadVersionId: v(1), lastVersionId: null });
    expect(readsOf(v(1), seen)).toBe(0);
    expect(tipOf(w.bare)).toBe(tip);
  });

  test(`a version of more than ${CONFIG_EXPORT_MAX_BYTES} bytes: failed with version_too_large before any file is read; nothing is pushed`, async () => {
    await retireAll();
    const w = await workspace([{}, { ...BASE, ...large(OVER_BYTES) }]);
    const tip = tipOf(w.bare);
    const seen = fake.reads.length;
    await runConfigGitExportTick(at(0));

    expect(await statusOf(w.projectId)).toMatchObject({ status: 'failed', attempts: 1, lastErrorCode: 'version_too_large', nextAttemptAt: null, failedHeadVersionId: v(1), lastVersionId: null });
    expect(readsOf(v(1), seen)).toBe(0);
    expect(tipOf(w.bare)).toBe(tip);
  });

  test('the listing is read in pages and stops past the file cap', async () => {
    await retireAll();
    fake.listPage = 1000;
    // 7,002 files: 8 pages of 1,000; the 6th page passes 5,000 files.
    const w = await workspace([{}, { ...BASE, ...many(7000) }]);
    const seen = fake.reads.length;
    await runConfigGitExportTick(at(0));

    expect(await statusOf(w.projectId)).toMatchObject({ status: 'failed', lastErrorCode: 'version_too_large' });
    expect(listingsOf(v(1), seen)).toBe(Math.floor(CONFIG_EXPORT_MAX_FILES / 1000) + 1);
    expect(readsOf(v(1), seen)).toBe(0);
  });

  test('after a version over the caps, the next version under them exports as one whole tree; the large version is never read', async () => {
    await retireAll();
    const w = await workspace([{}, { ...BASE, ...large(OVER_BYTES) }]);
    await runConfigGitExportTick(at(0));
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'failed', lastErrorCode: 'version_too_large' });
    // The failed head is not looked at again.
    expect(await runConfigGitExportTick(at(1))).toBe(0);

    const small = fake.land(w.volumeId, { 'prompts/hello.md': 'Hello.\n' }, Object.keys(large(OVER_BYTES)));
    await setHead(w.projectId, small);
    const seen = fake.reads.length;
    expect(await runConfigGitExportTick(at(2))).toBe(1);

    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', attempts: 0, lastVersionId: small, lastErrorCode: null });
    expect(readsOf(v(1), seen)).toBe(0);
    expect(log(w.bare, 'main', 2).map((c) => trailerOf(c.body))).toEqual([small, undefined]);
    expect(filesAt(w.bare, 'main')).toEqual([...SEEDED, 'prompts/hello.md'].sort());
  });

  test('a version over the byte cap between two others, exported from its changed paths: its reads stop past the cap, and the run exports the newest version alone', async () => {
    await retireAll();
    const w = await workspace([{}, BASE]);
    await runConfigGitExportTick(at(0));
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v(1) });

    const files = OVER_BYTES + 9;
    const heavy = fake.land(w.volumeId, large(files));
    const after = fake.land(w.volumeId, { 'prompts/hello.md': 'Hello.\n' }, Object.keys(large(files)));
    await setHead(w.projectId, after);
    const seen = fake.reads.length;
    expect(await runConfigGitExportTick(at(1))).toBe(1);

    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: after, lastErrorCode: null });
    expect(readsOf(heavy, seen)).toBeGreaterThanOrEqual(OVER_BYTES);
    expect(readsOf(heavy, seen)).toBeLessThan(files);
    expect(log(w.bare, 'main', 2).map((c) => trailerOf(c.body))).toEqual([after, v(1)]);
    expect(filesAt(w.bare, 'main').filter((path) => path.startsWith('prompts/'))).toEqual(['prompts/hello.md']);
  });

  test('a listing that names no size: the reads stop once the bytes read pass the cap; failed with version_too_large, nothing pushed', async () => {
    await retireAll();
    const files = OVER_BYTES + 9;
    const w = await workspace([{}, { ...BASE, ...large(files) }]);
    for (const path of Object.keys(large(files))) fake.unsized.add(path);
    const tip = tipOf(w.bare);
    const seen = fake.reads.length;
    await runConfigGitExportTick(at(0));

    expect(await statusOf(w.projectId)).toMatchObject({ status: 'failed', lastErrorCode: 'version_too_large', lastVersionId: null });
    expect(readsOf(v(1), seen)).toBeGreaterThanOrEqual(OVER_BYTES);
    expect(readsOf(v(1), seen)).toBeLessThan(files);
    expect(tipOf(w.bare)).toBe(tip);
  });

  test('the deadline stops a slow run on a fake clock: retrying with deadline_exceeded, nothing pushed; the next run exports', async () => {
    await retireAll();
    const w = await workspace([{}, { ...BASE, ...many(20, 'prompts/slow') }]);
    const tip = tipOf(w.bare);
    // Every Platinum call takes a quarter of the run's time on the export's clock. No real sleep.
    let clock = 0;
    setConfigExportClock(() => clock);
    const platinum = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      clock += CONFIG_EXPORT_RUN_MS / 4;
      return platinum(input, init);
    }) as typeof fetch;
    const seen = fake.reads.length;
    try {
      await runConfigGitExportTick(at(0));
    } finally {
      globalThis.fetch = platinum;
    }

    expect(await statusOf(w.projectId)).toMatchObject({ status: 'retrying', attempts: 1, lastErrorCode: 'deadline_exceeded', lastVersionId: null, nextAttemptAt: at(1).toISOString() });
    expect(readsOf(v(1), seen)).toBeGreaterThan(0);
    expect(readsOf(v(1), seen)).toBeLessThan(22);
    expect(tipOf(w.bare)).toBe(tip);

    setConfigExportClock(null);
    expect(await runConfigGitExportTick(at(1))).toBe(1);
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v(1), lastErrorCode: null });
    expect(trailerOf(log(w.bare, 'main', 1)[0]!.body)).toBe(v(1));
  });

  test('the deadline is checked between versions: a version after it makes no Platinum call; the version built before it is pushed, retrying with deadline_exceeded; the next run exports the rest', async () => {
    await retireAll();
    const w = await workspace([{}, BASE]);
    await runConfigGitExportTick(at(0));
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v(1) });

    // Each version changes one file whose folder exists: its diff names one path, read once.
    const v2 = fake.land(w.volumeId, { 'agents/writer.md': 'You write well.\n' });
    const v3 = fake.land(w.volumeId, { 'agents/writer.md': 'You write very well.\n' });
    await setHead(w.projectId, v3);
    let clock = 0;
    setConfigExportClock(() => clock);
    const namingV3: string[] = [];
    const platinum = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.searchParams.get('at') === v3 || url.searchParams.get('to') === v3 || url.pathname.endsWith(`/${v3}`)) namingV3.push(url.pathname);
      // v2's only read started in time and uses up the run's time on the export's clock. No real sleep.
      if (url.pathname.endsWith('/files/content') && url.searchParams.get('at') === v2) clock = CONFIG_EXPORT_RUN_MS;
      return platinum(input, init);
    }) as typeof fetch;
    try {
      await runConfigGitExportTick(at(1));
    } finally {
      globalThis.fetch = platinum;
    }

    expect(namingV3).toEqual([]);
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'retrying', attempts: 1, lastErrorCode: 'deadline_exceeded', lastVersionId: v2, nextAttemptAt: at(2).toISOString() });
    expect(log(w.bare, 'main', 2).map((c) => trailerOf(c.body))).toEqual([v2, v(1)]);

    setConfigExportClock(null);
    expect(await runConfigGitExportTick(at(2))).toBe(1);
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v3, lastErrorCode: null });
    expect(trailerOf(log(w.bare, 'main', 1)[0]!.body)).toBe(v3);
  });

  test('the deadline stops the reads in flight: 4 reads that start 4 minutes into the run end at its deadline, 1 minute later, before their own timeout; retrying with deadline_exceeded, nothing pushed', async () => {
    await retireAll();
    // 8 prompts after 2 other files of one whole tree: two waves of 4 reads at once.
    const w = await workspace([{}, { ...BASE, ...many(8, 'prompts/slow') }]);
    const tip = tipOf(w.bare);
    const slow = /^content \/prompts\/slow\//;
    jest.useFakeTimers();
    let gate = fake.gate(slow, { volume: w.volumeId });
    let heldAtDeadline = -1;
    try {
      const tick = runConfigGitExportTick(at(0));
      await untilOnFakeClock(() => gate.pending() >= 4);
      // The first wave answers after 4 minutes; the second is held from then on.
      jest.advanceTimersByTime(4 * 60_000);
      const first = gate;
      gate = fake.gate(slow, { volume: w.volumeId });
      first.release();
      await untilOnFakeClock(() => gate.pending() >= 4);
      jest.advanceTimersByTime(CONFIG_EXPORT_RUN_MS - 4 * 60_000);
      heldAtDeadline = gate.pending();
      gate.release();
      await settledOnFakeClock(tick);
    } finally {
      gate.release();
      jest.useRealTimers();
    }

    expect(heldAtDeadline).toBe(0);
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'retrying', attempts: 1, lastErrorCode: 'deadline_exceeded', lastVersionId: null, nextAttemptAt: at(1).toISOString() });
    expect(tipOf(w.bare)).toBe(tip);
  });
});
