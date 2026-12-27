/**
 * Integration test (the app over HTTP, real Postgres, Platinum faked at
 * `fetch`): every Platinum read of the config version routes (Config Volume
 * Plan P4.3) is bounded by the request, never by the size of the config,
 * counted by the fake's calls.
 *
 * - Restore: a given path Platinum's diff does not name is checked by one
 *   stat at the head, never a listing: a file there is equal (`noop`); no
 *   entry, or a folder, is 400 `config_path_not_found`.
 * - The write path: one stat per changed path at the base, never a listing of
 *   its folder; a file over `CONFIG_FILE_MAX_BYTES` at the base is never
 *   read, and the files read at the base hold at most
 *   `CONFIG_CHANGE_MAX_BYTES` together; a listing of the checks' compile
 *   stops after `CONFIG_LIST_MAX_PAGES` pages, all its listings after
 *   `CONFIG_COMPILE_MAX_LIST_PAGES`, and each compile (of the base, and of
 *   the change over it) reads at most `CONFIG_COMPILE_MAX_READ_BYTES` of
 *   files: 400 `config_change_too_large`, nothing saved.
 * - The request deadline (a fake clock): a version list call or a version
 *   read held from 10 s into the request (each call's own timeout is 20 s)
 *   stops at the 503 `request_deadline`: the list's version list, the
 *   detail's and a revert's read of the parent, a restore's read of the head;
 *   so does a held stat of the write path (its own timeout is 30 s).
 * - A 400 for more changes than one request reads says the changes on the
 *   head decide it (a restore, a revert, a restore's guard). The paths a
 *   version names in the list and the detail, and their ceilings:
 *   `integration-config-versions-ceilings.test.ts`.
 * - The detail's listing: pages of folders only stop after
 *   `FIRST_FILES_MAX_PAGES` pages, with `files_truncated`; a listing that
 *   stopped there holding few files says `files_truncated` too; a changed path
 *   of a first version that such a listing does not name is `too_large` and
 *   never read. The detail of a version that changed more than
 *   `CONFIG_VERSION_FILES_MAX` paths diffs the first that many, each read,
 *   and never reads a path after them.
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
const { settledOnFakeClock, untilOnFakeClock } = await import('./helpers/fake-clock');
const { resetConfigVersionMemo } = await import('../projects/config-versions/service');
const { __setDetailDiffClockForTests } = await import('../projects/config-versions/detail-diff');
const { recordVersionPaths } = await import('../projects/config-volume/paths');
const { CONFIG_COMPILE_MAX_LIST_PAGES, CONFIG_COMPILE_MAX_READ_BYTES, CONFIG_FILE_MAX_BYTES, CONFIG_LIST_MAX_PAGES, CONFIG_LIST_PAGE_ENTRIES, FIRST_FILES_MAX_PAGES } = await import(
  '../projects/config-volume'
);
const { VOLUME_DIFF_MAX_PAGES, VOLUME_DIFF_PAGE_LIMIT } = await import('../drives/volumes');
const { CONFIG_CHANGE_MAX_BYTES, CONFIG_VERSION_FILES_MAX } = await import('@kortix/api-contract');

const V = (n: number) => `vc_${String(n).padStart(26, '0')}`;
const BASE = { 'kortix.yaml': 'agents:\n  editor:\n    prompt_file: agents/editor.md\n', 'agents/editor.md': 'You edit.\n' };
type Files = Record<string, string | Uint8Array>;
/** `n` files under `folder/`, each holding `text`. */
const many = (folder: string, n: number, text: string): Files => Object.fromEntries(Array.from({ length: n }, (_, i) => [`${folder}/${String(i).padStart(5, '0')}.md`, text]));
/** The request deadline with `REQUEST_DEADLINE_MS` unset (`middleware/request-deadline.ts`). */
const REQUEST_DEADLINE_MS = 25_000;
const DIFF_PAGE_CAP = 10_000;
const LIST_PAGE_CAP = 10_000;
const SYSTEM = { kind: 'system' as const, id: null, label: 'Kortix' };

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

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-versions-bounds');
  fake.install();
});

afterEach(() => {
  __setDetailDiffClockForTests();
  fake.beforeCommit = null;
  fake.pagesListings = false;
  fake.diffPageMax = DIFF_PAGE_CAP;
  fake.listPageMax = LIST_PAGE_CAP;
  fake.dropParentIds = false;
  fake.emptyFolders.length = 0;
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
  const label = `cfgv-bounds-${++labels}-${crypto.randomUUID().slice(0, 6)}`;
  const { projectId, cv } = await workspaceWithVolume(fake, label, versions);
  created.push(projectId);
  await db.update(projects).set({ manifestPath: 'kortix.yaml', metadata: { experimental: { config_volume: true } } }).where(eq(projects.projectId, projectId));
  const [row] = await db.select().from(projects).where(eq(projects.projectId, projectId));
  const accountId = row!.accountId;
  const owner = crypto.randomUUID();
  await insertIntoView(db, accountMembers, [{ userId: owner, accountId, accountRole: 'owner', isSuperAdmin: false }]);
  await insertIntoView(db, projectMembers, [{ accountId, projectId, userId: owner, projectRole: 'manager' }]);
  const secret = (await createAccountToken({ accountId, userId: owner, projectId, name: 'cfgv-bounds', agentGrant: null as any })).secretKey;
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
  /** Calls of `route` since `mark()` at a version of this workspace (a save's background publish reads its new version only). */
  const routeCalls = (route: string) => {
    const versions = ours();
    return fake.reads.slice(reads).filter((r) => r.route === route && r.at !== null && versions.has(r.at));
  };
  const fileReads = (match: (path: string) => boolean = () => true) => routeCalls('content').filter((r) => match(r.path));
  /** Stats since `mark()`, as [path, version]. */
  const stats = () => routeCalls('stat').map((r) => [r.path, r.at]);
  const diffCalls = () => routeCalls('diff');
  const listings = () => {
    const versions = ours();
    return fake.listings.slice(listed).filter((l) => l.at !== null && versions.has(l.at));
  };
  const plans = () => fake.writes.slice(writes).filter((w) => w.op === 'plan');
  /** Index `paths` as the ones `version` changed (the path index the write path fills). */
  const indexPaths = (version: string, paths: string[]) => recordVersionPaths(projectId, version, paths, SYSTEM, 'Indexed.', new Date(Date.UTC(2026, 0, 1)));
  return { projectId, volumeId, call, head, fileAtHead, mark, fileReads, stats, diffCalls, listings, plans, indexPaths };
}

describe('restore: a given path its diff does not name', () => {
  test('one stat at the head per such path, never a listing: a file there is equal (200 noop); no entry and a folder answer 400 config_path_not_found naming each', async () => {
    const w = await workspace({ [V(1)]: { ...BASE, ...many('big', 3, 'Same.\n') }, [V(2)]: { ...BASE, ...many('big', 3, 'Same.\n'), 'docs/b.md': 'B\n' } });
    w.mark();
    const same = await w.call('POST', '/config/restore', { version: V(1), paths: ['big/00000.md'] });
    expect(same.status).toBe(200);
    expect(same.body).toMatchObject({ status: 'applied', noop: true, version: { id: V(2) } });
    expect({ listings: w.listings(), stats: w.stats(), reads: w.fileReads() }).toEqual({ listings: [], stats: [['/big/00000.md', V(2)]], reads: [] });
    w.mark();
    const missing = await w.call('POST', '/config/restore', { version: V(1), paths: ['big/00000.md', 'docs/none.md', 'big'] });
    expect(missing.status).toBe(400);
    expect(missing.body).toMatchObject({ status: 'refused', http_status: 400, code: 'config_path_not_found', paths: ['docs/none.md', 'big'] });
    expect({ listings: w.listings(), stats: w.stats().sort(), plans: w.plans() }).toEqual({
      listings: [],
      stats: [
        ['/big', V(2)],
        ['/big/00000.md', V(2)],
        ['/docs/none.md', V(2)],
      ],
      plans: [],
    });
  });
});

describe('the write path: what its checks read', () => {
  test('one stat per changed path at the base, never a listing of its folder: a change that rewrites one agent file of 50 and adds another saves', async () => {
    const w = await workspace({ [V(1)]: { ...BASE }, [V(2)]: { ...BASE, ...many('agents', 50, 'An agent.\n') } });
    w.mark();
    const files = [
      { path: 'agents/editor.md', content: 'You edit more.\n' },
      { path: 'agents/new.md', content: 'A new prompt.\n' },
    ];
    const r = await w.call('POST', '/config/changes', { files, removes: [], base: V(2), message: 'Two agent files.' });
    expect(r.status).toBe(200);
    expect(w.stats().filter(([, at]) => at === V(2)).sort()).toEqual([
      ['/agents/editor.md', V(2)],
      ['/agents/new.md', V(2)],
    ]);
    // The compile of the base lists its manifest's folder, one level: no listing of agents/.
    expect(w.listings().filter((l) => l.at === V(2)).map((l) => [l.path, l.recursive])).toEqual([['/', false]]);
    expect(w.fileAtHead('agents/new.md')).toBe('A new prompt.\n');
  });

  test(`a file of ${CONFIG_FILE_MAX_BYTES + 1} bytes at the base is never read: a change that rewrites it saves`, async () => {
    const LARGE = new Uint8Array(CONFIG_FILE_MAX_BYTES + 1).fill(0x61);
    const w = await workspace({ [V(1)]: { ...BASE }, [V(2)]: { ...BASE, 'agents/large.md': LARGE } });
    w.mark();
    const r = await w.call('POST', '/config/changes', { files: [{ path: 'agents/large.md', content: 'Small now.\n' }], removes: [], base: V(2), message: 'Shrink.' });
    expect(r.status).toBe(200);
    expect(w.fileReads((path) => path === '/agents/large.md').filter((read) => read.at === V(2))).toEqual([]);
    expect(w.fileAtHead('agents/large.md')).toBe('Small now.\n');
  });

  test(`a listing of the checks' compile past ${CONFIG_LIST_MAX_PAGES} pages: 400 config_change_too_large after the tenth page, nothing saved`, async () => {
    const w = await workspace({ [V(1)]: { ...BASE }, [V(2)]: { ...BASE, 'docs/a.md': 'A2\n' } });
    // 2 entries a page: the root's 25 empty folders and its files fill 13 pages.
    fake.pagesListings = true;
    fake.listPageMax = 2;
    fake.emptyFolders.push(...Array.from({ length: 25 }, (_, i) => `e${String(i).padStart(2, '0')}`));
    w.mark();
    const r = await w.call('POST', '/config/changes', { files: [{ path: 'docs/a.md', content: 'A3\n' }], removes: [], base: V(2), message: 'An edit.' });
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ status: 'refused', http_status: 400, code: 'config_change_too_large' });
    expect(w.listings().map((l) => [l.path, l.at, l.recursive, l.limit, l.entries])).toEqual(
      Array.from({ length: CONFIG_LIST_MAX_PAGES }, () => ['/', V(2), false, CONFIG_LIST_PAGE_ENTRIES, 2]),
    );
    expect({ plans: w.plans().length, head: w.head() }).toEqual({ plans: 0, head: V(2) });
  });

  test(`the listings of the checks' compile stop at ${CONFIG_COMPILE_MAX_LIST_PAGES} pages in all: 400 config_change_too_large, no page past them, nothing saved`, async () => {
    // 64 imported folders under 8 parents, 1 entry a page: the root's listing is 4 pages, each parent's 8, each folder's 10 (its YAML file and 9 more): 708 in all.
    const imported: Files = {};
    const imports: string[] = [];
    for (let p = 0; p < 8; p++) {
      for (let a = 0; a < 8; a++) {
        const folder = `imp/p${p}/a${a}`;
        imports.push(folder);
        imported[`${folder}/a.yaml`] = 'agents: {}\n';
        for (let n = 0; n < 9; n++) imported[`${folder}/n${n}.md`] = 'N\n';
      }
    }
    const manifest = `${BASE['kortix.yaml']}imports:\n${imports.map((path) => `  - ${path}\n`).join('')}`;
    const w = await workspace({ [V(1)]: { ...BASE }, [V(2)]: { ...BASE, 'kortix.yaml': manifest, ...imported, 'docs/a.md': 'A2\n' } });
    fake.pagesListings = true;
    fake.listPageMax = 1;
    w.mark();
    const r = await w.call('POST', '/config/changes', { files: [{ path: 'docs/a.md', content: 'A3\n' }], removes: [], base: V(2), message: 'An edit.' });
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ status: 'refused', http_status: 400, code: 'config_change_too_large' });
    expect(w.listings().filter((l) => l.at === V(2)).length).toBe(CONFIG_COMPILE_MAX_LIST_PAGES);
    expect({ plans: w.plans().length, head: w.head() }).toEqual({ plans: 0, head: V(2) });
  });

  test(`the checks' compile reads at most ${CONFIG_COMPILE_MAX_READ_BYTES} bytes of files: a legacy config whose 9 prompt files hold 4 MiB each answers 400 config_change_too_large, the eighth is never read, nothing saved`, async () => {
    const PROMPT = new Uint8Array(4 * 1024 * 1024).fill(0x61);
    const prompts: Files = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`.kortix/opencode/agents/a${i}.md`, PROMPT]));
    const w = await workspace({ [V(1)]: { ...BASE }, [V(2)]: { 'kortix.yaml': 'kortix_version: 2\n', ...prompts, 'docs/a.md': 'A2\n' } });
    w.mark();
    const r = await w.call('POST', '/config/changes', { files: [{ path: 'docs/a.md', content: 'A3\n' }], removes: [], base: V(2), message: 'An edit.' });
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ status: 'refused', http_status: 400, code: 'config_change_too_large' });
    // The manifest's 18 bytes and 7 files of 4 MiB fit in the bound; the eighth file does not.
    const read = w.fileReads((path) => path.startsWith('/.kortix/opencode/agents/')).filter((r) => r.at === V(2));
    expect(read.map((r) => r.path).sort()).toEqual(Array.from({ length: 7 }, (_, i) => `/.kortix/opencode/agents/a${i}.md`));
    expect({ plans: w.plans().length, head: w.head() }).toEqual({ plans: 0, head: V(2) });
  });

  test(`the compile of the change is bounded as the base's: a change that makes the manifest legacy over 9 prompt files of 4 MiB answers 400 config_change_too_large, the eighth is never read`, async () => {
    const PROMPT = new Uint8Array(4 * 1024 * 1024).fill(0x61);
    const prompts: Files = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`.kortix/opencode/agents/a${i}.md`, PROMPT]));
    // The base's manifest is not legacy: its compile reads no prompt file.
    const w = await workspace({ [V(1)]: { ...BASE }, [V(2)]: { ...BASE, ...prompts } });
    w.mark();
    const r = await w.call('POST', '/config/changes', { files: [{ path: 'kortix.yaml', content: 'kortix_version: 2\n' }], removes: [], base: V(2), message: 'Legacy.' });
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ status: 'refused', http_status: 400, code: 'config_change_too_large' });
    const read = w.fileReads((path) => path.startsWith('/.kortix/opencode/agents/')).filter((r) => r.at === V(2));
    expect(read.map((r) => r.path).sort()).toEqual(Array.from({ length: 7 }, (_, i) => `/.kortix/opencode/agents/a${i}.md`));
    expect({ plans: w.plans().length, head: w.head() }).toEqual({ plans: 0, head: V(2) });
  });

  test(`the reads of the changed files at the base stop at ${CONFIG_CHANGE_MAX_BYTES} bytes in all, in path order: a change that removes 7 files of 4 MiB reads 6 of them and saves`, async () => {
    const BIG = new Uint8Array(4 * 1024 * 1024).fill(0x62);
    const big: Files = Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`agents/big${i}.md`, BIG]));
    const w = await workspace({ [V(1)]: { ...BASE }, [V(2)]: { ...BASE, ...big } });
    w.mark();
    const r = await w.call('POST', '/config/changes', { files: [], removes: Object.keys(big), base: V(2), message: 'Remove the big prompts.' });
    expect(r.status).toBe(200);
    const read = w.fileReads((path) => path.startsWith('/agents/big')).filter((r) => r.at === V(2));
    expect(read.map((r) => r.path).sort()).toEqual(Array.from({ length: 6 }, (_, i) => `/agents/big${i}.md`));
    expect(w.fileAtHead('agents/big0.md')).toBeNull();
  });
});

describe('the request deadline (a fake clock)', () => {
  /** How long the first version call of a request is held: the next one starts 10 s in, so its own 20 s timeout ends after the deadline. */
  const FIRST_HELD_MS = 10_000;

  test('a version list or version read that starts 10 s in stops at the 503 request_deadline (the list, the detail, a restore, a revert), and so does a held stat of the write path; nothing is saved', async () => {
    // docs/a.md is equal at V(1) and V(2): a restore of it saves nothing and answers with the head, read last.
    const w = await workspace({ [V(1)]: { ...BASE, 'docs/a.md': 'A\n' }, [V(2)]: { ...BASE, 'docs/a.md': 'A\n', 'docs/b.md': 'B\n' } });
    // No parent_id in the version answers: the detail and the revert ask the version list for the version before.
    fake.dropParentIds = true;
    const twoCalls: Array<[string, 'GET' | 'POST', string, unknown]> = [
      // The cursor's version is read first; the version list after it.
      ['list', 'GET', `/config/versions?cursor=${V(2)}`, undefined],
      ['detail', 'GET', `/config/versions/${V(2)}`, undefined],
      ['restore', 'POST', '/config/restore', { version: V(1), paths: ['docs/a.md'] }],
      ['revert', 'POST', `/config/versions/${V(2)}/revert`, {}],
    ];
    const atDeadline: Array<Record<string, unknown>> = [];
    let changeBody: unknown = null;
    w.mark();
    jest.useFakeTimers();
    try {
      for (const [name, method, path, body] of twoCalls) {
        const first = fake.gate(/^commits /, { volume: w.volumeId });
        let request: ReturnType<typeof w.call>;
        try {
          request = w.call(method, path, body);
          await untilHeld(first, 1, [request]);
          jest.advanceTimersByTime(FIRST_HELD_MS);
        } finally {
          first.release();
        }
        // The next version call, from 10 s in.
        const next = fake.gate(/^commits /, { volume: w.volumeId });
        try {
          await untilHeld(next, 1, [request]);
          jest.advanceTimersByTime(REQUEST_DEADLINE_MS - FIRST_HELD_MS);
          const answered = await settledOnFakeClock(request);
          // Read before the gate opens: a held call that did not stop is still held.
          atDeadline.push({ name, status: answered.status, code: answered.body.code, stillHeld: next.pending() });
        } finally {
          next.release();
        }
      }
      const stat = fake.gate(/^stat /, { volume: w.volumeId });
      try {
        const change = w.call('POST', '/config/changes', { files: [{ path: 'docs/a.md', content: 'A3\n' }], removes: [], base: V(2), message: 'An edit.' });
        await untilHeld(stat, 1, [change]);
        jest.advanceTimersByTime(REQUEST_DEADLINE_MS);
        const answered = await settledOnFakeClock(change);
        atDeadline.push({ name: 'change', status: answered.status, code: answered.body.code, stillHeld: stat.pending() });
        changeBody = answered.body;
      } finally {
        stat.release();
      }
    } finally {
      jest.useRealTimers();
    }
    expect(atDeadline).toEqual([...twoCalls.map(([name]) => name), 'change'].map((name) => ({ name, status: 503, code: 'request_deadline', stillHeld: 0 })));
    // The deadline's body is the API's error envelope, not a refusal of the write path: no `http_status`, `status` the number.
    expect(changeBody).toEqual({ error: true, message: expect.any(String), status: 503, code: 'request_deadline' });
    expect({ plans: w.plans().length, head: w.head() }).toEqual({ plans: 0, head: V(2) });
  });
});

describe('what a 400 for more changes than one request reads says', () => {
  test(`a restore and a revert whose diff with the head fills more than ${VOLUME_DIFF_MAX_PAGES} pages: the changes on the head decide it`, async () => {
    // V(3) adds 21 files, 2 a diff page: every diff that ends at V(3) fills 11 pages.
    const w = await workspace({ [V(1)]: { ...BASE }, [V(2)]: { ...BASE, 'docs/a.md': 'A2\n' }, [V(3)]: { ...BASE, 'docs/a.md': 'A2\n', ...many('wide', 21, 'W\n') } });
    fake.diffPageMax = 2;
    const answers = [
      ['restore', await w.call('POST', '/config/restore', { version: V(1) })],
      // V(2) changed docs/a.md alone; the diff from V(2) to the head fills more.
      ['revert', await w.call('POST', `/config/versions/${V(2)}/revert`, {})],
    ] as const;
    expect(answers.map(([name, r]) => [name, r.status, r.body.code])).toEqual([
      ['restore', 400, 'config_change_too_large'],
      ['revert', 400, 'config_change_too_large'],
    ]);
    for (const [, r] of answers) {
      expect(r.body.error).toContain('The changes on the head decide it');
      expect(r.body.error).not.toContain('a version never changes');
    }
    expect(w.head()).toBe(V(3));
  });

  test("a restore's guard: a write that lands more changes than one check reads before the save answers 503 config_busy, retryable: a retry reads the head again", async () => {
    const w = await workspace({ [V(1)]: { ...BASE, 'docs/a.md': 'A1\n' }, [V(2)]: { ...BASE, 'docs/a.md': 'A2\n' } });
    let other: string | null = null;
    fake.beforeCommit = (volumeId) => {
      if (other || volumeId !== w.volumeId) return;
      other = fake.land(volumeId, Object.fromEntries(Object.entries(many('wide', 21, 'W\n')).map(([path, text]) => [path, String(text)])));
      // From here on 2 changes a diff page: the guard's diff from the base to the new head fills 11 pages.
      fake.diffPageMax = 2;
    };
    w.mark();
    const r = await w.call('POST', '/config/restore', { version: V(1), paths: ['docs/a.md'] });
    expect({ status: r.status, body: r.body }).toEqual({
      status: 503,
      body: {
        status: 'refused',
        http_status: 503,
        code: 'config_busy',
        retryable: true,
        error: `Other writes moved the config since ${V(2)} by more than one check reads (${VOLUME_DIFF_MAX_PAGES} pages of ${VOLUME_DIFF_PAGE_LIMIT} changes in Platinum's diff); nothing was saved. Try again: a retry reads the head again.`,
      },
    });
    expect({ plans: w.plans().length, head: w.head(), a: w.fileAtHead('docs/a.md') }).toEqual({ plans: 1, head: other!, a: 'A2\n' });
  });
});

describe("the detail's listing and diff bounds", () => {
  test(`listing pages that hold folders only stop after ${FIRST_FILES_MAX_PAGES} pages, no eleventh: no file, files_truncated`, async () => {
    const w = await workspace({ [V(1)]: { ...BASE }, [V(2)]: { ...BASE, 'docs/a.md': 'A2\n' } });
    // 2 entries a page: the 25 empty folders under 0/ sort before every file and fill the first 13 pages.
    fake.pagesListings = true;
    fake.listPageMax = 2;
    fake.emptyFolders.push(...Array.from({ length: 25 }, (_, i) => `0/${String(i).padStart(2, '0')}`));
    w.mark();
    const r = await w.call('GET', `/config/versions/${V(2)}`);
    expect(r.status).toBe(200);
    expect({ files: r.body.files, truncated: r.body.files_truncated }).toEqual({ files: [], truncated: true });
    expect(w.listings().filter((l) => l.at === V(2))).toHaveLength(FIRST_FILES_MAX_PAGES);
  });

  test(`a listing that stops at its page bound holding fewer than ${CONFIG_VERSION_FILES_MAX + 1} files: files_truncated`, async () => {
    // 2 entries a page: 10 pages name agents/, its file, kortix.yaml, z/ and 16 of z/'s 30 files.
    const w = await workspace({ [V(1)]: { ...BASE }, [V(2)]: { ...BASE, ...many('z', 30, 'Z\n') } });
    fake.pagesListings = true;
    fake.listPageMax = 2;
    const r = await w.call('GET', `/config/versions/${V(2)}`);
    expect(r.status).toBe(200);
    expect(r.body.files).toHaveLength(18);
    expect(r.body.files_truncated).toBe(true);
  });

  test('a first version whose listing stopped early: a changed path the listing does not name is too_large and never read', async () => {
    const w = await workspace({ [V(1)]: { ...BASE, ...many('a', 30, 'A\n'), 'z/late.md': 'Late.\n' } });
    // The path index names z/late.md as a path V(1) changed; 10 pages of 2 entries end inside a/.
    await w.indexPaths(V(1), ['z/late.md']);
    fake.pagesListings = true;
    fake.listPageMax = 2;
    w.mark();
    const r = await w.call('GET', `/config/versions/${V(1)}`);
    expect(r.status).toBe(200);
    expect(r.body.files_truncated).toBe(true);
    expect(r.body.diff).toEqual([{ path: 'z/late.md', status: 'added', patch: null, patch_omitted: 'too_large' }]);
    expect(w.fileReads((path) => path === '/z/late.md')).toEqual([]);
  });

  test(`a version that changed more than ${CONFIG_VERSION_FILES_MAX} paths: the detail diffs the first ${CONFIG_VERSION_FILES_MAX} in byte order, each read, with paths_truncated; a path after them is never read`, async () => {
    // One byte each: the bytes never run out, the count does.
    const added = Array.from({ length: CONFIG_VERSION_FILES_MAX + 3 }, (_, i) => `many/${String(i).padStart(4, '0')}.md`);
    const w = await workspace({ [V(1)]: { ...BASE }, [V(2)]: { ...BASE, ...Object.fromEntries(added.map((path) => [path, 'x'])) } });
    // A clock that never moves: no line diff hits the time budget.
    __setDetailDiffClockForTests(() => 0);
    w.mark();
    const r = await w.call('GET', `/config/versions/${V(2)}`);
    expect(r.status).toBe(200);
    expect(r.body.version.paths_truncated).toBe(true);
    expect(r.body.diff.map((d: { path: string }) => d.path)).toEqual(added.slice(0, CONFIG_VERSION_FILES_MAX));
    expect(r.body.diff.every((d: { patch: string | null }) => d.patch !== null)).toBe(true);
    const unread = added.slice(CONFIG_VERSION_FILES_MAX);
    expect(w.fileReads((path) => unread.includes(path.slice(1)))).toEqual([]);
  });
});
