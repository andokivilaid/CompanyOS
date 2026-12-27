/**
 * Integration test (the app over HTTP, real Postgres, Platinum faked at
 * `fetch`): every request path of the config version routes (Config Volume
 * Plan P4.3) holds a fixed number of paths, whatever the size of a version's
 * changes or of the config, counted by the fake's calls.
 *
 * - The list: a version the path index lacks names the paths of ONE page of
 *   `LIST_PATHS_PER_VERSION` changes of Platinum's diff, at most that many
 *   (a rename names two), with `paths_truncated` when it changed more; while
 *   in flight, each such read holds 200 paths of the per-process budget and
 *   weighs 105,632 in the memo. A version the index names shows at most that
 *   many of its indexed paths, in byte order, from at most one more row of
 *   the index, read in the index's order.
 * - Paths sort as UTF-8 bytes: a sample from the diff, from the index, and
 *   the files of a detail.
 * - The detail: at most `CONFIG_VERSION_FILES_MAX` paths, from one diff page
 *   of that many changes, or from the index; the sides of its changed files
 *   come from one diff page: past it, `paths_truncated`, and the diff names
 *   the files that page holds. The list's shorter sample never stands in for
 *   the detail's.
 * - A revert of a version that changed more than `CONFIG_VERSION_FILES_MAX`
 *   paths: 400 `config_change_too_large` after that one page, before any other
 *   diff or file read.
 * - A restore's guard stops at `CONFIG_CHANGE_MAX_PATHS` files another write
 *   moved: 409 naming that many, no further diff page.
 * - The paths that loads in flight hold stay within one per-process budget
 *   (`CONFIG_VERSION_PATHS_IN_FLIGHT_MAX`), each workspace within its share
 *   (`CONFIG_VERSION_PATHS_PER_WORKSPACE_MAX`): a detail's content load that
 *   does not fit waits until another gives its paths back; each weighs
 *   4,273,152 in the memo while it loads. One workspace that opens details
 *   at once never delays another workspace's list or detail (a fake clock).
 *
 * Synthetic names only.
 */
import { afterAll, afterEach, beforeAll, describe, expect, jest, test } from 'bun:test';

const { eq, sql } = await import('drizzle-orm');
const { accountMembers, projectMembers, projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { app } = await import('../index');
const { createAccountToken } = await import('../repositories/account-tokens');
const { clearAuthorizeCaches } = await import('../iam/authorize');
const { insertIntoView } = await import('./helpers/compat-views');
const { fakePlatinum, workspaceWithVolume } = await import('./helpers/fake-config-volume');
type FakeDiffChange = import('./helpers/fake-config-volume').FakeDiffChange;
const service = await import('../projects/config-versions/service');
const { resetConfigVersionMemo, configVersionMemoBytes, configVersionPathsInFlight, LIST_PATHS_PER_VERSION, CONFIG_VERSION_PATHS_IN_FLIGHT_MAX, CONFIG_VERSION_PATHS_PER_WORKSPACE_MAX, DETAIL_CONTENT_PATHS } = service;
const { __setDetailDiffClockForTests } = await import('../projects/config-versions/detail-diff');
const { recordVersionPaths } = await import('../projects/config-volume/paths');
const { CONFIG_CHANGE_MAX_PATHS, CONFIG_VERSION_FILES_MAX } = await import('@kortix/api-contract');
const { settledOnFakeClock, untilOnFakeClock } = await import('./helpers/fake-clock');

const V = (n: number) => `vc_${String(n).padStart(26, '0')}`;
const BASE = { 'kortix.yaml': 'agents:\n  editor:\n    prompt_file: agents/editor.md\n', 'agents/editor.md': 'You edit.\n' };
type Files = Record<string, string | Uint8Array>;
/** `n` files under `folder/`, each holding `text`; the keys are in byte order. */
const many = (folder: string, n: number, text: string): Record<string, string> =>
  Object.fromEntries(Array.from({ length: n }, (_, i) => [`${folder}/${String(i).padStart(5, '0')}.md`, text]));
const DIFF_PAGE_CAP = 10_000;
const SYSTEM = { kind: 'system' as const, id: null, label: 'Kortix' };

const fake = fakePlatinum();
const created: string[] = [];
let labels = 0;

/** Real timers: yields until `done()` holds, at most `ms`. */
async function until(done: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!done() && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 5));
}

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-versions-ceilings');
  fake.install();
});

afterEach(() => {
  __setDetailDiffClockForTests();
  fake.beforeCommit = null;
  fake.diffPageMax = DIFF_PAGE_CAP;
  fake.diffs.clear();
  fake.clearFaults();
});

afterAll(async () => {
  fake.uninstall();
  for (const projectId of created) {
    await db.execute(sql`delete from kortix.account_tokens where project_id = ${projectId}`);
    await db.delete(projects).where(eq(projects.projectId, projectId));
  }
});

/**
 * Whether `promise` settles while a fake clock moves at most `ms`: 1 ms every
 * 64 turns of the event loop, as `untilOnFakeClock` moves it.
 */
async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let settled = false;
  const mark = () => {
    settled = true;
  };
  promise.then(mark, mark);
  for (let turn = 1, moved = 0; !settled && moved < ms; turn++) {
    if (turn % 64 === 0) {
      jest.advanceTimersByTime(1);
      moved++;
    }
    await new Promise((resolve) => setImmediate(resolve));
  }
  return settled;
}

/** A workspace served from its config volume (`versions`, the last is the head) and its owner's key. */
async function workspace(versions: Record<string, Files>) {
  const label = `cfgv-ceil-${++labels}-${crypto.randomUUID().slice(0, 6)}`;
  const { projectId, cv } = await workspaceWithVolume(fake, label, versions);
  created.push(projectId);
  await db.update(projects).set({ manifestPath: 'kortix.yaml', metadata: { experimental: { config_volume: true } } }).where(eq(projects.projectId, projectId));
  const [row] = await db.select().from(projects).where(eq(projects.projectId, projectId));
  const accountId = row!.accountId;
  const owner = crypto.randomUUID();
  await insertIntoView(db, accountMembers, [{ userId: owner, accountId, accountRole: 'owner', isSuperAdmin: false }]);
  await insertIntoView(db, projectMembers, [{ accountId, projectId, userId: owner, projectRole: 'manager' }]);
  const secret = (await createAccountToken({ accountId, userId: owner, projectId, name: 'cfgv-ceil', agentGrant: null as any })).secretKey;
  clearAuthorizeCaches();
  resetConfigVersionMemo();
  const call = async (method: 'GET' | 'POST', path: string, body?: unknown) => {
    const res = await app.request(`/v1/projects/${projectId}${path}`, {
      method,
      headers: { Authorization: `Bearer ${secret}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, text, body: (text ? JSON.parse(text) : null) as any };
  };
  const volumeId = cv.volume.name;
  const head = () => [...fake.volumes.get(volumeId)!.keys()].at(-1)!;
  const fileAtHead = (path: string) => fake.volumes.get(volumeId)!.get(head())!.get(path) ?? null;
  let reads = fake.reads.length;
  let writes = fake.writes.length;
  /** Count from here on. */
  const mark = () => {
    reads = fake.reads.length;
    writes = fake.writes.length;
  };
  const ours = () => new Set(fake.volumes.get(volumeId)!.keys());
  /** Calls of `route` since `mark()` at a version of this workspace. */
  const routeCalls = (route: string) => {
    const versions = ours();
    return fake.reads.slice(reads).filter((r) => r.route === route && r.at !== null && versions.has(r.at));
  };
  const plans = () => fake.writes.slice(writes).filter((w) => w.op === 'plan');
  /** Index `paths` as the ones `version` changed (the path index the write path fills). */
  const indexPaths = (version: string, paths: string[]) => recordVersionPaths(projectId, version, paths, SYSTEM, 'Indexed.', new Date(Date.UTC(2026, 0, 1)));
  return { projectId, volumeId, call, head, fileAtHead, mark, diffCalls: () => routeCalls('diff'), fileReads: () => routeCalls('content'), plans, indexPaths };
}

describe('the list names a fixed sample of each version', () => {
  test(`8 versions the path index lacks, each changing 100,000 paths: one diff page of ${LIST_PATHS_PER_VERSION} changes each, ${LIST_PATHS_PER_VERSION} paths each with paths_truncated`, async () => {
    // One list of 100,000 changes, answered as each version's own diff against its parent.
    const changes: FakeDiffChange[] = Array.from({ length: 100_000 }, (_, i) => ({ status: 'modified', path: `wide/${String(i).padStart(6, '0')}.md`, type: 'file' }));
    const ids = Array.from({ length: 8 }, (_, i) => V(i + 2));
    const w = await workspace({ [V(1)]: { ...BASE }, ...Object.fromEntries(ids.map((id, i) => [id, { ...BASE, 'docs/a.md': `A${i}\n` }])) });
    for (const id of ids) fake.diffs.set(id, changes);
    w.mark();
    const gate = fake.gate(/^diff /, { volume: w.volumeId });
    let request: ReturnType<typeof w.call> | null = null;
    try {
      request = w.call('GET', '/config/versions');
      await until(() => gate.pending() >= ids.length);
      // 8 diff pages in flight: each read holds 200 paths of the budget (100 changes, a path and an
      // old path each) and weighs 105,632 in the memo (100 paths of 1,024 bytes, 32 more each, 32).
      expect({ pending: gate.pending(), inUse: configVersionPathsInFlight.inUse, samples: configVersionMemoBytes().samples }).toEqual({
        pending: 8,
        inUse: 8 * 200,
        samples: 8 * 105_632,
      });
    } finally {
      gate.release();
    }
    const r = await request!;
    expect(r.status).toBe(200);
    expect(configVersionPathsInFlight.inUse).toBe(0);
    expect(r.body.versions.map((v: Record<string, any>) => [v.id, v.paths.length, v.paths_truncated ?? false])).toEqual([
      ...[...ids].reverse().map((id) => [id, LIST_PATHS_PER_VERSION, true]),
      [V(1), 0, false],
    ]);
    // Platinum names its changes in path order: the sample is the first of them, in byte order.
    expect(r.body.versions[0].paths).toEqual(changes.slice(0, LIST_PATHS_PER_VERSION).map((c) => c.path));
    expect(
      w
        .diffCalls()
        .map((d) => [d.at, d.limit])
        .sort(([a], [b]) => String(a).localeCompare(String(b))),
    ).toEqual(ids.map((id) => [id, LIST_PATHS_PER_VERSION]));
  }, 60_000);

  test(`a version whose first ${LIST_PATHS_PER_VERSION} changes are renames names ${LIST_PATHS_PER_VERSION} of their ${2 * LIST_PATHS_PER_VERSION} paths, in byte order, with paths_truncated`, async () => {
    // A rename names its old path and its new one: one page of 100 changes holds 200 paths.
    const n = (i: number) => String(i).padStart(3, '0');
    const renames: FakeDiffChange[] = Array.from({ length: LIST_PATHS_PER_VERSION }, (_, i) => ({ status: 'renamed', path: `new/${n(i)}.md`, old_path: `old/${n(i)}.md`, type: 'file' }));
    const w = await workspace({ [V(1)]: { ...BASE }, [V(2)]: { ...BASE, 'docs/a.md': 'A2\n' } });
    fake.diffs.set(V(2), renames);
    w.mark();
    const r = await w.call('GET', '/config/versions');
    expect(r.status).toBe(200);
    const [v2] = r.body.versions;
    // Byte order puts new/ before old/: the 100 new paths are the first 100 of the 200.
    expect({ paths: v2.paths, truncated: v2.paths_truncated ?? false }).toEqual({ paths: renames.map((c) => c.path), truncated: true });
    expect(w.diffCalls().map((d) => [d.at, d.limit])).toEqual([[V(2), LIST_PATHS_PER_VERSION]]);
  });

  test('paths sort as UTF-8 bytes: U+FF5E before a character past U+FFFF, which UTF-16 code units put first; in a sample from the diff, from the index, and in the files of a detail', async () => {
    const [astral, tilde] = ['agents/\u{1F600}.md', 'agents/\uFF5E.md'];
    const w = await workspace({
      [V(1)]: { ...BASE },
      [V(2)]: { ...BASE, 'docs/a.md': 'A2\n' },
      [V(3)]: { ...BASE, 'docs/a.md': 'A2\n', [astral]: 'x\n', [tilde]: 'y\n' },
    });
    // The fake names the diff's changes in UTF-16 order, as given: the astral path first.
    fake.diffs.set(V(2), [
      { status: 'added', path: astral, type: 'file' },
      { status: 'added', path: tilde, type: 'file' },
    ]);
    await w.indexPaths(V(3), [astral, tilde]);
    const list = await w.call('GET', '/config/versions');
    expect(list.status).toBe(200);
    const [v3, v2] = list.body.versions;
    expect({ fromDiff: v2.paths, fromIndex: v3.paths }).toEqual({ fromDiff: [tilde, astral], fromIndex: [tilde, astral] });
    const detail = await w.call('GET', `/config/versions/${V(3)}`);
    expect(detail.status).toBe(200);
    expect(detail.body.files.map((f: { path: string }) => f.path).filter((path: string) => path === astral || path === tilde)).toEqual([tilde, astral]);
  });

  test(`a version the path index names more than ${LIST_PATHS_PER_VERSION} paths of shows ${LIST_PATHS_PER_VERSION} of them with paths_truncated; one it names ${LIST_PATHS_PER_VERSION} paths of is whole, in byte order; no diff read`, async () => {
    const w = await workspace({ [V(1)]: { ...BASE }, [V(2)]: { ...BASE, 'docs/a.md': 'A2\n' }, [V(3)]: { ...BASE, 'docs/a.md': 'A3\n' } });
    const indexed = (n: number) => Array.from({ length: n }, (_, i) => `p/${String(i).padStart(5, '0')}.md`);
    await w.indexPaths(V(2), indexed(5_000));
    // Byte order puts the upper-case Z.md before a.md, and both before p/.
    await w.indexPaths(V(3), ['a.md', 'Z.md', ...indexed(LIST_PATHS_PER_VERSION - 2)]);
    w.mark();
    const r = await w.call('GET', '/config/versions');
    expect(r.status).toBe(200);
    const [v3, v2] = r.body.versions;
    expect({ v3: [v3.paths.length, v3.paths_truncated ?? false], v2: [v2.paths.length, v2.paths_truncated ?? false] }).toEqual({
      v3: [LIST_PATHS_PER_VERSION, false],
      v2: [LIST_PATHS_PER_VERSION, true],
    });
    expect(v3.paths.slice(0, 3)).toEqual(['Z.md', 'a.md', 'p/00000.md']);
    expect(v2.paths).toEqual(indexed(LIST_PATHS_PER_VERSION));
    expect(w.diffCalls()).toEqual([]);
  });

  test(`the list reads at most ${LIST_PATHS_PER_VERSION + 1} index rows of a version, in the index's order: a path the database sorts after them is never named, though byte order puts it first`, async () => {
    const w = await workspace({ [V(1)]: { ...BASE }, [V(2)]: { ...BASE, 'docs/a.md': 'A2\n' } });
    const lower = Array.from({ length: LIST_PATHS_PER_VERSION + 1 }, (_, i) => `p/${String(i).padStart(5, '0')}.md`);
    // The index's primary key orders paths by the database's collation (en-US), which puts Z.md after p/; byte order puts it first.
    const [order] = await db.execute<{ after: boolean }>(sql`select ${'Z.md'}::text > ${lower.at(-1)!}::text as after`);
    expect(order!.after).toBe(true);
    await w.indexPaths(V(2), ['Z.md', ...lower]);
    w.mark();
    const r = await w.call('GET', '/config/versions');
    expect(r.status).toBe(200);
    const v2 = r.body.versions.find((v: { id: string }) => v.id === V(2));
    expect({ paths: v2.paths, truncated: v2.paths_truncated ?? false }).toEqual({ paths: lower.slice(0, LIST_PATHS_PER_VERSION), truncated: true });
    expect(w.diffCalls()).toEqual([]);
  });
});

describe('the detail and a revert read a fixed number of paths', () => {
  test(`the detail of a version that changed more than ${CONFIG_VERSION_FILES_MAX} paths: the first ${CONFIG_VERSION_FILES_MAX} from one diff page, with paths_truncated, and its diff covers them; the list's shorter sample does not stand in`, async () => {
    const added = many('wide', CONFIG_VERSION_FILES_MAX + 50, 'W\n');
    const w = await workspace({ [V(1)]: { ...BASE }, [V(2)]: { ...BASE, ...added } });
    // A clock that never moves: no line diff hits the time budget.
    __setDetailDiffClockForTests(() => 0);
    // The list keeps a sample of V(2) of its own.
    const list = await w.call('GET', '/config/versions');
    expect(list.body.versions[0].paths).toHaveLength(LIST_PATHS_PER_VERSION);
    w.mark();
    const r = await w.call('GET', `/config/versions/${V(2)}`);
    expect(r.status).toBe(200);
    const first = Object.keys(added).slice(0, CONFIG_VERSION_FILES_MAX);
    expect({ paths: r.body.version.paths, truncated: r.body.version.paths_truncated }).toEqual({ paths: first, truncated: true });
    expect(r.body.diff.map((d: { path: string }) => d.path)).toEqual(first);
    // One page of the paths it changed (no `from`), one page of the two sides.
    expect(w.diffCalls().map((d) => [d.from ?? 'parent', d.limit])).toEqual([
      ['parent', CONFIG_VERSION_FILES_MAX],
      [V(1), DIFF_PAGE_CAP],
    ]);
  }, 30_000);

  test('the detail reads the sides of its changed files from one diff page: past it the version shows paths_truncated, and its diff names the files that page holds', async () => {
    // V(3) adds 21 files; the path index names two, one on each side of the first page of 2 changes.
    const w = await workspace({ [V(1)]: { ...BASE }, [V(2)]: { ...BASE, 'docs/a.md': 'A2\n' }, [V(3)]: { ...BASE, 'docs/a.md': 'A2\n', ...many('wide', 21, 'W\n') } });
    await w.indexPaths(V(3), ['wide/00000.md', 'wide/00020.md']);
    fake.diffPageMax = 2;
    __setDetailDiffClockForTests(() => 0);
    w.mark();
    const r = await w.call('GET', `/config/versions/${V(3)}`);
    expect(r.status).toBe(200);
    expect(r.body.version).toMatchObject({ id: V(3), paths: ['wide/00000.md', 'wide/00020.md'], paths_truncated: true });
    expect(r.body.diff.map((d: { path: string; status: string }) => [d.path, d.status])).toEqual([['wide/00000.md', 'added']]);
    expect(w.diffCalls().map((d) => d.from)).toEqual([V(2)]);
  });

  test(`a revert of a version that changed more than ${CONFIG_VERSION_FILES_MAX} paths: 400 config_change_too_large after one diff page of ${CONFIG_VERSION_FILES_MAX} changes, before any other diff or file read; nothing saved`, async () => {
    const w = await workspace({
      [V(1)]: { ...BASE },
      [V(2)]: { ...BASE, ...many('wide', CONFIG_VERSION_FILES_MAX + 1, 'W\n') },
      [V(3)]: { ...BASE, ...many('wide', CONFIG_VERSION_FILES_MAX + 1, 'W\n'), 'docs/a.md': 'A3\n' },
    });
    w.mark();
    const r = await w.call('POST', `/config/versions/${V(2)}/revert`, {});
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ status: 'refused', http_status: 400, code: 'config_change_too_large', version: V(2) });
    expect(r.body.error).toContain('a version never changes');
    expect(w.diffCalls().map((d) => [d.from ?? 'parent', d.limit])).toEqual([['parent', CONFIG_VERSION_FILES_MAX]]);
    expect({ plans: w.plans().length, reads: w.fileReads().length, head: w.head() }).toEqual({ plans: 0, reads: 0, head: V(3) });
  });
});

describe("a restore's guard names a fixed number of moved files", () => {
  test(`every path, while another write adds 700 config files before the save: 409 config_conflict naming the first ${CONFIG_CHANGE_MAX_PATHS}; the guard reads no diff page past the one that holds the next; nothing saved`, async () => {
    const w = await workspace({ [V(1)]: { ...BASE, 'docs/a.md': 'A1\n' }, [V(2)]: { ...BASE, 'docs/a.md': 'A2\n' } });
    const moved = many('wide', 700, 'W\n');
    let other: string | null = null;
    fake.beforeCommit = (volumeId) => {
      if (other || volumeId !== w.volumeId) return;
      other = fake.land(volumeId, moved);
      // From here on 100 changes a diff page: the guard's diff from the base to the new head fills 7 pages.
      fake.diffPageMax = 100;
    };
    w.mark();
    const r = await w.call('POST', '/config/restore', { version: V(1) });
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ status: 'refused', code: 'config_conflict' });
    expect(r.body.files).toEqual(Object.keys(moved).slice(0, CONFIG_CHANGE_MAX_PATHS));
    expect(r.body.error).toContain('and more');
    // The 501st moved file is on page 6.
    expect(w.diffCalls().filter((d) => d.from === V(2) && d.at === other)).toHaveLength(6);
    expect({ plans: w.plans().length, head: w.head(), a: w.fileAtHead('docs/a.md') }).toEqual({ plans: 1, head: other!, a: 'A2\n' });
  });
});

describe('one per-process budget of paths in flight', () => {
  test(`5 details of one workspace read at once: their content loads hold ${DETAIL_CONTENT_PATHS} paths each in the workspace's share of ${CONFIG_VERSION_PATHS_PER_WORKSPACE_MAX}, so 1 lists its version and 4 wait until it gives its paths back; all answer 200`, async () => {
    const ids = [2, 3, 4, 5, 6].map(V);
    const w = await workspace({ [V(1)]: { ...BASE }, ...Object.fromEntries(ids.map((id, i) => [id, { ...BASE, 'docs/a.md': `A${i}\n` }])) });
    const gate = fake.gate(/^list \/$/, { volume: w.volumeId });
    let requests: Array<ReturnType<typeof w.call>> = [];
    try {
      requests = ids.map((id) => w.call('GET', `/config/versions/${id}`));
      await until(() => gate.pending() + configVersionPathsInFlight.waiting >= ids.length);
      // 23,002 paths each (1,000 changed paths, 2 × 1,001 of the listing, 2 × 10,000 of one diff page): 1 fits in 25,000, and
      // the 4 other details wait in the workspace's queue (for their changed paths, 2,000, or their content, 23,002).
      expect({ listing: gate.pending(), waiting: configVersionPathsInFlight.waiting, inUse: configVersionPathsInFlight.inUse }).toEqual({
        listing: 1,
        waiting: ids.length - 1,
        inUse: 23_002,
      });
      // A content load is in the memo while it waits or lists: each weighs 4,273,152 (1,000 files with a hash, 1,000 diff entries, 2 MiB of patches).
      expect(configVersionMemoBytes().details % 4_273_152).toBe(0);
    } finally {
      gate.release();
    }
    const answers = await Promise.all(requests);
    expect(answers.map((a) => a.status)).toEqual(ids.map(() => 200));
    expect({ inUse: configVersionPathsInFlight.inUse, waiting: configVersionPathsInFlight.waiting }).toEqual({ inUse: 0, waiting: 0 });
  });

  test(`the details of 5 workspaces read at once: ${Math.floor(CONFIG_VERSION_PATHS_IN_FLIGHT_MAX / DETAIL_CONTENT_PATHS)} list their version, ${Math.floor(CONFIG_VERSION_PATHS_IN_FLIGHT_MAX / DETAIL_CONTENT_PATHS) * DETAIL_CONTENT_PATHS} of the ${CONFIG_VERSION_PATHS_IN_FLIGHT_MAX} paths, and the fifth waits until one gives its paths back; all answer 200`, async () => {
    const all = [];
    for (let i = 0; i < 5; i++) all.push(await workspace({ [V(1)]: { ...BASE }, [V(2)]: { ...BASE, 'docs/a.md': `A${i}\n` } }));
    const fits = 4;
    // One gate on every volume: the fake holds one gate at a time.
    const gate = fake.gate(/^list \/$/);
    let requests: Array<Promise<{ status: number }>> = [];
    try {
      requests = all.map((w) => w.call('GET', `/config/versions/${V(2)}`));
      await until(() => gate.pending() + configVersionPathsInFlight.waiting >= all.length);
      expect({ listing: gate.pending(), waiting: configVersionPathsInFlight.waiting, inUse: configVersionPathsInFlight.inUse }).toEqual({
        listing: fits,
        waiting: all.length - fits,
        inUse: fits * 23_002,
      });
    } finally {
      gate.release();
    }
    const answers = await Promise.all(requests);
    expect(answers.map((a) => a.status)).toEqual(all.map(() => 200));
    expect({ inUse: configVersionPathsInFlight.inUse, waiting: configVersionPathsInFlight.waiting }).toEqual({ inUse: 0, waiting: 0 });
  });

  test("one workspace that opens 5 details at once, their listings held: another workspace's list (a version the path index lacks) and detail answer 200 within 10 s of a fake clock, while the 5 loads still wait", async () => {
    const ids = [2, 3, 4, 5, 6].map(V);
    const busy = await workspace({ [V(1)]: { ...BASE }, ...Object.fromEntries(ids.map((id, i) => [id, { ...BASE, 'docs/a.md': `A${i}\n` }])) });
    const other = await workspace({ [V(1)]: { ...BASE }, [V(2)]: { ...BASE, 'docs/b.md': 'B\n' } });
    __setDetailDiffClockForTests(() => 0);
    const gate = fake.gate(/^list \/$/, { volume: busy.volumeId });
    let held: Array<ReturnType<typeof busy.call>> = [];
    let answered = false;
    let others: Promise<Array<Awaited<ReturnType<typeof other.call>>>> | null = null;
    jest.useFakeTimers();
    try {
      held = ids.map((id) => busy.call('GET', `/config/versions/${id}`));
      // Every load of the busy workspace lists its version or waits for paths.
      await untilOnFakeClock(() => gate.pending() >= 1 && gate.pending() + configVersionPathsInFlight.waiting >= ids.length);
      others = Promise.all([other.call('GET', '/config/versions'), other.call('GET', `/config/versions/${V(2)}`)]);
      // The clock moves 1 ms every 64 turns of the event loop, so the bound also caps the real time the two requests'
      // I/O takes: 1 s (about 0.2 s of real time) failed with 3 DB suites in parallel. A request that waits for the
      // busy workspace never settles before `gate.release()`, whatever the bound.
      answered = await settlesWithin(others, 10_000);
      expect({ answered, busyStillHeld: gate.pending() >= 1 }).toEqual({ answered: true, busyStillHeld: true });
    } finally {
      gate.release();
      if (others) await settledOnFakeClock(others);
      await settledOnFakeClock(Promise.all(held));
      jest.useRealTimers();
    }
    const [list, detail] = await others!;
    expect([list.status, detail.status]).toEqual([200, 200]);
    // The list read the diff of V(2) of the other workspace: the path index lacks it.
    expect(list.body.versions[0]).toMatchObject({ id: V(2), paths: ['docs/b.md'] });
    expect(detail.body.version).toMatchObject({ id: V(2), paths: ['docs/b.md'] });
    expect((await Promise.all(held)).map((a) => a.status)).toEqual(ids.map(() => 200));
    expect({ inUse: configVersionPathsInFlight.inUse, waiting: configVersionPathsInFlight.waiting }).toEqual({ inUse: 0, waiting: 0 });
  }, 60_000);
});
