/**
 * Integration test (the app over HTTP, real Postgres, Platinum faked at
 * `fetch`): what the config version routes read and hold (Config Volume Plan
 * P4.3), counted by the fake's reads.
 *
 * - Restore and revert decide from Platinum's diff between the two versions:
 *   a path it does not name is never read, however large the tree. Every
 *   path it names, every byte to write and every byte to compare is counted
 *   from the diff's sizes before any file read: past the bounds of one change,
 *   400 `config_change_too_large`, nothing saved. A path whose sizes differ is
 *   a write for certain: only its side to write is read. A folder change is no
 *   path to restore; a move is two; workspace content is left as it is. A
 *   given path the diff does not name is never read: equal at both (`noop`),
 *   or at neither (400 `config_path_not_found`), by one stat at the head. A
 *   file whose bytes are equal at one size (a mode change alone) is neither
 *   written nor counted as a write.
 * - A restore's message names how many paths it restores, never which.
 * - A restore guards its scope without reading a file: after `head_moved`,
 *   a config file another write adds or moves answers 409, and so does a mode
 *   change alone of a path it names; no file but the change's own is read.
 * - Platinum's diff is read in pages of 10,000 changes, at most 10 pages:
 *   changes that fill more answer 400 `config_change_too_large` on a restore,
 *   before any file read, nothing saved. The list, the detail and a revert
 *   read one page of the changes a version made: a revert of a version that
 *   made more answers 400, and the list and the detail show it with
 *   `paths_truncated`. A page Platinum answers 409
 *   `index_pending` is asked again. A change it names that cannot be read (a
 *   rename with no old path, a file with no size): 503 `diff_invalid`, before
 *   any file read, nothing saved.
 * - The request deadline (a fake clock): at the 503 `request_deadline`, the
 *   reads of a detail, a restore and a revert, a restore's guard diff, and
 *   the write path's reads before its save, stop; no save is sent after it.
 *   The next detail reads the version again.
 * - The detail lists the version in pages of `CONFIG_VERSION_FILES_MAX` + 1
 *   entries and stops one file past that bound (`files_truncated`): a config
 *   of more than 10,000 files is listed no further, and the parent is never
 *   listed. A detail in which a file hit a time bound of its diff is read
 *   again the next time (the clock is injected).
 * - The detail hashes at most `CONFIG_VERSION_HASH_MAX_BYTES` of files by
 *   their listed sizes, in byte order: a file past what is left, or with no
 *   listed size, has `sha256: null` and is never read.
 * - The diff reads at most `CONFIG_VERSION_DIFF_READ_MAX_BYTES` by the sizes
 *   Platinum's diff names for both sides, in byte order: a path past what is
 *   left, or over `CONFIG_VERSION_DIFF_TEXT_MAX_BYTES` by itself, is
 *   `too_large` and never read; a later path that fits is still read. A file
 *   a listing names no size for is read by the diff's size.
 * - A restore path that names no config file: 400 `config_path_invalid`.
 *
 * Big files share one buffer in the fake. Synthetic names only.
 */
import { afterAll, afterEach, beforeAll, describe, expect, jest, spyOn, test } from 'bun:test';

const { eq, sql } = await import('drizzle-orm');
const { accountMembers, projectMembers, projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { app } = await import('../index');
const { createAccountToken } = await import('../repositories/account-tokens');
const { clearAuthorizeCaches } = await import('../iam/authorize');
const { insertIntoView } = await import('./helpers/compat-views');
const { fakePlatinum, workspaceWithVolume, LISTED_MTIME } = await import('./helpers/fake-config-volume');
const { settledOnFakeClock, untilOnFakeClock } = await import('./helpers/fake-clock');
type DiffChange = import('./helpers/fake-config-volume').DiffChange;
const { RequestDeadlineHTTPException } = await import('../middleware/request-deadline');
const service = await import('../projects/config-versions/service');
const { resetConfigVersionMemo } = service;
const { __setDetailDiffClockForTests } = await import('../projects/config-versions/detail-diff');
const {
  CONFIG_CHANGE_MAX_BYTES,
  CONFIG_CHANGE_MAX_PATHS,
  CONFIG_VERSION_DIFF_READ_MAX_BYTES,
  CONFIG_VERSION_DIFF_TEXT_MAX_BYTES,
  CONFIG_VERSION_FILES_MAX,
  CONFIG_VERSION_HASH_MAX_BYTES,
} = await import('@kortix/api-contract');

const V = (n: number) => `vc_${String(n).padStart(26, '0')}`;
const MiB = 1024 * 1024;
/** The most 1 MiB files one change writes. */
const FIT = Math.floor(CONFIG_CHANGE_MAX_BYTES / MiB);
const A = new Uint8Array(MiB).fill(0x61);
/** The size of `A`, other bytes. */
const B = new Uint8Array(MiB).fill(0x62);
/** One byte longer than `A`: the listings alone show a difference. */
const B_LONGER = new Uint8Array(MiB + 1).fill(0x62);
const BASE = { 'kortix.yaml': 'agents:\n  editor:\n    prompt_file: agents/editor.md\n', 'agents/editor.md': 'You edit.\n' };
type Files = Record<string, string | Uint8Array>;
/** `n` files under `big/`, each holding `bytes`. */
const big = (n: number, bytes: Uint8Array): Files => Object.fromEntries(Array.from({ length: n }, (_, i) => [`big/${String(i).padStart(3, '0')}.md`, bytes]));
/** `n` files under `folder/`, each holding `text`. */
const many = (folder: string, n: number, text: string): Files => Object.fromEntries(Array.from({ length: n }, (_, i) => [`${folder}/${String(i).padStart(5, '0')}.md`, text]));
/** The request deadline with `REQUEST_DEADLINE_MS` unset (`middleware/request-deadline.ts`). */
const REQUEST_DEADLINE_MS = 25_000;
/** Platinum's cap of one diff page. */
const DIFF_PAGE_CAP = 10_000;

const fake = fakePlatinum();
const created: string[] = [];
let labels = 0;

/** Waits on the fake clock (`untilOnFakeClock`) until the gate holds `n` Platinum calls, or a request answered without waiting. */
async function untilHeld(gate: { pending: () => number }, n: number, requests: Array<Promise<unknown>>): Promise<void> {
  let answered = false;
  const done = () => {
    answered = true;
  };
  for (const request of requests) void request.then(done, done);
  await untilOnFakeClock(() => gate.pending() >= n || answered);
  expect(gate.pending()).toBe(n);
}

/** The outcome of the first call `spy` passed through: the work a request's deadline left running, to its end (on the fake clock). */
async function firstCall(spy: { mock: { results: Array<{ value: unknown }> } }): Promise<unknown> {
  for (let turn = 0; !spy.mock.results[0]; turn++) {
    if (turn === 1_000) throw new Error('the route never called the service');
    await new Promise((resolve) => setImmediate(resolve));
  }
  return settledOnFakeClock(spy.mock.results[0]!.value as Promise<unknown>);
}

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-versions-cost');
  fake.install();
});

afterEach(() => {
  __setDetailDiffClockForTests();
  fake.beforeCommit = null;
  fake.pagesListings = false;
  fake.diffPageMax = DIFF_PAGE_CAP;
  fake.diffAlso.length = 0;
  fake.clearFaults();
});

afterAll(async () => {
  fake.uninstall();
  for (const projectId of created) {
    await db.execute(sql`delete from kortix.account_tokens where project_id = ${projectId}`);
    await db.delete(projects).where(eq(projects.projectId, projectId));
  }
});

/** A workspace served from its config volume (`versions`, the last is the head) and its owner's key. */
async function workspace(versions: Record<string, Files>) {
  const label = `cfgv-cost-${++labels}-${crypto.randomUUID().slice(0, 6)}`;
  const { projectId, cv } = await workspaceWithVolume(fake, label, versions);
  created.push(projectId);
  await db.update(projects).set({ manifestPath: 'kortix.yaml', metadata: { experimental: { config_volume: true } } }).where(eq(projects.projectId, projectId));
  const [row] = await db.select().from(projects).where(eq(projects.projectId, projectId));
  const accountId = row!.accountId;
  const owner = crypto.randomUUID();
  await insertIntoView(db, accountMembers, [{ userId: owner, accountId, accountRole: 'owner', isSuperAdmin: false }]);
  await insertIntoView(db, projectMembers, [{ accountId, projectId, userId: owner, projectRole: 'manager' }]);
  const secret = (await createAccountToken({ accountId, userId: owner, projectId, name: 'cfgv-cost', agentGrant: null as any })).secretKey;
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
  const fileAtHead = (path: string) => {
    const bytes = fake.volumes.get(volumeId)!.get(head())!.get(path);
    return bytes === undefined ? null : typeof bytes === 'string' ? bytes : new TextDecoder().decode(bytes);
  };
  let reads = fake.reads.length;
  let writes = fake.writes.length;
  let listed = fake.listings.length;
  /** Count from here on. */
  const mark = () => {
    reads = fake.reads.length;
    writes = fake.writes.length;
    listed = fake.listings.length;
  };
  const ours = () => new Set(fake.volumes.get(volumeId)!.keys());
  /**
   * File reads of this workspace's versions since `mark()` (every path, or the
   * ones `match` names), with the version each named. A read of another
   * volume's version is not counted: an earlier test's save publishes a config
   * release in the background, which reads every file at its new version.
   */
  const fileReads = (match: (path: string) => boolean = () => true) => {
    const versions = ours();
    return fake.reads.slice(reads).filter((r) => r.route === 'content' && r.at !== null && versions.has(r.at) && match(r.path));
  };
  /** Diff pages asked since `mark()` that end at a version of this workspace. */
  const diffCalls = () => {
    const versions = ours();
    return fake.reads.slice(reads).filter((r) => r.route === 'diff' && r.at !== null && versions.has(r.at));
  };
  /** Listing pages answered since `mark()` at a version of this workspace: path, version, the `limit` asked, the entries answered. */
  const listings = () => {
    const versions = ours();
    return fake.listings.slice(listed).filter((l) => l.at !== null && versions.has(l.at));
  };
  const plans = () => fake.writes.slice(writes).filter((w) => w.op === 'plan');
  return { volumeId, call, head, fileAtHead, mark, fileReads, diffCalls, listings, plans };
}

const underBig = (path: string) => path.startsWith('/big/');

describe('restore: what it reads and holds', () => {
  test('every path, 30 equal files of 1 MiB and 2 that differ: 200; a path Platinum\'s diff does not name is never read, a file whose sizes differ is read on the version side only, one at equal sizes on both', async () => {
    const w = await workspace({
      [V(1)]: { ...BASE, ...big(30, A), 'docs/guide.md': 'Old guide.\n', 'docs/sized.md': 'short\n' },
      [V(2)]: { ...BASE, ...big(30, A), 'docs/guide.md': 'New guide.\n', 'docs/sized.md': 'a longer text\n' },
    });
    w.mark();
    const r = await w.call('POST', '/config/restore', { version: V(1) });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: 'applied', noop: false, version: { message: `Restore all to ${V(1)}` } });
    expect(w.fileAtHead('docs/guide.md')).toBe('Old guide.\n');
    expect(w.fileAtHead('docs/sized.md')).toBe('short\n');
    expect(w.plans().map((p) => p.files)).toEqual([['docs/guide.md', 'docs/sized.md']]);
    // The diff names docs/guide.md and docs/sized.md only: no file under big/ is read.
    expect(w.fileReads(underBig)).toEqual([]);
    // docs/guide.md has equal sizes: the restore reads both sides. docs/sized.md's sizes differ: the restore reads the
    // version's side only. The write path then reads each written file at the head once, for its own checks.
    const readsOf = (path: string) => w.fileReads((p) => p === path).map((read) => read.at).sort();
    expect(readsOf('/docs/guide.md')).toEqual([V(1), V(2), V(2)]);
    expect(readsOf('/docs/sized.md')).toEqual([V(1), V(2)]);
  });

  test(`every path, ${FIT + 15} files of 1 MiB whose bytes differ at equal sizes: 400 config_change_too_large before any file read, as comparing them passes the byte bound; nothing saved`, async () => {
    const w = await workspace({ [V(1)]: { ...BASE, ...big(FIT + 15, A) }, [V(2)]: { ...BASE, ...big(FIT + 15, B) } });
    w.mark();
    const r = await w.call('POST', '/config/restore', { version: V(1) });
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ status: 'refused', http_status: 400, code: 'config_change_too_large' });
    expect(w.head()).toBe(V(2));
    expect(w.plans()).toEqual([]);
    expect(w.fileReads()).toEqual([]);
  });

  test('every path, 30 files of 1 MiB another version rewrote with the same bytes: 400 config_change_too_large before any file read, as comparing them passes the byte bound; nothing saved', async () => {
    // Platinum names a path whose entry changed, here its mode: the bytes are equal, and only a compare of both sides shows it.
    const w = await workspace({ [V(1)]: { ...BASE, ...big(30, A) }, [V(2)]: { ...BASE, ...big(30, A) } });
    fake.modesAt.set(w.head(), new Map(Object.keys(big(30, A)).map((path) => [path, 0o755])));
    try {
      w.mark();
      const r = await w.call('POST', '/config/restore', { version: V(1) });
      expect(r.status).toBe(400);
      expect(r.body).toMatchObject({ status: 'refused', http_status: 400, code: 'config_change_too_large' });
      expect(w.fileReads()).toEqual([]);
      expect(w.plans()).toEqual([]);
      expect(w.head()).toBe(V(2));
    } finally {
      fake.modesAt.delete(w.head());
    }
  });

  test(`every path, ${CONFIG_CHANGE_MAX_PATHS + 1} files changed at equal sizes: 400 config_change_too_large before any file read; nothing saved`, async () => {
    const files = (text: string) => Object.fromEntries(Array.from({ length: CONFIG_CHANGE_MAX_PATHS + 1 }, (_, i) => [`many/${String(i).padStart(3, '0')}.md`, text]));
    const w = await workspace({ [V(1)]: { ...BASE, ...files('A\n') }, [V(2)]: { ...BASE, ...files('B\n') } });
    w.mark();
    const r = await w.call('POST', '/config/restore', { version: V(1) });
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ status: 'refused', http_status: 400, code: 'config_change_too_large' });
    expect(w.fileReads()).toEqual([]);
    expect(w.plans()).toEqual([]);
    expect(w.head()).toBe(V(2));
  });

  test('every path, 30 files of 1 MiB whose sizes differ: 400 config_change_too_large before any file read; nothing saved', async () => {
    const w = await workspace({ [V(1)]: { ...BASE, ...big(30, A) }, [V(2)]: { ...BASE, ...big(30, B_LONGER) } });
    w.mark();
    const r = await w.call('POST', '/config/restore', { version: V(1) });
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ code: 'config_change_too_large' });
    expect(w.fileReads()).toEqual([]);
    expect(w.plans()).toEqual([]);
    expect(w.head()).toBe(V(2));
  });

  test('every path, 3 files of 4 MiB whose mode alone another version changed and 3 of 4.5 MiB whose sizes differ: 200; a file whose bytes are equal is neither written nor counted as a write', async () => {
    const SAME = new Uint8Array(4 * MiB).fill(0x63);
    const SIZED = new Uint8Array(4.5 * MiB).fill(0x64);
    const SIZED_LONGER = new Uint8Array(4.5 * MiB + 1).fill(0x64);
    // Compared: 3 × (4 + 4) MiB. Written: 3 × 4.5 MiB. The equal files counted as writes too would pass the byte bound of one change: 400.
    expect([6 * SAME.byteLength <= CONFIG_CHANGE_MAX_BYTES, 3 * SIZED.byteLength <= CONFIG_CHANGE_MAX_BYTES, 3 * (SIZED.byteLength + SAME.byteLength) > CONFIG_CHANGE_MAX_BYTES]).toEqual([true, true, true]);
    const same: Files = { 'same/0.md': SAME, 'same/1.md': SAME, 'same/2.md': SAME };
    const sized = (bytes: Uint8Array): Files => ({ 'sized/0.md': bytes, 'sized/1.md': bytes, 'sized/2.md': bytes });
    const w = await workspace({ [V(1)]: { ...BASE, ...same, ...sized(SIZED) }, [V(2)]: { ...BASE, ...same, ...sized(SIZED_LONGER) } });
    // Platinum names a path whose entry changed, here its mode: the bytes are equal, and only a compare of both sides shows it.
    fake.modesAt.set(V(2), new Map(Object.keys(same).map((path) => [path, 0o755])));
    try {
      w.mark();
      const r = await w.call('POST', '/config/restore', { version: V(1) });
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ status: 'applied', noop: false });
      expect(w.plans().map((p) => p.files)).toEqual([Object.keys(sized(SIZED))]);
      // Each equal file was read on both sides to compare, then left as it is.
      expect(w.fileReads((path) => path.startsWith('/same/')).map((read) => read.at).sort()).toEqual([V(1), V(1), V(1), V(2), V(2), V(2)]);
      expect(w.fileAtHead('sized/0.md')).toHaveLength(SIZED.byteLength);
    } finally {
      fake.modesAt.delete(V(2));
    }
  });

  test('the message names how many paths it restores and the version, never a path', async () => {
    const w = await workspace({
      [V(1)]: { ...BASE, 'docs/a.md': 'A1\n', 'docs/b.md': 'B1\n', 'docs/c.md': 'C1\n' },
      [V(2)]: { ...BASE, 'docs/a.md': 'A2\n', 'docs/b.md': 'B2\n', 'docs/c.md': 'C2\n' },
    });
    const two = await w.call('POST', '/config/restore', { version: V(1), paths: ['docs/a.md', 'docs/b.md'] });
    expect(two.status).toBe(200);
    expect(two.body.version.message).toBe(`Restore 2 paths to ${V(1)}`);
    const one = await w.call('POST', '/config/restore', { version: V(1), paths: ['docs/c.md'], message: 'Back to the first draft.' });
    expect(one.status).toBe(200);
    expect(one.body.version.message).toBe(`Restore 1 path to ${V(1)}\n\nBack to the first draft.`);
    const list = await w.call('GET', '/config/versions?limit=2');
    expect(list.body.versions.map((v: { message: string }) => v.message.split('\n')[0])).toEqual([`Restore 1 path to ${V(1)}`, `Restore 2 paths to ${V(1)}`]);
    for (const text of [two.text, one.text]) expect(text).not.toContain('docs/');
  });

  test('a path that names no config file: 400 config_path_invalid naming each; nothing saved', async () => {
    const w = await workspace({ [V(1)]: { ...BASE, 'docs/a.md': 'A1\n' }, [V(2)]: { ...BASE, 'docs/a.md': 'A2\n' } });
    w.mark();
    const bad = ['../escape.md', 'memory/notes.md', 'apps/site/index.html'];
    const r = await w.call('POST', '/config/restore', { version: V(1), paths: [...bad, 'docs/a.md'] });
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ status: 'refused', http_status: 400, code: 'config_path_invalid', paths: bad });
    expect(w.plans()).toEqual([]);
    expect(w.head()).toBe(V(2));
  });
});

describe('restore: the paths it guards', () => {
  const versions = () => ({ [V(1)]: { ...BASE, 'docs/a.md': 'A1\n' }, [V(2)]: { ...BASE, 'docs/a.md': 'A2\n' } });

  test('every path: a config file another write adds between the read and the save: 409 config_conflict naming it; after head_moved no file but the change\'s own is read; nothing saved', async () => {
    const w = await workspace({ [V(1)]: { ...BASE, ...big(10, A), 'docs/a.md': 'A1\n' }, [V(2)]: { ...BASE, ...big(10, A), 'docs/a.md': 'A2\n' } });
    let other: string | null = null;
    fake.beforeCommit = (volumeId) => {
      if (other || volumeId !== w.volumeId) return;
      other = fake.land(volumeId, { 'prompts/added.md': 'Added by another write.\n' });
      // The retry after head_moved is counted from here.
      w.mark();
    };
    const r = await w.call('POST', '/config/restore', { version: V(1) });
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ status: 'refused', http_status: 409, code: 'config_conflict', files: ['prompts/added.md'] });
    // The change's own path, read at the new head for its own check; no file the restore found equal.
    expect(w.fileReads().map((read) => [read.path, read.at])).toEqual([['/docs/a.md', other]]);
    expect(w.head()).toBe(other!);
    expect(w.fileAtHead('docs/a.md')).toBe('A2\n');
  });

  test('a given path whose mode alone another write changes: 409 config_conflict naming it; after head_moved no file but the change\'s own is read; nothing saved', async () => {
    const w = await workspace(versions());
    let other: string | null = null;
    fake.beforeCommit = (volumeId) => {
      if (other || volumeId !== w.volumeId) return;
      other = fake.land(volumeId, { 'kortix.yaml': BASE['kortix.yaml'] }, [], { 'kortix.yaml': 0o755 });
      w.mark();
    };
    // kortix.yaml is equal at V1 and V2: the restore writes docs/a.md and guards kortix.yaml.
    const r = await w.call('POST', '/config/restore', { version: V(1), paths: ['docs/a.md', 'kortix.yaml'] });
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ status: 'refused', http_status: 409, code: 'config_conflict', files: ['kortix.yaml'] });
    expect(w.fileReads().map((read) => [read.path, read.at])).toEqual([['/docs/a.md', other]]);
    expect(w.head()).toBe(other!);
    expect(w.fileAtHead('docs/a.md')).toBe('A2\n');
  });
});

describe('restore: the paths its diff does not name', () => {
  test('a given path both versions hold equal is read nowhere (200 noop); a given path neither holds: 400 config_path_not_found naming it', async () => {
    const w = await workspace({ [V(1)]: { ...BASE, ...big(3, A) }, [V(2)]: { ...BASE, ...big(3, A), 'docs/b.md': 'B\n' } });
    w.mark();
    const same = await w.call('POST', '/config/restore', { version: V(1), paths: ['big/000.md'] });
    expect(same.status).toBe(200);
    expect(same.body).toMatchObject({ status: 'applied', noop: true, version: { id: V(2) } });
    expect(w.fileReads()).toEqual([]);
    const missing = await w.call('POST', '/config/restore', { version: V(1), paths: ['big/000.md', 'docs/none.md'] });
    expect(missing.status).toBe(400);
    expect(missing.body).toMatchObject({ status: 'refused', http_status: 400, code: 'config_path_not_found', paths: ['docs/none.md'] });
    expect(w.fileReads()).toEqual([]);
    expect(w.plans()).toEqual([]);
  });

  test('every path: workspace content the diff names is left as it is; the config file is restored', async () => {
    const w = await workspace({ [V(1)]: { ...BASE, 'docs/a.md': 'A1\n' }, [V(2)]: { ...BASE, 'docs/a.md': 'A2, longer\n', 'memory/note.md': 'A note.\n' } });
    const r = await w.call('POST', '/config/restore', { version: V(1) });
    expect(r.status).toBe(200);
    expect(w.plans().map((p) => [p.files, p.removes])).toEqual([[['docs/a.md'], []]]);
    expect(w.fileAtHead('docs/a.md')).toBe('A1\n');
    expect(w.fileAtHead('memory/note.md')).toBe('A note.\n');
  });
});

describe('restore: what Platinum\'s diff names', () => {
  test('a folder change is no path to restore: the restore saves the file the diff names only', async () => {
    const w = await workspace({ [V(1)]: { ...BASE, 'docs/a.md': 'A1\n' }, [V(2)]: { ...BASE, 'docs/a.md': 'A2, longer\n' } });
    const folder = { type: 'dir', size: 0, mode: 0o755, mtime: LISTED_MTIME };
    fake.diffAlso.push({ status: 'added', path: '/docs/sub', old_path: null, type: 'dir', before: null, after: folder });
    try {
      const r = await w.call('POST', '/config/restore', { version: V(1) });
      expect(r.status).toBe(200);
      expect(w.plans().map((p) => [p.files, p.removes])).toEqual([[['docs/a.md'], []]]);
      expect(w.fileAtHead('docs/a.md')).toBe('A1\n');
    } finally {
      fake.diffAlso.length = 0;
    }
  });

  test('a move the diff names as one rename: the restore writes the old path back and removes the new one', async () => {
    const w = await workspace({ [V(1)]: { ...BASE, 'prompts/old.md': 'Moved.\n' }, [V(2)]: { ...BASE, 'prompts/new.md': 'Moved.\n' } });
    fake.pairsRenames = true;
    try {
      const r = await w.call('POST', '/config/restore', { version: V(1) });
      expect(r.status).toBe(200);
      expect(w.plans().map((p) => [p.files, p.removes])).toEqual([[['prompts/old.md'], ['prompts/new.md']]]);
      expect(w.fileAtHead('prompts/old.md')).toBe('Moved.\n');
      expect(w.fileAtHead('prompts/new.md')).toBeNull();
    } finally {
      fake.pairsRenames = false;
    }
  });
});

describe('revert: what it reads and holds', () => {
  test('a version that removed 30 files of 1 MiB: 400 config_change_too_large before any file read; nothing saved', async () => {
    const w = await workspace({ [V(1)]: { ...BASE, ...big(30, A) }, [V(2)]: { ...BASE } });
    w.mark();
    const r = await w.call('POST', `/config/versions/${V(2)}/revert`, {});
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ code: 'config_change_too_large' });
    expect(w.fileReads()).toEqual([]);
    expect(w.plans()).toEqual([]);
    expect(w.head()).toBe(V(2));
  });

  test('the head version, which changed 30 files of 1 MiB whose parent sizes differ: 400 config_change_too_large before any file read', async () => {
    const w = await workspace({ [V(1)]: { ...BASE, ...big(30, B_LONGER) }, [V(2)]: { ...BASE, ...big(30, A) } });
    w.mark();
    const r = await w.call('POST', `/config/versions/${V(2)}/revert`, {});
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ code: 'config_change_too_large' });
    expect(w.fileReads()).toEqual([]);
    expect(w.head()).toBe(V(2));
  });

  test(`a version under the head that changed ${FIT + 15} files of 1 MiB at equal sizes: 400 config_change_too_large before any file read, as the parent's bytes to write pass the bound; nothing saved`, async () => {
    const n = FIT + 15;
    const w = await workspace({
      [V(1)]: { ...BASE, ...big(n, B) },
      [V(2)]: { ...BASE, ...big(n, A) },
      [V(3)]: { ...BASE, ...big(n, A), 'docs/other.md': 'Another change.\n' },
    });
    w.mark();
    const r = await w.call('POST', `/config/versions/${V(2)}/revert`, {});
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ code: 'config_change_too_large' });
    expect(w.plans()).toEqual([]);
    expect(w.head()).toBe(V(3));
    // The diff between the version and the head names docs/other.md only: the head still holds what the version wrote.
    expect(w.fileReads()).toEqual([]);
  });

  test('a version within the bounds reverts as before: 200, the head equals the parent for every path it changed', async () => {
    const w = await workspace({ [V(1)]: { ...BASE, ...big(3, B_LONGER), 'docs/a.md': 'A1\n' }, [V(2)]: { ...BASE, ...big(3, A), 'docs/a.md': 'A2\n', 'docs/new.md': 'New.\n' } });
    const r = await w.call('POST', `/config/versions/${V(2)}/revert`, {});
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: 'applied', noop: false, version: { message: `Revert ${V(2)}` } });
    expect(w.fileAtHead('docs/a.md')).toBe('A1\n');
    expect(w.fileAtHead('docs/new.md')).toBeNull();
    expect(w.fileAtHead('big/000.md')).toHaveLength(MiB + 1);
  });
});

describe('revert: a path the head changed since', () => {
  test('a later version wrote it at another size: 409 config_conflict naming it, no file read (the sizes tell); nothing saved, the head unchanged', async () => {
    const w = await workspace({
      [V(1)]: { ...BASE, 'a.md': 'zero\n' },
      [V(2)]: { ...BASE, 'a.md': 'one\n' },
      [V(3)]: { ...BASE, 'a.md': 'a longer text than one\n' },
    });
    w.mark();
    const r = await w.call('POST', `/config/versions/${V(2)}/revert`, {});
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ status: 'refused', http_status: 409, code: 'config_conflict', files: ['a.md'] });
    expect(w.fileReads()).toEqual([]);
    expect(w.plans()).toEqual([]);
    expect(w.head()).toBe(V(3));
    expect(w.fileAtHead('a.md')).toBe('a longer text than one\n');
  });

  test('a later version rewrote it at the same size with other bytes: 409 config_conflict naming it; a path the diff does not name is never read; nothing saved', async () => {
    const w = await workspace({
      [V(1)]: { ...BASE, 'a.md': 'zero\n', 'b.md': 'one\n' },
      [V(2)]: { ...BASE, 'a.md': 'ZERO\n', 'b.md': 'ONE\n' },
      [V(3)]: { ...BASE, 'a.md': 'Zero\n', 'b.md': 'ONE\n' },
    });
    w.mark();
    const r = await w.call('POST', `/config/versions/${V(2)}/revert`, {});
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ status: 'refused', http_status: 409, code: 'config_conflict', files: ['a.md'] });
    // a.md: equal sizes at the version and the head, so both sides are compared. b.md: the head holds what V(2) wrote, by the diff.
    expect(w.fileReads((path) => path === '/a.md').map((read) => read.at).sort()).toEqual([V(2), V(3)]);
    expect(w.fileReads((path) => path === '/b.md')).toEqual([]);
    expect(w.plans()).toEqual([]);
    expect(w.head()).toBe(V(3));
  });
});

describe("Platinum's diff: its page bound, an index being built, a change it cannot read", () => {
  test('changes that fill more than 10 diff pages: a restore answers 400 config_change_too_large after the tenth page, a revert after the one page of the paths the version changed; the detail and the list answer 200 with paths_truncated after one page each; nothing saved', async () => {
    // 21 changed files and 2 a page: the eleventh page is never asked.
    const w = await workspace({ [V(1)]: { ...BASE, ...many('paged', 21, 'A\n') }, [V(2)]: { ...BASE, ...many('paged', 21, 'B\n') } });
    fake.diffPageMax = 2;
    const requests: Array<[string, 'GET' | 'POST', string, unknown]> = [
      ['restore', 'POST', '/config/restore', { version: V(1) }],
      ['revert', 'POST', `/config/versions/${V(2)}/revert`, {}],
      ['detail', 'GET', `/config/versions/${V(2)}`, undefined],
      ['list', 'GET', '/config/versions', undefined],
    ];
    const answers: Array<Record<string, unknown>> = [];
    for (const [name, method, path, body] of requests) {
      // Each request reads the version's changes itself: nothing is kept from the one before.
      resetConfigVersionMemo();
      w.mark();
      const r = await w.call(method, path, body);
      const truncated = r.body?.version?.paths_truncated ?? r.body?.versions?.find((v: { id: string }) => v.id === V(2))?.paths_truncated;
      const paged = w.fileReads((path) => path.startsWith('/paged/')).length;
      const diff = r.body?.diff?.map((d: { path: string; status: string }) => [d.path, d.status]) ?? null;
      answers.push({ name, status: r.status, code: r.body?.code ?? null, truncated: truncated ?? null, diff, diffPages: w.diffCalls().length, paged, plans: w.plans().length });
    }
    const refused = { status: 400, code: 'config_change_too_large', truncated: null, diff: null, paged: 0, plans: 0 };
    const shown = { status: 200, code: null, truncated: true, plans: 0 };
    expect(answers).toEqual([
      { name: 'restore', ...refused, diffPages: 10 },
      { name: 'revert', ...refused, diffPages: 1 },
      // The paths of one page of 2 changes, the sides of one page of 2: the detail hashes the 21 files it lists and diffs those 2, both sides each.
      {
        name: 'detail',
        ...shown,
        diff: [
          ['paged/00000.md', 'changed'],
          ['paged/00001.md', 'changed'],
        ],
        diffPages: 2,
        paged: 25,
      },
      { name: 'list', ...shown, diff: null, diffPages: 1, paged: 0 },
    ]);
    expect(w.head()).toBe(V(2));
  });

  test(`one diff page holds ${DIFF_PAGE_CAP} changes: a restore of 1,500 changed workspace files and one config file asks one page and saves the config file only`, async () => {
    const w = await workspace({ [V(1)]: { ...BASE, 'docs/a.md': 'A1\n' }, [V(2)]: { ...BASE, 'docs/a.md': 'A2, longer\n', ...many('memory', 1_500, 'A note.\n') } });
    w.mark();
    const r = await w.call('POST', '/config/restore', { version: V(1) });
    expect(r.status).toBe(200);
    expect(w.diffCalls()).toHaveLength(1);
    expect(w.plans().map((p) => [p.files, p.removes])).toEqual([[['docs/a.md'], []]]);
    expect(w.fileAtHead('docs/a.md')).toBe('A1\n');
  });

  test('a diff page Platinum answers 409 index_pending is asked again after a wait: the restore saves', async () => {
    const w = await workspace({ [V(1)]: { ...BASE, 'docs/a.md': 'A1\n' }, [V(2)]: { ...BASE, 'docs/a.md': 'A2, longer\n' } });
    const waits: number[] = [];
    const sleep = spyOn(Bun, 'sleep').mockImplementation(async (ms: number | Date) => {
      waits.push(Number(ms));
    });
    fake.inject(/^diff /, 409, 'index_pending', 1, { volume: w.volumeId });
    try {
      w.mark();
      const r = await w.call('POST', '/config/restore', { version: V(1) });
      expect(r.status).toBe(200);
      expect({ waits, diffPages: w.diffCalls().length, plans: w.plans().length }).toEqual({ waits: [250], diffPages: 2, plans: 1 });
      expect(w.fileAtHead('docs/a.md')).toBe('A1\n');
    } finally {
      sleep.mockRestore();
    }
  });

  test('a change Platinum names that cannot be read, a rename with no old path or a file with no size: 503 config_volume_unavailable, no file read, nothing saved', async () => {
    const w = await workspace({ [V(1)]: { ...BASE, 'docs/a.md': 'A1\n' }, [V(2)]: { ...BASE, 'docs/a.md': 'A2, longer\n' } });
    const side = { type: 'file', size: 3, mode: 0o644, mtime: LISTED_MTIME };
    const unreadable: Array<[string, DiffChange]> = [
      ['a rename with no old path', { status: 'renamed', path: '/docs/moved.md', old_path: null, type: 'file', before: side, after: side }],
      ['a file with no size', { status: 'added', path: '/docs/sizeless.md', old_path: null, type: 'file', before: null, after: { ...side, size: null as unknown as number } }],
    ];
    for (const [name, change] of unreadable) {
      fake.diffAlso.length = 0;
      fake.diffAlso.push(change);
      w.mark();
      const r = await w.call('POST', '/config/restore', { version: V(1) });
      expect({ name, status: r.status, code: r.body?.code, reads: w.fileReads().length, plans: w.plans().length }).toEqual({
        name,
        status: 503,
        code: 'config_volume_unavailable',
        reads: 0,
        plans: 0,
      });
    }
    expect(w.head()).toBe(V(2));
  });
});

describe('cold listing measurement (synthetic storage, not production index latency)', () => {
  test('first and repeat HTTP pages preserve 600 files across 30 folders and report listing separately from hashing', async () => {
    const files = Object.fromEntries(Array.from({ length: 30 }, (_, folder) => Object.entries(many(`skills/group-${String(folder).padStart(2, '0')}`, 20, 'synthetic config\n'))).flat());
    const w = await workspace({ [V(1)]: { ...BASE, ...files }, [V(2)]: { ...BASE, ...files } });
    fake.pagesListings = true;
    fake.listPageMax = 250;
    // Pass-through instrumentation of the real stages, not replacements.
    // eslint-disable-next-line kortix-api/projects-surface
    const volume = await import('../projects/config-volume');
    // eslint-disable-next-line kortix-api/projects-surface
    const hashes = await import('../projects/config-versions/file-hashes');
    const measurements: Array<{ endpoint: string; read: string; totalMs: number; listingMs: number; hashingMs: number; listingPages: number; contentReads: number }> = [];
    let listingMs = 0;
    let hashingMs = 0;
    const listAfter = volume.configFilesAfter;
    const listFirst = volume.firstConfigFiles;
    const hash = hashes.hashVersionFiles;
    const afterSpy = spyOn(volume, 'configFilesAfter').mockImplementation(async (...args) => {
      const start = performance.now();
      try { return await listAfter(...args); } finally { listingMs += performance.now() - start; }
    });
    const firstSpy = spyOn(volume, 'firstConfigFiles').mockImplementation(async (...args) => {
      const start = performance.now();
      try { return await listFirst(...args); } finally { listingMs += performance.now() - start; }
    });
    const hashSpy = spyOn(hashes, 'hashVersionFiles').mockImplementation(async (...args) => {
      const start = performance.now();
      try { return await hash(...args); } finally { hashingMs += performance.now() - start; }
    });
    try {
      for (const endpoint of ['files?limit=1000', '']) {
        resetConfigVersionMemo();
        for (const read of ['first', 'repeat']) {
          w.mark();
          listingMs = hashingMs = 0;
          afterSpy.mockClear();
          firstSpy.mockClear();
          hashSpy.mockClear();
          const start = performance.now();
          const answer = await w.call('GET', `/config/versions/${V(2)}${endpoint ? `/${endpoint}` : ''}`);
          const totalMs = performance.now() - start;
          expect(answer.status).toBe(200);
          expect(answer.body.files.map((file: { path: string }) => file.path)).toEqual(Object.keys({ ...BASE, ...files }).sort());
          if (endpoint) expect(answer.body.next_cursor).toBeNull();
          else expect(answer.body.files_truncated).toBe(false);
          const memoized = !endpoint && read === 'repeat';
          expect(afterSpy).toHaveBeenCalledTimes(endpoint ? 1 : 0);
          expect(firstSpy).toHaveBeenCalledTimes(!endpoint && !memoized ? 1 : 0);
          expect(hashSpy).toHaveBeenCalledTimes(memoized ? 0 : 1);
          measurements.push({ endpoint: endpoint ? 'paginated' : 'legacy detail', read, totalMs, listingMs, hashingMs, listingPages: w.listings().length, contentReads: w.fileReads().length });
        }
      }
      expect(measurements.map(({ listingPages, contentReads }) => ({ listingPages, contentReads }))).toEqual([
        { listingPages: 3, contentReads: 602 }, { listingPages: 3, contentReads: 602 },
        { listingPages: 3, contentReads: 602 }, { listingPages: 0, contentReads: 0 },
      ]);
      // eslint-disable-next-line no-console -- benchmark output is the purpose of this test
      console.info('KRTX-6161 synthetic first/repeat measurements', JSON.stringify(measurements));
    } finally {
      afterSpy.mockRestore();
      firstSpy.mockRestore();
      hashSpy.mockRestore();
      fake.listPageMax = 10_000;
    }
  });
});

describe('the request deadline (a fake clock)', () => {
  test('a files page cancels slow optional hashes and answers 200 with every path before the server deadline', async () => {
    const w = await workspace({ [V(1)]: { ...BASE, ...many('held', 20, 'slow content') } });
    const gate = fake.gate(/^content \/held\//, { volume: w.volumeId });
    jest.useFakeTimers();
    try {
      const request = w.call('GET', `/config/versions/${V(1)}/files?limit=100`);
      await untilHeld(gate, 8, [request]);
      jest.advanceTimersByTime(5_000);
      const answer = await settledOnFakeClock(request);
      expect(answer.status).toBe(200);
      expect(answer.body.files.filter((file: { path: string }) => file.path.startsWith('held/'))).toEqual(
        Object.keys(many('held', 20, 'slow content')).map((path) => ({ path, sha256: null, size: 12, mode: null })),
      );
      expect(answer.body.next_cursor).toBeNull();
      expect(gate.pending()).toBe(0);
    } finally {
      gate.release();
      jest.useRealTimers();
    }
  });

  test('a detail: at the 503 its diff of the changed paths, its listing, its diff of the sides or its file reads in flight stop, and the next detail reads the version again', async () => {
    const w = await workspace({ [V(1)]: { ...BASE, 'held/a.md': 'A1\n' }, [V(2)]: { ...BASE, 'held/a.md': 'A2\n', 'held/b.md': 'B2\n' } });
    const atDeadline: Array<Record<string, unknown>> = [];
    /** One detail request while the gate holds the calls `match` names (every other call answers), stopped by its deadline. */
    const stopAt = async (phase: string, match: RegExp, held: number) => {
      const gate = fake.gate(match, { volume: w.volumeId });
      try {
        const first = w.call('GET', `/config/versions/${V(2)}`);
        await untilHeld(gate, held, [first]);
        jest.advanceTimersByTime(REQUEST_DEADLINE_MS);
        const answered = await settledOnFakeClock(first);
        // Read before the gate opens: a held call that did not stop is still held.
        atDeadline.push({ phase, status: answered.status, code: answered.body.code, stillHeld: gate.pending() });
      } finally {
        gate.release();
      }
    };
    jest.useFakeTimers();
    try {
      // Nothing is kept yet: the detail's first diff call asks the paths the version changed.
      await stopAt('changed paths', /^diff /, 1);
      // The detail stopped at its listing keeps those paths: the next detail's one diff call is the one of the two sides.
      await stopAt('listing', /^list \/$/, 1);
      await stopAt('sides', /^diff /, 1);
      // The hashes of the two files under held/.
      await stopAt('file reads', /^content \/held\//, 2);
      expect(atDeadline).toEqual(['changed paths', 'listing', 'sides', 'file reads'].map((phase) => ({ phase, status: 503, code: 'request_deadline', stillHeld: 0 })));
      w.mark();
      const next = await settledOnFakeClock(w.call('GET', `/config/versions/${V(2)}`));
      expect(next.status).toBe(200);
      expect(next.body.diff.map((d: { path: string; patch: string | null }) => [d.path, d.patch !== null])).toEqual([
        ['held/a.md', true],
        ['held/b.md', true],
      ]);
      // The stopped reads left the memo: the next detail read the files again.
      expect(w.fileReads((path) => path.startsWith('/held/')).length).toBeGreaterThan(0);
    } finally {
      jest.useRealTimers();
    }
  });

  test('a restore: at the 503 its compare reads in flight stop, and nothing is saved', async () => {
    // Three files of one size with other bytes: the restore reads both sides of each to compare them.
    const held = (n: string): Files => ({ 'held/a.md': `A${n}\n`, 'held/b.md': `B${n}\n`, 'held/c.md': `C${n}\n` });
    const w = await workspace({ [V(1)]: { ...BASE, ...held('1') }, [V(2)]: { ...BASE, ...held('2') } });
    const restore = spyOn(service, 'restoreConfig');
    jest.useFakeTimers();
    const gate = fake.gate(/^content \/held\//, { volume: w.volumeId });
    try {
      w.mark();
      const first = w.call('POST', '/config/restore', { version: V(1) });
      await untilHeld(gate, 6, [first]);
      jest.advanceTimersByTime(REQUEST_DEADLINE_MS);
      const answered = await settledOnFakeClock(first);
      expect({ status: answered.status, code: answered.body.code }).toEqual({ status: 503, code: 'request_deadline' });
      const heldAfterDeadline = gate.pending();
      gate.release();
      // The restore the deadline left running ends with the error of its stopped reads, before any save.
      await expect(firstCall(restore)).rejects.toThrow();
      expect({ heldAfterDeadline, plans: w.plans().length, head: w.head() }).toEqual({ heldAfterDeadline: 0, plans: 0, head: V(2) });
    } finally {
      gate.release();
      jest.useRealTimers();
      restore.mockRestore();
    }
  });

  test('a revert: at the 503 its reads of the parent in flight stop, and nothing is saved', async () => {
    const held = (n: string): Files => ({ 'held/a.md': `A${n}\n`, 'held/b.md': `B${n}\n` });
    const w = await workspace({ [V(1)]: { ...BASE, ...held('1') }, [V(2)]: { ...BASE, ...held('2') } });
    const revert = spyOn(service, 'revertConfigVersion');
    jest.useFakeTimers();
    const gate = fake.gate(/^content \/held\//, { volume: w.volumeId });
    try {
      w.mark();
      const first = w.call('POST', `/config/versions/${V(2)}/revert`, {});
      // V(2) is the head: the revert compares nothing and reads the parent's side of each file it writes back.
      await untilHeld(gate, 2, [first]);
      expect(w.fileReads().map((read) => read.at)).toEqual([V(1), V(1)]);
      jest.advanceTimersByTime(REQUEST_DEADLINE_MS);
      const answered = await settledOnFakeClock(first);
      expect({ status: answered.status, code: answered.body.code }).toEqual({ status: 503, code: 'request_deadline' });
      const heldAfterDeadline = gate.pending();
      gate.release();
      await expect(firstCall(revert)).rejects.toThrow();
      expect({ heldAfterDeadline, plans: w.plans().length, head: w.head() }).toEqual({ heldAfterDeadline: 0, plans: 0, head: V(2) });
    } finally {
      gate.release();
      jest.useRealTimers();
      revert.mockRestore();
    }
  });

  test("a restore's guard: after head_moved, at the 503 its diff stops, and no second save is sent", async () => {
    const w = await workspace({ [V(1)]: { ...BASE, 'docs/a.md': 'A1\n' }, [V(2)]: { ...BASE, 'docs/a.md': 'A2\n' } });
    const restore = spyOn(service, 'restoreConfig');
    const hold: { gate: ReturnType<typeof fake.gate> | null } = { gate: null };
    // Another write lands between the plan and the commit; the gate then holds the guard's diff between the base and the new head.
    fake.beforeCommit = (volumeId) => {
      if (hold.gate || volumeId !== w.volumeId) return;
      fake.land(volumeId, { 'prompts/other.md': 'Another write.\n' });
      hold.gate = fake.gate(/^diff /, { volume: w.volumeId });
    };
    const guardDiff = { pending: () => hold.gate?.pending() ?? 0 };
    jest.useFakeTimers();
    try {
      w.mark();
      const first = w.call('POST', '/config/restore', { version: V(1), paths: ['docs/a.md'] });
      await untilHeld(guardDiff, 1, [first]);
      jest.advanceTimersByTime(REQUEST_DEADLINE_MS);
      const answered = await settledOnFakeClock(first);
      expect({ status: answered.status, code: answered.body.code }).toEqual({ status: 503, code: 'request_deadline' });
      const heldAfterDeadline = guardDiff.pending();
      hold.gate!.release();
      await expect(firstCall(restore)).rejects.toThrow();
      expect({ heldAfterDeadline, plans: w.plans().length }).toEqual({ heldAfterDeadline: 0, plans: 1 });
      expect(w.fileAtHead('docs/a.md')).toBe('A2\n');
    } finally {
      hold.gate?.release();
      jest.useRealTimers();
      restore.mockRestore();
    }
  });

  test("a change: at the 503 the write path's reads before its save stop (the stat at the base, the compile's listing), and nothing is saved", async () => {
    const w = await workspace({ [V(1)]: { ...BASE }, [V(2)]: { ...BASE, 'docs/a.md': 'A2\n' } });
    const submit = spyOn(service, 'submitConfigChange');
    const change = { files: [{ path: 'docs/a.md', content: 'A3\n' }], removes: [], base: V(2), message: 'An edit.' };
    jest.useFakeTimers();
    try {
      const atDeadline: Array<Record<string, unknown>> = [];
      for (const [phase, match] of [['stat', /^stat /], ['listing', /^list /]] as const) {
        submit.mockClear();
        const gate = fake.gate(match, { volume: w.volumeId });
        try {
          w.mark();
          const first = w.call('POST', '/config/changes', change);
          await untilHeld(gate, 1, [first]);
          jest.advanceTimersByTime(REQUEST_DEADLINE_MS);
          const answered = await settledOnFakeClock(first);
          // Read before the gate opens: a held call that did not stop is still held.
          atDeadline.push({ phase, status: answered.status, code: answered.body.code, stillHeld: gate.pending() });
          gate.release();
          await expect(firstCall(submit)).rejects.toThrow();
        } finally {
          gate.release();
        }
      }
      expect(atDeadline).toEqual(['stat', 'listing'].map((phase) => ({ phase, status: 503, code: 'request_deadline', stillHeld: 0 })));
      expect({ plans: w.plans().length, head: w.head() }).toEqual({ plans: 0, head: V(2) });
    } finally {
      jest.useRealTimers();
      submit.mockRestore();
    }
  });

  test('a change: the write path checks the deadline before its save; a save it reaches after the 503 is never sent', async () => {
    const w = await workspace({ [V(1)]: { ...BASE }, [V(2)]: { ...BASE, 'docs/a.md': 'A2\n' } });
    const submit = spyOn(service, 'submitConfigChange');
    jest.useFakeTimers();
    // The last read before the save, held past the deadline as a read that ignores its signal: the checks go on once it opens.
    const gate = fake.gate(/^content \/kortix\.yaml$/, { volume: w.volumeId, ignoreAbort: true });
    try {
      w.mark();
      const first = w.call('POST', '/config/changes', { files: [{ path: 'docs/a.md', content: 'A3\n' }], removes: [], base: V(2), message: 'An edit.' });
      await untilHeld(gate, 1, [first]);
      jest.advanceTimersByTime(REQUEST_DEADLINE_MS);
      const answered = await settledOnFakeClock(first);
      expect({ status: answered.status, code: answered.body.code }).toEqual({ status: 503, code: 'request_deadline' });
      gate.release();
      await expect(firstCall(submit)).rejects.toBeInstanceOf(RequestDeadlineHTTPException);
      expect({ plans: w.plans().length, head: w.head() }).toEqual({ plans: 0, head: V(2) });
    } finally {
      gate.release();
      jest.useRealTimers();
      submit.mockRestore();
    }
  });
});

describe('detail: what it keeps', () => {
  test(`a version of ${CONFIG_VERSION_FILES_MAX + 3} files lists the first ${CONFIG_VERSION_FILES_MAX} in byte order, with files_truncated; the listing stops one file past them`, async () => {
    const files = Object.fromEntries(Array.from({ length: CONFIG_VERSION_FILES_MAX }, (_, i) => [`many/${String(i).padStart(4, '0')}.md`, `File ${i}.\n`]));
    const w = await workspace({ [V(1)]: { ...BASE, ...files }, [V(2)]: { ...BASE, ...files, 'zz/last.md': 'Last.\n' } });
    fake.pagesListings = true;
    w.mark();
    const r = await w.call('GET', `/config/versions/${V(2)}`);
    expect(r.status).toBe(200);
    expect(r.body.files).toHaveLength(CONFIG_VERSION_FILES_MAX);
    expect(r.body.files_truncated).toBe(true);
    expect(r.body.files[0].path).toBe('agents/editor.md');
    expect(r.body.files.at(-1).path).toBe(`many/${String(CONFIG_VERSION_FILES_MAX - 3).padStart(4, '0')}.md`);
    expect(r.body.diff.map((d: { path: string }) => d.path)).toEqual(['zz/last.md']);
    // Page 1: the folders agents/ and many/, and 999 files. Page 2 holds the 1,000th and the 1,001st file: the listing stops there. The parent is never listed.
    const page = CONFIG_VERSION_FILES_MAX + 1;
    expect(w.listings()).toEqual([
      { path: '/', at: V(2), recursive: true, limit: page, entries: page },
      { path: '/', at: V(2), recursive: true, limit: page, entries: 5 },
    ]);
  });

  test(`a version of more than ${DIFF_PAGE_CAP} files: the detail asks one listing page of ${CONFIG_VERSION_FILES_MAX + 1} entries and no other, reads ${CONFIG_VERSION_FILES_MAX} files to hash and the one file its diff names, and answers files_truncated`, async () => {
    // 10,050 small files at the root whose names sort before every other path: the first page holds files only.
    const tiny: Files = Object.fromEntries(Array.from({ length: 10_050 }, (_, i) => [`${String(i).padStart(5, '0')}.md`, 'small\n']));
    const w = await workspace({ [V(1)]: { ...BASE, ...tiny }, [V(2)]: { ...BASE, ...tiny, 'zz/changed.md': 'Changed.\n' } });
    fake.pagesListings = true;
    w.mark();
    const r = await w.call('GET', `/config/versions/${V(2)}`);
    expect(r.status).toBe(200);
    expect(r.body.files_truncated).toBe(true);
    expect(r.body.files.map((f: { path: string }) => f.path)).toEqual(Object.keys(tiny).slice(0, CONFIG_VERSION_FILES_MAX));
    expect(r.body.diff).toEqual([{ path: 'zz/changed.md', status: 'added', patch: expect.stringContaining('+Changed.'), patch_omitted: null }]);
    expect(w.listings()).toEqual([{ path: '/', at: V(2), recursive: true, limit: CONFIG_VERSION_FILES_MAX + 1, entries: CONFIG_VERSION_FILES_MAX + 1 }]);
    // One read per file it shows (its hash), one for the diff: at the version, and no file past the first page.
    const reads = w.fileReads();
    expect(reads).toHaveLength(CONFIG_VERSION_FILES_MAX + 1);
    expect(new Set(reads.map((read) => read.at))).toEqual(new Set([V(2)]));
    expect(reads.filter((read) => read.path === '/zz/changed.md')).toHaveLength(1);
  });

  test(`one detail hashes at most ${CONFIG_VERSION_HASH_MAX_BYTES} bytes of files, in byte order: a file past what is left, or with no listed size, has sha256 null and is never read; a later file that fits is hashed`, async () => {
    const note = 'A note.\n';
    // In byte order: agents/editor.md, docs/note.md, docs/unsized.md, then 1 MiB files under hash/ until one does not fit, 7 more past it, then kortix.yaml.
    const fit = Math.floor((CONFIG_VERSION_HASH_MAX_BYTES - Buffer.byteLength(BASE['agents/editor.md']) - Buffer.byteLength(note)) / MiB);
    const names = Array.from({ length: fit + 7 }, (_, i) => `hash/${String(i).padStart(3, '0')}.md`);
    const tree: Files = { ...BASE, ...Object.fromEntries(names.map((path) => [path, A])), 'docs/unsized.md': 'No listed size.\n' };
    // Only docs/note.md changes: the diff reads no other file.
    const w = await workspace({ [V(1)]: tree, [V(2)]: { ...tree, 'docs/note.md': note } });
    const past = names.slice(fit);
    fake.unsized.add('docs/unsized.md');
    fake.modes.set(past[1]!, 0o755);
    try {
      w.mark();
      const r = await w.call('GET', `/config/versions/${V(2)}`);
      expect(r.status).toBe(200);
      const files = r.body.files as Array<{ path: string; sha256: string | null; size: number | null; mode: number | null }>;
      const byPath = new Map(files.map((f) => [f.path, f]));
      expect(files.filter((f) => f.sha256 === null).map((f) => f.path)).toEqual(['docs/unsized.md', ...past]);
      expect(byPath.get('docs/unsized.md')).toEqual({ path: 'docs/unsized.md', sha256: null, size: null, mode: null });
      // A file past the budget keeps its listed size and mode.
      expect(byPath.get(past[0]!)).toEqual({ path: past[0], sha256: null, size: MiB, mode: null });
      expect(byPath.get(past[1]!)).toEqual({ path: past[1], sha256: null, size: MiB, mode: 0o755 });
      const hex = (text: string) => new Bun.CryptoHasher('sha256').update(text).digest('hex');
      expect(byPath.get('kortix.yaml')!.sha256).toBe(hex(BASE['kortix.yaml']));
      expect(byPath.get('docs/note.md')!.sha256).toBe(hex(note));
      expect(byPath.get(names[fit - 1]!)!.sha256).toMatch(/^[0-9a-f]{64}$/);
      const hashed = files.filter((f) => f.sha256 !== null);
      expect(hashed.reduce((n, f) => n + f.size!, 0)).toBeLessThanOrEqual(CONFIG_VERSION_HASH_MAX_BYTES);
      const unread = new Set(['/docs/unsized.md', ...past.map((path) => `/${path}`)]);
      expect(w.fileReads((path) => unread.has(path))).toEqual([]);
      expect(w.fileReads((path) => path.startsWith('/hash/'))).toHaveLength(fit);
    } finally {
      fake.unsized.delete('docs/unsized.md');
      fake.modes.delete(past[1]!);
    }
  });

  test('a detail in which a file hit the time budget of its diff is read again next time; one that did not is kept', async () => {
    const w = await workspace({ [V(1)]: { ...BASE, 'docs/a.md': 'A1\n', 'docs/b.md': 'B1\n' }, [V(2)]: { ...BASE, 'docs/a.md': 'A2\n', 'docs/b.md': 'B2\n' } });
    // Every diff of a file takes 1 s by this clock: the first file spends the budget, the second finds none left.
    let t = 0;
    __setDetailDiffClockForTests(() => (t += 1_000));
    w.mark();
    const first = await w.call('GET', `/config/versions/${V(2)}`);
    expect(first.status).toBe(200);
    expect(first.body.diff.map((d: { path: string; patch_omitted: string | null }) => [d.path, d.patch_omitted])).toEqual([
      ['docs/a.md', null],
      ['docs/b.md', 'too_large'],
    ]);
    const perDetail = w.fileReads().length;
    expect(perDetail).toBeGreaterThan(0);
    w.mark();
    await w.call('GET', `/config/versions/${V(2)}`);
    expect(w.fileReads()).toHaveLength(perDetail);
    __setDetailDiffClockForTests();
    w.mark();
    const whole = await w.call('GET', `/config/versions/${V(2)}`);
    expect(whole.body.diff.map((d: { patch_omitted: string | null }) => d.patch_omitted)).toEqual([null, null]);
    expect(w.fileReads()).toHaveLength(perDetail);
    w.mark();
    expect((await w.call('GET', `/config/versions/${V(2)}`)).body).toEqual(whole.body);
    expect(w.fileReads()).toEqual([]);
  });
});

describe('detail: what its diff reads', () => {
  test(`the diff reads at most ${CONFIG_VERSION_DIFF_READ_MAX_BYTES} bytes by listed sizes, in byte order: a path past what is left is too_large and never read; a later path that fits is read and has its patch`, async () => {
    // Zero bytes: under the bound of one path, and binary, so a file the diff reads spends no patch or time budget.
    const zeros = new Uint8Array(1_000_000);
    const fit = Math.floor(CONFIG_VERSION_DIFF_READ_MAX_BYTES / zeros.byteLength);
    const added = Array.from({ length: fit + 3 }, (_, i) => `add/${String(i).padStart(3, '0')}.md`);
    // In byte order the diff meets every add/ file, then zz/small.md.
    const w = await workspace({ [V(1)]: BASE, [V(2)]: { ...BASE, ...Object.fromEntries(added.map((path) => [path, zeros])), 'zz/small.md': 'Small.\n' } });
    w.mark();
    const r = await w.call('GET', `/config/versions/${V(2)}`);
    expect(r.status).toBe(200);
    // The hash reads each file it hashes once (its sha256 is set); every other read of a path is the diff's.
    const hashed = new Set((r.body.files as Array<{ path: string; sha256: string | null }>).filter((f) => f.sha256 !== null).map((f) => f.path));
    const diffReads = (path: string) => w.fileReads((p) => p === `/${path}`).length - (hashed.has(path) ? 1 : 0);
    expect(added.map(diffReads)).toEqual(added.map((_, i) => (i < fit ? 1 : 0)));
    expect(diffReads('zz/small.md')).toBe(1);
    expect(r.body.diff).toEqual([
      ...added.map((path, i) => ({ path, status: 'added', patch: null, patch_omitted: i < fit ? 'binary' : 'too_large' })),
      { path: 'zz/small.md', status: 'added', patch: expect.stringContaining('+Small.'), patch_omitted: null },
    ]);
  });

  test(`a path whose two sizes in Platinum's diff pass ${CONFIG_VERSION_DIFF_TEXT_MAX_BYTES} bytes together, or one side alone, is too_large with its status from the diff, and never read; a file a listing names no size for is read by the diff's size`, async () => {
    // 600,000 bytes on each side: each side under the bound, both together over it.
    const w = await workspace({
      [V(1)]: { ...BASE, 'docs/big.md': new Uint8Array(600_000).fill(0x78), 'docs/gone.md': B_LONGER },
      [V(2)]: { ...BASE, 'docs/big.md': new Uint8Array(600_000).fill(0x79), 'docs/unsized.md': 'No listed size.\n' },
    });
    fake.unsized.add('docs/unsized.md');
    try {
      w.mark();
      const r = await w.call('GET', `/config/versions/${V(2)}`);
      expect(r.status).toBe(200);
      // Two reads under docs/: the hash of docs/big.md at the version (its sha256 is set), and the diff's of docs/unsized.md (the listing names no size, so it is not hashed).
      expect(w.fileReads((path) => path.startsWith('/docs/')).sort((a, b) => a.path.localeCompare(b.path))).toEqual([
        { route: 'content', path: '/docs/big.md', at: V(2) },
        { route: 'content', path: '/docs/unsized.md', at: V(2) },
      ]);
      const byPath = new Map((r.body.files as Array<{ path: string; sha256: string | null; size: number | null; mode: number | null }>).map((f) => [f.path, f]));
      expect(byPath.get('docs/big.md')!.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(byPath.get('docs/unsized.md')).toEqual({ path: 'docs/unsized.md', sha256: null, size: null, mode: null });
      expect(r.body.diff).toEqual([
        { path: 'docs/big.md', status: 'changed', patch: null, patch_omitted: 'too_large' },
        { path: 'docs/gone.md', status: 'removed', patch: null, patch_omitted: 'too_large' },
        { path: 'docs/unsized.md', status: 'added', patch: expect.stringContaining('+No listed size.'), patch_omitted: null },
      ]);
    } finally {
      fake.unsized.delete('docs/unsized.md');
    }
  });
});
