/**
 * Integration test (the app over HTTP, real Postgres, Platinum faked at
 * `fetch`, git from a local bare repository): in view mode a history read
 * leaves out every changed file its caller may not read (owner decision M1,
 * Drive-style Access Plan A4.5). `GET /commits/:sha/diff` and
 * `GET /change-requests/:crId/diff` keep a file only where the caller's
 * level is read or above: IAM's real `project.file.read` answer (never an
 * assumed yes), the config write actions IAM grants and the config grants
 * that reach the caller. A file left out is absent from `files`, the counts
 * and the patch. The rest of history names no file the caller may not
 * read either: a commit (`GET /commits/:sha`: its `files`, rename sources
 * and line counts), a path's commit list (`GET /commits?path=`: 404, as
 * `files/history` answers), a compare (`GET /version-diff`: its counts) and
 * a merge preview (`GET /change-requests/:crId/merge-preview`: its
 * `conflicts`).
 *
 * Every read changes the same two files: `skills/notes/SKILL.md` (`/Config/skills`)
 * and `docs/open.md` (`/Config`). The reads: a config volume version's
 * diff, a git commit's diff, the diff of a change request between two git
 * branches, and of an open and a merged held config change.
 * - A project member (no `project.file.read`): no file, by name or content;
 *   a `path` that names one answers 404.
 * - The member with a writer grant on `/Config/skills`: the skill file alone.
 * - A person whose role writes skills (`project.skill.write`) without
 *   `project.file.read`: no file. Without the read no write action counts,
 *   as the Files tree decides it, and `files/content` refuses the skill.
 * - The member with a reader grant on `/Config` (the last describe): every
 *   history read names a file exactly where `files/content` and `files/raw`
 *   serve it to the member: the manifest, never workspace content
 *   (`memory/`, `apps/<name>/`) and never the skill.
 * - The owner: every file.
 * - Flag off, and flag on but unseeded: the answers of today.
 *
 * Every id, name and file is synthetic.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';

const { call } = await import('./helpers/config-volume-write-refusal');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { createLocalGitUpstream } = await import('./helpers/local-git-upstream');
const { heldChangeFixtures, ROSTER } = await import('./helpers/held-change-fixtures');
const { heldScopeFixtures } = await import('./helpers/held-scope-fixtures');
const { eq, sql } = await import('drizzle-orm');
const { accountMembers, changeRequests, configVolumes, projectMembers, projectSessions, projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { config } = await import('../config');
const { insertIntoView } = await import('./helpers/compat-views');
const { createAccountToken } = await import('../repositories/account-tokens');
const { clearAuthorizeCaches } = await import('../iam/authorize');
const { setNoticeBatchHoldForTests } = await import('../projects/session-notice-batch');

const fake = fakePlatinum();
const cache = createLocalGitUpstream('view-history-read');
const fx = heldChangeFixtures(fake, { prefix: 'kortix-view-history-' });
const { hold, ownerSaves } = heldScopeFixtures(fx);
const previousLocalDev = process.env.KORTIX_LOCAL_DEV;
// The save retries wait 0.5 s and 1 s: a fake clock, no real sleep.
const sleep = spyOn(Bun, 'sleep').mockImplementation(async () => undefined);

const SKILL = 'skills/notes/SKILL.md';
const DOC = 'docs/open.md';
const skill = (n: number) => `---\nname: notes\ndescription: Synthetic notes skill.\n---\n# Notes v${n}\n`;
const V1_FILES = { [SKILL]: skill(1), [DOC]: 'open v1\n' };
const V2_FILES = { [SKILL]: skill(2), [DOC]: 'open v2\n' };
/** A branch from `main` that changes both files another way: `change` conflicts with it on both. */
const RIVAL_FILES = { [SKILL]: skill(9), [DOC]: 'open rival\n' };
/** Workspace content (`memory/`, `apps/<name>/`), a skill and the manifest, changed in one commit or version. */
const MEMORY = 'memory/x.md';
const APP = 'apps/a/index.html';
const MANIFEST = 'kortix.yaml';
const CONTENT_FILES = { [MEMORY]: '# Synthetic memory\n', [APP]: '<p>synthetic app</p>\n', [SKILL]: skill(5), [MANIFEST]: `${ROSTER}\n# Synthetic edit\n` };
/** A branch that changes the same four files another way: a merge preview of `content` into it conflicts on all. */
const CONTENT_RIVAL = { [MEMORY]: '# Rival memory\n', [APP]: '<p>rival app</p>\n', [SKILL]: skill(6), [MANIFEST]: `${ROSTER}\n# Rival edit\n` };
const CONTENT_PATHS = [APP, MANIFEST, MEMORY, SKILL];
/** Two branches that add agent files b and c another way each: a merge preview of one into the other conflicts on both. */
const agentFile = (name: string, v: string) => `agents:\n  ${name}:\n    description: Synthetic ${name} ${v}.\n    tools: "*"\n    kortix_permissions: []\n    connectors: []\n    secrets: []\n`;
const AGENTS_OURS = { 'agents/b.yaml': agentFile('b', 'ours'), 'agents/c.yaml': agentFile('c', 'ours') };
const AGENTS_THEIRS = { 'agents/b.yaml': agentFile('b', 'theirs'), 'agents/c.yaml': agentFile('c', 'theirs') };

const SEED = { path_access_seed: { version: `vc_${'1'.padStart(26, '0')}`, at: '2026-12-11T00:00:00.000Z' } };
const VIEW = { experimental: { config_volume: true, path_access: true }, ...SEED };
const UNSEEDED = { experimental: { config_volume: true, path_access: true } };
const OFF = { experimental: { config_volume: true } };

type Read = 'volumeCommit' | 'gitCommit' | 'gitCr' | 'heldOpen' | 'heldMerged';
const READS: Read[] = ['volumeCommit', 'gitCommit', 'gitCr', 'heldOpen', 'heldMerged'];

let w: Awaited<ReturnType<typeof fx.workspace>>;
let member: { userId: string; token: string };
let skillWriter: { userId: string; bearer: { token: string } };
const paths = {} as Record<Read, string>;
/** The other history reads: a commit, a path's commit list, a compare and a merge preview (see `namedAs`). */
const more = {} as { v1: string; v2: string; rivalCr: string };
const saved = { pathAccess: config.KORTIX_PATH_ACCESS };

const setMetadata = async (metadata: Record<string, unknown>) => {
  await db.update(projects).set({ metadata }).where(eq(projects.projectId, w.projectId));
  clearAuthorizeCaches();
};

/** A writer grant on `/Config/skills` to the member, as a share stores it; `false` removes it. */
async function skillsGrant(on: boolean) {
  await db.execute(sql`delete from kortix.role_assignments where account_id = ${w.accountId} and object_type = 'config' and principal_id = ${member.userId}`);
  if (on) {
    await db.execute(sql`
      insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id, object_type, object_id, source)
      select ${w.accountId}, 'user', ${member.userId}, r.role_id, 'project', ${w.projectId}, 'config', '/Config/skills', 'manual'
        from kortix.roles r where r.account_id is null and r.key = 'folder-writer'`);
  }
  clearAuthorizeCaches();
}

/**
 * `read` as `token`: its status, the files it names (a change request's `files`; a commit's, which answers a patch
 * alone, from the patch's `diff --git` lines), and its whole body as text.
 */
async function readAs(token: string, read: Read, query = '') {
  const res = await call(fx.as(w, token), 'GET', `${paths[read]}${query}`);
  const patch = typeof res.body.patch === 'string' ? res.body.patch : null;
  const files = Array.isArray(res.body.files)
    ? (res.body.files as Array<{ path: string }>).map((f) => f.path).sort()
    : patch === null
      ? null
      : [...patch.matchAll(/^diff --git a\/(\S+) b\//gm)].map((m) => m[1]!).sort();
  return { status: res.status, files, text: JSON.stringify(res.body), body: res.body };
}

/** Each read as `token`: `[read, status, files]`. */
async function everyRead(token: string, reads: Read[] = READS) {
  const out: Array<[Read, number, string[] | null]> = [];
  for (const read of reads) {
    const r = await readAs(token, read);
    out.push([read, r.status, r.files]);
  }
  return out;
}

const both = (files: string[] | null) => READS.map((read) => [read, 200, files] as [Read, number, string[] | null]);

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through KORTIX_DB_SUITE_WORKERS=1 bun tests/bin/db-suites.ts integration-view-history-read-http');
  fake.install();
  process.env.KORTIX_LOCAL_DEV = '1';
  config.KORTIX_PATH_ACCESS = '';
  setNoticeBatchHoldForTests(60_000);
  await db.execute(sql`
    insert into kortix.object_policies (object_type, unscoped_default_for_member, description)
    values ('config', 'closed', 'Synthetic: a path of the config tree.') on conflict (object_type) do nothing`);

  w = await fx.workspace('on', {
    main: { 'kortix.yaml': ROSTER, ...V1_FILES },
    branches: { change: V2_FILES, rival: RIVAL_FILES, content: CONTENT_FILES, contentRival: CONTENT_RIVAL, agentsOurs: AGENTS_OURS, agentsTheirs: AGENTS_THEIRS },
    volume: { 'kortix.yaml': ROSTER, ...V1_FILES },
  });

  // A project member: the built-in Member role, which holds `project.gitops.read` and no `project.file.read`.
  const memberId = crypto.randomUUID();
  await db.execute(sql`
    insert into auth.users (id, email, instance_id, aud, role)
    values (${memberId}::uuid, ${`view-history-${memberId.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`);
  await insertIntoView(db, accountMembers, [{ userId: memberId, accountId: w.accountId, accountRole: 'member', isSuperAdmin: false }]);
  await insertIntoView(db, projectMembers, [{ accountId: w.accountId, projectId: w.projectId, userId: memberId, projectRole: 'member' }]);
  member = { userId: memberId, token: (await createAccountToken({ accountId: w.accountId, userId: memberId, name: 'view-history-member' })).secretKey };
  // A person whose role writes skills, and neither reads files nor writes any other config path.
  const writer = await fx.personWithout(w, ['project.file.read', 'project.file.write', 'project.agent.write']);
  skillWriter = { userId: writer.userId, bearer: writer.bearer };

  // A config volume version: the owner saves both files.
  more.v1 = fx.headOf(w);
  await ownerSaves(w, V2_FILES);
  more.v2 = fx.headOf(w);
  paths.volumeCommit = `/v1/projects/${w.projectId}/commits/${fx.headOf(w)}/diff`;
  // A git commit: the tip of `change`.
  paths.gitCommit = `/v1/projects/${w.projectId}/commits/${fx.tipOf(w.bare, 'change')}/diff`;
  // A change request between two git branches the member opened.
  const [gitCr] = await db
    .insert(changeRequests)
    .values({ accountId: w.accountId, projectId: w.projectId, number: 1, title: 'Synthetic change', baseRef: 'main', headRef: 'change', createdBy: memberId })
    .returning({ crId: changeRequests.crId });
  paths.gitCr = fx.changeRequestsPath(w, `/${gitCr!.crId}/diff`);
  // Two held changes of an agent session; the member reads both as their own. The owner merges the second.
  const heldFiles = { [SKILL]: skill(3), [DOC]: 'open v3\n' };
  const open = await hold(w, w.owner, heldFiles);
  const merged = await hold(w, w.owner, { [SKILL]: skill(4), [DOC]: 'open v4\n' });
  expect((await call(w, 'POST', fx.changeRequestsPath(w, `/${merged}/merge`), {})).status).toBe(200);
  // The member started the agent session: they open its session and read its requests.
  for (const crId of [open, merged]) {
    const [row] = await db.update(changeRequests).set({ createdBy: memberId }).where(eq(changeRequests.crId, crId)).returning({ sessionId: changeRequests.originSessionId });
    await db.update(projectSessions).set({ createdBy: memberId }).where(eq(projectSessions.sessionId, row!.sessionId!));
  }
  paths.heldOpen = fx.changeRequestsPath(w, `/${open}/diff`);
  paths.heldMerged = fx.changeRequestsPath(w, `/${merged}/diff`);
  // A change request the member opened from `change` into `rival`: both files conflict.
  const [{ next }] = (await db.execute(sql`select coalesce(max(number), 0) + 1 as next from kortix.change_requests where project_id = ${w.projectId}`)) as unknown as Array<{ next: number }>;
  const [rivalCr] = await db
    .insert(changeRequests)
    .values({ accountId: w.accountId, projectId: w.projectId, number: Number(next), title: 'Synthetic rival', baseRef: 'rival', headRef: 'change', createdBy: memberId })
    .returning({ crId: changeRequests.crId });
  more.rivalCr = rivalCr!.crId;
});

/** The paths a commit's `files` names, rename sources included, sorted. */
const commitFiles = (body: Record<string, unknown>) =>
  Array.isArray(body.files) ? (body.files as Array<{ path: string; old_path: string | null }>).flatMap((f) => (f.old_path ? [f.path, f.old_path] : [f.path])).sort() : null;

/**
 * The other history reads as `token`: a volume version and a git commit (`GET /commits/:sha`: status, files), the
 * compare of the two volume versions (`GET /version-diff`: status, files_changed, additions, deletions), the merge
 * preview of `change` into `rival` (status, conflicts), and the commit list of each file on the volume and at the tip
 * of `change` (status). A compare of git refs is not read: a workspace in view mode serves its config volume, where a
 * branch name reads the volume head. `text`: every body, for a check that no name or content leaks.
 */
async function namedAs(token: string) {
  const as = fx.as(w, token);
  const get = (path: string) => call(as, 'GET', path);
  const base = `/v1/projects/${w.projectId}`;
  const change = fx.tipOf(w.bare, 'change');
  const [volumeCommit, gitCommit, compare, preview] = await Promise.all([
    get(`${base}/commits/${more.v2}`),
    get(`${base}/commits/${change}`),
    get(`${base}/version-diff?from=${more.v2}&into=${more.v1}`),
    get(fx.changeRequestsPath(w, `/${more.rivalCr}/merge-preview`)),
  ]);

  const history: Record<string, number> = {};
  for (const [label, path] of [['skill', SKILL], ['doc', DOC]] as const) {
    history[`volume ${label}`] = (await get(`${base}/commits?path=${encodeURIComponent(path)}`)).status;
    history[`git ${label}`] = (await get(`${base}/commits?ref=${change}&path=${encodeURIComponent(path)}`)).status;
  }
  return {
    commits: [
      [volumeCommit.status, commitFiles(volumeCommit.body)],
      [gitCommit.status, commitFiles(gitCommit.body)],
    ],
    compare: [compare.status, compare.body.files_changed, compare.body.additions, compare.body.deletions],
    conflicts: [preview.status, Array.isArray(preview.body.conflicts) ? [...(preview.body.conflicts as string[])].sort() : null],
    history,
    text: JSON.stringify([volumeCommit.body, gitCommit.body, compare.body, preview.body]),
  };
}

/** What {@link namedAs} answers a caller who reads `files` (sorted) of the two: one line count each way per file. */
function namedFor(files: string[]) {
  const n = files.length;
  const hidden = [SKILL, DOC].filter((f) => !files.includes(f));
  return {
    commits: [
      [200, files],
      [200, files],
    ],
    compare: [200, n, n, n],
    conflicts: [200, files],
    history: Object.fromEntries(
      (['skill', 'doc'] as const).flatMap((label) => {
        const status = hidden.includes(label === 'skill' ? SKILL : DOC) ? 404 : 200;
        return [[`volume ${label}`, status], [`git ${label}`, status]];
      }),
    ),
  };
}

afterAll(() => {
  config.KORTIX_PATH_ACCESS = saved.pathAccess;
  if (previousLocalDev === undefined) delete process.env.KORTIX_LOCAL_DEV;
  else process.env.KORTIX_LOCAL_DEV = previousLocalDev;
  sleep.mockRestore();
  fake.uninstall();
  cache.remove();
  fx.remove();
});

describe('view mode: a history read keeps only the files its caller may read', () => {
  test('a project member (no project.file.read) gets neither file by name or content from any of the five reads', async () => {
    await setMetadata(VIEW);
    await skillsGrant(false);
    expect(await everyRead(member.token)).toEqual(both([]));
    for (const read of READS) {
      const { text, body } = await readAs(member.token, read);
      expect([read, text.includes('notes'), text.includes('open.md'), text.includes('open v')]).toEqual([read, false, false, false]);
      expect([read, body.files_changed ?? 0, body.additions ?? 0, body.deletions ?? 0]).toEqual([read, 0, 0, 0]);
    }
  });

  test('a commit diff whose `path` names a file the member may not read: 404, as for a missing file', async () => {
    await setMetadata(VIEW);
    await skillsGrant(false);
    for (const read of ['volumeCommit', 'gitCommit'] as const) {
      for (const path of [SKILL, DOC]) {
        expect([read, path, (await readAs(member.token, read, `?path=${encodeURIComponent(path)}`)).status]).toEqual([read, path, 404]);
      }
    }
    expect((await readAs(w.token, 'volumeCommit', `?path=${encodeURIComponent(SKILL)}`)).status).toBe(200);
  });

  test('a writer grant on /Config/skills opens the skill file in every read, never docs/open.md', async () => {
    await setMetadata(VIEW);
    await skillsGrant(true);
    try {
      expect(await everyRead(member.token)).toEqual(both([SKILL]));
      const { text } = await readAs(member.token, 'heldOpen');
      expect([text.includes('Notes v3'), text.includes('open v3')]).toEqual([true, false]);
    } finally {
      await skillsGrant(false);
    }
  });

  test('a role that writes skills without project.file.read: the file reads refuse the skill file, and no commit names it', async () => {
    await setMetadata(VIEW);
    // Without project.file.read no write action counts (the Files tree, and every raw config write asks the read first).
    const read = await call(fx.as(w, skillWriter.bearer.token), 'GET', `/v1/projects/${w.projectId}/files/content?path=${encodeURIComponent(SKILL)}`);
    expect(read.status).toBe(403);
    expect(await everyRead(skillWriter.bearer.token, ['volumeCommit', 'gitCommit'])).toEqual([
      ['volumeCommit', 200, []],
      ['gitCommit', 200, []],
    ]);
  });

  test('the owner gets both files from every read', async () => {
    await setMetadata(VIEW);
    expect(await everyRead(w.token)).toEqual(both([DOC, SKILL]));
  });
});

describe('view mode: a commit, a path\'s commit list, a compare and a merge preview name only the files their caller may read', () => {
  test('a project member: no file in a commit, a compare\'s counts or a merge preview\'s conflicts; a file\'s commit list answers 404', async () => {
    await setMetadata(VIEW);
    await skillsGrant(false);
    const { text, ...named } = await namedAs(member.token);
    expect(named).toEqual(namedFor([]));
    expect([text.includes('notes'), text.includes('open.md'), text.includes('open v')]).toEqual([false, false, false]);
  });

  test('a writer grant on /Config/skills: the skill file alone, in every read', async () => {
    await setMetadata(VIEW);
    await skillsGrant(true);
    try {
      const { text, ...named } = await namedAs(member.token);
      expect(named).toEqual(namedFor([SKILL]));
      expect(text.includes('open.md')).toBe(false);
    } finally {
      await skillsGrant(false);
    }
  });

  test('the owner, and the member with the flag off or unseeded: both files, as today', async () => {
    await setMetadata(VIEW);
    const { text: _owner, ...owner } = await namedAs(w.token);
    expect(owner).toEqual(namedFor([DOC, SKILL]));
    await skillsGrant(false);
    for (const metadata of [OFF, UNSEEDED]) {
      await setMetadata(metadata);
      const { text: _member, ...named } = await namedAs(member.token);
      expect(named).toEqual(namedFor([DOC, SKILL]));
    }
  });
});

describe('flag off, and flag on but unseeded: the answers of today', () => {
  test('the member gets both files from every read, and a `path` that names one', async () => {
    await skillsGrant(false);
    for (const metadata of [OFF, UNSEEDED]) {
      await setMetadata(metadata);
      expect(await everyRead(member.token)).toEqual(both([DOC, SKILL]));
      expect((await readAs(member.token, 'volumeCommit', `?path=${encodeURIComponent(SKILL)}`)).status).toBe(200);
    }
  });
});


/** A reader grant (or `role`) on `/Config` to the member, as a share stores it; `false` removes it. */
async function configGrant(on: boolean, role: 'folder-reader' | 'folder-writer' = 'folder-reader', object = '/Config') {
  await db.execute(sql`delete from kortix.role_assignments where account_id = ${w.accountId} and object_type = 'config' and principal_id = ${member.userId}`);
  if (on) {
    await db.execute(sql`
      insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id, object_type, object_id, source)
      select ${w.accountId}, 'user', ${member.userId}, r.role_id, 'project', ${w.projectId}, 'config', ${object}, 'manual'
        from kortix.roles r where r.account_id is null and r.key = ${role}`);
  }
  clearAuthorizeCaches();
}

/**
 * For `token`, each path of {@link CONTENT_PATHS}: whether the file reads serve it at the head (`files/content` and
 * `files/raw` both 200), and whether each history read names it: a volume version and a git commit (their diff and
 * their `files`), the change request `main` <- `content` (its diff), the compare of the version with its parent (by
 * its `files_changed`, the count of the paths named), the merge preview of `content` into `contentRival` (its
 * `conflicts`) and the commit list of the path on the volume and at the tip of `content` (200).
 */
async function pairedReads(token: string, ids: { version: string; parent: string; cr: string; rivalCr: string }) {
  const as = fx.as(w, token);
  const get = (path: string) => call(as, 'GET', path);
  const base = `/v1/projects/${w.projectId}`;
  const tip = fx.tipOf(w.bare, 'content');
  const patchFiles = (body: Record<string, unknown>) =>
    typeof body.patch === 'string' ? [...body.patch.matchAll(/^diff --git a\/(\S+) b\//gm)].map((m) => m[1]!) : [];
  const [vdiff, gdiff, crDiff, vcommit, gcommit, compare, preview] = await Promise.all([
    get(`${base}/commits/${ids.version}/diff`),
    get(`${base}/commits/${tip}/diff`),
    get(fx.changeRequestsPath(w, `/${ids.cr}/diff`)),
    get(`${base}/commits/${ids.version}`),
    get(`${base}/commits/${tip}`),
    get(`${base}/version-diff?from=${ids.version}&into=${ids.parent}`),
    get(fx.changeRequestsPath(w, `/${ids.rivalCr}/merge-preview`)),
  ]);
  const named = {
    'volume diff': patchFiles(vdiff.body),
    'git diff': patchFiles(gdiff.body),
    'change request diff': ((crDiff.body.files ?? []) as Array<{ path: string }>).map((f) => f.path),
    'volume commit': commitFiles(vcommit.body) ?? [],
    'git commit': commitFiles(gcommit.body) ?? [],
    'merge preview': (preview.body.conflicts ?? []) as string[],
  };
  const out: Record<string, { files: boolean; history: Record<string, boolean> }> = {};
  for (const path of CONTENT_PATHS) {
    const q = encodeURIComponent(path);
    const [content, raw, volumeList, gitList] = await Promise.all([
      get(`${base}/files/content?path=${q}`),
      get(`${base}/files/raw?path=${q}`),
      get(`${base}/commits?path=${q}`),
      get(`${base}/commits?ref=${tip}&path=${q}`),
    ]);
    out[path] = {
      files: content.status === 200 && raw.status === 200,
      history: {
        ...Object.fromEntries(Object.entries(named).map(([read, files]) => [read, files.includes(path)])),
        'volume commit list': volumeList.status === 200,
        'git commit list': gitList.status === 200,
      },
    };
  }
  const statuses = [vdiff, gdiff, crDiff, vcommit, gcommit, compare, preview].map((r) => r.status);
  return { out, statuses, filesChanged: compare.body.files_changed, text: JSON.stringify([vdiff.body, gdiff.body, crDiff.body, vcommit.body, gcommit.body, preview.body]) };
}

/** What {@link pairedReads} answers when exactly `served` (of {@link CONTENT_PATHS}) is served: every history read names exactly it. */
const pairedFor = (served: string[]) =>
  Object.fromEntries(
    CONTENT_PATHS.map((path) => {
      const on = served.includes(path);
      const reads = ['volume diff', 'git diff', 'change request diff', 'volume commit', 'git commit', 'merge preview', 'volume commit list', 'git commit list'];
      return [path, { files: on, history: Object.fromEntries(reads.map((read) => [read, on])) }];
    }),
  );

describe('view mode: every history read names a file exactly where the file reads serve it to the same caller', () => {
  test('a member with read on /Config/kortix.yaml: workspace content and a skill are refused by files/content and files/raw and named by no history read; kortix.yaml is served and named by all', async () => {
    await setMetadata(VIEW);
    // Read on the manifest alone: read on /Config would cover the skill too (AD81).
    await configGrant(true, 'folder-reader', '/Config/kortix.yaml');
    try {
      // A version another writer lands (a sandbox, the import) changes content, a skill and the manifest.
      const parent = fx.headOf(w);
      const version = fake.land(`vol_${w.label.replace(/[^a-z0-9]/g, '')}`, CONTENT_FILES);
      await db.update(configVolumes).set({ headVersionId: version }).where(eq(configVolumes.projectId, w.projectId));
      // A git change request main <- content, and content into contentRival (every file conflicts).
      const next = async () => Number(((await db.execute(sql`select coalesce(max(number), 0) + 1 as next from kortix.change_requests where project_id = ${w.projectId}`)) as unknown as Array<{ next: number }>)[0]!.next);
      const [cr] = await db.insert(changeRequests).values({ accountId: w.accountId, projectId: w.projectId, number: await next(), title: 'Synthetic content', baseRef: 'main', headRef: 'content', createdBy: member.userId }).returning({ crId: changeRequests.crId });
      const [rivalCr] = await db.insert(changeRequests).values({ accountId: w.accountId, projectId: w.projectId, number: await next(), title: 'Synthetic content rival', baseRef: 'contentRival', headRef: 'content', createdBy: member.userId }).returning({ crId: changeRequests.crId });
      const ids = { version, parent, cr: cr!.crId, rivalCr: rivalCr!.crId };

      const memberReads = await pairedReads(member.token, ids);
      expect(memberReads.statuses).toEqual([200, 200, 200, 200, 200, 200, 200]);
      expect(memberReads.out).toEqual(pairedFor([MANIFEST]));
      expect(memberReads.filesChanged).toBe(1);
      for (const leak of ['memory/', 'apps/a', 'Synthetic memory', 'synthetic app', 'Rival memory', 'rival app']) expect([leak, memberReads.text.includes(leak)]).toEqual([leak, false]);
      // The listings of the content folders name nothing either: no grant reaches them, so the gate refuses them.
      for (const folder of ['memory', 'apps/a']) {
        const listed = await call(fx.as(w, member.token), 'GET', `/v1/projects/${w.projectId}/files?path=${encodeURIComponent(folder)}`);
        expect([folder, listed.status, JSON.stringify(listed.body).includes('index.html') || JSON.stringify(listed.body).includes('x.md')]).toEqual([folder, 403, false]);
      }

      // The owner reads every file, and every history read names every file.
      const ownerReads = await pairedReads(w.token, ids);
      expect(ownerReads.out).toEqual(pairedFor(CONTENT_PATHS));
      expect(ownerReads.filesChanged).toBe(4);
    } finally {
      await configGrant(false);
    }
  });
});

/** An agent file the root manifest does not import: `agents/` is a config folder, so it is config by its path. */
const AGENT_B = 'agents/b.yaml';
const agentB = (n: number) => `agents:\n  b:\n    description: Synthetic b v${n}.\n    tools: "*"\n    kortix_permissions: []\n    connectors: []\n    secrets: []\n`;
/** A legacy harness file: config by its folder (`harnesses/opencode/`), whose parent `harnesses` is no config folder. */
const HARNESS = 'harnesses/opencode/x.json';
/** An agent file, a file of the config volume that is no config path, a harness file, the manifest and workspace content. */
const CLASS_PATHS = [AGENT_B, DOC, HARNESS, MANIFEST, MEMORY];
/** The Files tree path of each of {@link CLASS_PATHS}: workspace content maps into `/Config` too, where no caller finds it. */
const TREE_OF: Record<string, string> = {
  [AGENT_B]: '/Config/agents/b.yaml',
  [DOC]: '/Config/docs/open.md',
  [HARNESS]: '/Config/harnesses/opencode/x.json',
  [MANIFEST]: '/Config/kortix.yaml',
  [MEMORY]: '/Config/memory/x.md',
};
const parentOf = (path: string) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');

/**
 * For `token`, each path of {@link CLASS_PATHS} on every read surface at the head `version` (which changes all of
 * them): the Files tree's read (200) and the listing of its folder there (names it), the raw folder listing
 * (`files?path=`, one level, names it), `files/content` and `files/raw` (200), the version's diff (names it), the
 * version's commit (`GET /commits/:sha`, its `files` name it), the path's commit list (200), held change request
 * `crId` (`GET /change-requests/:crId` and the list: either names it, by its config path or its tree path), and the
 * list filtered by the path's tree path (`?path=`: it lists `crId`).
 */
async function surfaceReads(token: string, driveId: string, version: string, crId: string) {
  const as = fx.as(w, token);
  const get = (path: string) => call(as, 'GET', path);
  const base = `/v1/projects/${w.projectId}`;
  const diff = await get(`${base}/commits/${version}/diff`);
  const patch = typeof diff.body.patch === 'string' ? diff.body.patch : '';
  const inDiff = new Set([...patch.matchAll(/^diff --git a\/(\S+) b\//gm)].map((m) => m[1]!));
  const commit = await get(`${base}/commits/${version}`);
  const inCommit = new Set(commitFiles(commit.body) ?? []);
  const [cr, crs] = await Promise.all([get(fx.changeRequestsPath(w, `/${crId}`)), get(fx.changeRequestsPath(w, '?status=all'))]);
  const listed = ((crs.body.change_requests ?? []) as Array<{ cr_id: string }>).find((r) => r.cr_id === crId);
  const crText = cr.status === 200 && crs.status === 200 && listed ? JSON.stringify([cr.body, listed]) : '';
  const crNames = (path: string) => crText.includes(`"${path}"`) || crText.includes(TREE_OF[path]!);
  const out: Record<string, Record<string, boolean>> = {};
  for (const path of CLASS_PATHS) {
    const q = encodeURIComponent(path);
    const tree = TREE_OF[path]!;
    const [treeRead, treeList, folderList, content, raw, commits, byPath] = await Promise.all([
      get(`/v1/drives/${driveId}/files/content?path=${encodeURIComponent(tree)}`),
      get(`/v1/drives/${driveId}/files?path=${encodeURIComponent(parentOf(tree))}`),
      get(`${base}/files?path=${encodeURIComponent(parentOf(path))}&depth=1`),
      get(`${base}/files/content?path=${q}`),
      get(`${base}/files/raw?path=${q}`),
      get(`${base}/commits?path=${q}`),
      get(fx.changeRequestsPath(w, `?status=all&path=${encodeURIComponent(tree)}`)),
    ]);
    const names = (body: Record<string, unknown>, at: string) => Array.isArray(body.entries) && (body.entries as Array<{ path: string }>).some((e) => e.path === at);
    out[path] = {
      'tree read': treeRead.status === 200,
      'tree listing': treeList.status === 200 && names(treeList.body, tree),
      'folder listing': folderList.status === 200 && names(folderList.body, path),
      'files/content': content.status === 200,
      'files/raw': raw.status === 200,
      history: diff.status === 200 && inDiff.has(path),
      commit: commit.status === 200 && inCommit.has(path),
      'commit list': commits.status === 200,
      'change request': crNames(path),
      'change requests by path': byPath.status === 200 && ((byPath.body.change_requests ?? []) as Array<{ cr_id: string }>).some((r) => r.cr_id === crId),
    };
  }
  return out;
}

const SURFACES = ['tree read', 'tree listing', 'folder listing', 'files/content', 'files/raw', 'history', 'commit', 'commit list', 'change request', 'change requests by path'];
/**
 * Every surface serves each path of `served` and no other path. Workspace content ({@link MEMORY}) is never in the
 * Files tree (`/Project` holds it) nor in a held config change (a config change writes config paths only).
 */
const servedBy = (served: string[]) =>
  Object.fromEntries(
    CLASS_PATHS.map((path) => [
      path,
      Object.fromEntries(SURFACES.map((s) => [s, served.includes(path) && !(path === MEMORY && (s.startsWith('tree') || s.startsWith('change request')))])),
    ]),
  );

/**
 * The Files tree of `w` on a Drive the fake volume holds, and a head version that changes every path of
 * {@link CLASS_PATHS} (`n` versions its text). The member may use the agent `b` (IAM closes an agent to a member until a
 * grant opens it).
 */
async function classVersion(n: number) {
  const { ensureProjectDrive } = await import('../drives/service');
  const { drives } = await import('@kortix/db');
  const drive = await ensureProjectDrive(w.accountId, w.projectId);
  const driveVolume = `vol_drive${w.label.replace(/[^a-z0-9]/g, '')}`;
  await db.update(drives).set({ platinumVolumeName: driveVolume, platinumVolumeId: driveVolume }).where(eq(drives.driveId, drive.driveId));
  if (!fake.volumes.has(driveVolume)) fake.volumes.set(driveVolume, new Map([['', new Map()]]));
  const version = fake.land(`vol_${w.label.replace(/[^a-z0-9]/g, '')}`, {
    [AGENT_B]: agentB(n),
    [DOC]: `open v${n}\n`,
    [HARNESS]: `{"synthetic": ${n}}\n`,
    [MANIFEST]: `${ROSTER}\n# Synthetic edit v${n}\n`,
    [MEMORY]: `# Synthetic memory v${n}\n`,
  });
  await db.update(configVolumes).set({ headVersionId: version }).where(eq(configVolumes.projectId, w.projectId));
  const { upsertResourceGrant } = await import('../iam');
  await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'agent', resourceId: 'b', principalType: 'member', principalId: member.userId, grantedBy: w.owner });
  clearAuthorizeCaches();
  return { driveId: drive.driveId, version };
}

/**
 * A person's suggestion of every config path of {@link CLASS_PATHS}: a person who reads every file
 * (`project.file.read`) and writes none (`project.file.write` left out) saves them on the head, and the change is held
 * (202). Its record names what accepting it asks: each path (`requires.paths`) and the first path the person's level
 * held (`detail`). The member reads it as their own.
 */
async function heldClassChange(n: number): Promise<string> {
  const suggester = await fx.personWithout(w, ['project.file.write']);
  // docs/open.md first: the record's `detail` names the first path the level held.
  const files = { [DOC]: `open held v${n}\n`, [AGENT_B]: agentB(n), [HARNESS]: `{"held": ${n}}\n`, [MANIFEST]: `${ROSTER}\n# Synthetic held edit v${n}\n` };
  const res = await call(suggester.bearer, 'POST', `/v1/workspaces/${w.projectId}/config/changes`, {
    files: Object.entries(files).map(([path, content]) => ({ path, content })), removes: [], base: fx.headOf(w), message: 'synthetic: a suggestion',
  });
  expect(res.status).toBe(202);
  const cr = (res.body.change_request as { cr_id: string }).cr_id;
  await db.update(changeRequests).set({ createdBy: member.userId }).where(eq(changeRequests.crId, cr));
  return cr;
}

describe('view mode: a file of the config volume that is no config path is /Project\'s, on every read surface', () => {
  test('docs/open.md, kortix.yaml, agents/b.yaml, a harness file and memory/x.md: every surface agrees per caller, a held change request included; a member with read on /Config reads the config paths only', async () => {
    await setMetadata(VIEW);
    await configGrant(true);
    let crId: string | null = null;
    try {
      const { driveId, version } = await classVersion(8);
      const drive = { driveId };
      // A held change of every config path, on the head: its record names the paths accepting it asks for.
      crId = await heldClassChange(8);

      // The member reads the manifest and the harness file by the grant, the agent file by the role rule; docs/open.md
      // and memory/x.md on no surface.
      expect(await surfaceReads(member.token, drive.driveId, version, crId)).toEqual(servedBy([AGENT_B, HARNESS, MANIFEST]));
      // The raw read gate refuses them first: 403, as for a path no level opens.
      for (const read of ['files/content', 'files/raw']) {
        for (const path of [DOC, MEMORY]) {
          const res = await call(fx.as(w, member.token), 'GET', `/v1/projects/${w.projectId}/${read}?path=${encodeURIComponent(path)}`);
          expect([read, path, res.status]).toEqual([read, path, 403]);
        }
      }
      // The folder listing of the root names a folder where a file the member reads lies below it: `harnesses` (on
      // the way to harnesses/opencode/), never `docs` or `memory`.
      const root = await call(fx.as(w, member.token), 'GET', `/v1/projects/${w.projectId}/files?depth=1`);
      const rootNames = ((root.body.entries ?? []) as Array<{ path: string }>).map((e) => e.path);
      expect([root.status, ['docs', 'harnesses', 'memory', MANIFEST].map((name) => rootNames.includes(name))]).toEqual([200, [false, true, false, true]]);
      // The Files tree's /Config lists the same, and the agents and skills folders its grant reaches (AD81): no docs folder.
      const tree = await call(fx.as(w, member.token), 'GET', `/v1/drives/${drive.driveId}/files?path=${encodeURIComponent('/Config')}`);
      expect(((tree.body.entries ?? []) as Array<{ path: string }>).map((e) => e.path)).toEqual(['/Config/agents', '/Config/harnesses', '/Config/kortix.yaml', '/Config/skills']);

      // The owner (project.file.read) reads every path as today; workspace content is never in /Config (the owner reads it in /Project).
      expect(await surfaceReads(w.token, drive.driveId, version, crId)).toEqual(servedBy(CLASS_PATHS));
    } finally {
      // Closed: an open held change of these paths would refuse the next test's writes of them (`held_change_overlap`).
      if (crId) await db.update(changeRequests).set({ status: 'closed' }).where(eq(changeRequests.crId, crId));
      await configGrant(false);
    }
  });
});

describe('view mode: a person merges a held change only at the level the Files tree and history read it with', () => {
  test('a role that writes skills without project.file.read: 403 config_level_insufficient, nothing merged; a writer grant on /Config/skills merges it', async () => {
    await setMetadata(VIEW);
    await skillsGrant(false);
    const cr = await hold(w, w.owner, { [SKILL]: skill(11) });
    const head = fx.headOf(w);
    // The person whose role writes skills started the agent session: the request is theirs to read.
    const asOwnBy = async (userId: string) => {
      const [row] = await db.update(changeRequests).set({ createdBy: userId }).where(eq(changeRequests.crId, cr)).returning({ sessionId: changeRequests.originSessionId });
      await db.update(projectSessions).set({ createdBy: userId }).where(eq(projectSessions.sessionId, row!.sessionId!));
    };
    await asOwnBy(skillWriter.userId);
    // Its diff names no file to them (the history rule), and the merge refuses as for a level below write.
    const diff = await call(fx.as(w, skillWriter.bearer.token), 'GET', fx.changeRequestsPath(w, `/${cr}/diff`));
    expect([diff.status, diff.body.files]).toEqual([200, []]);
    // With `path_access` on a merge names the revision it read.
    const [held] = await db.select({ metadata: changeRequests.metadata }).from(changeRequests).where(eq(changeRequests.crId, cr));
    const expected_revision = (held!.metadata as { held_change: { revision: number } }).held_change.revision;
    const refused = await call(fx.as(w, skillWriter.bearer.token), 'POST', fx.changeRequestsPath(w, `/${cr}/merge`), { expected_revision });
    expect([refused.status, refused.body.code]).toEqual([403, 'config_level_insufficient']);
    expect(fx.headOf(w)).toBe(head);
    const [open] = await db.select({ status: changeRequests.status }).from(changeRequests).where(eq(changeRequests.crId, cr));
    expect(open!.status).toBe('open');

    // The member with a writer grant on /Config/skills (no project.gitops.merge, no project.file.read) accepts it.
    await asOwnBy(member.userId);
    await skillsGrant(true);
    try {
      const merged = await call(fx.as(w, member.token), 'POST', fx.changeRequestsPath(w, `/${cr}/merge`), { expected_revision });
      expect(merged.status).toBe(200);
      expect(fx.headOf(w)).not.toBe(head);
    } finally {
      await skillsGrant(false);
    }
  });
});

/** A path no level opens that the volume does not hold: no config path, and absent. */
const NEW_DOC = 'docs/new.md';

/** The answer a refusal gives: status and code. */
const answer = (res: { status: number; body: Record<string, unknown> }) => [res.status, res.body.code ?? null];

/** How many change requests the workspace holds. */
async function requestCount(): Promise<number> {
  const [{ n }] = (await db.execute(sql`select count(*)::int as n from kortix.change_requests where project_id = ${w.projectId}`)) as unknown as Array<{ n: number }>;
  return n;
}

/**
 * Every write surface for `token` on config path `path` (`tree`: its Files tree path), each answer `[status, code]`:
 * the Files tree's save, delete and rename (to `/Config/docs/moved.md`), `PUT files/content`, and `POST /config/changes`
 * writing it and removing it.
 */
async function writesOf(token: string, driveId: string, path: string, tree: string) {
  const as = fx.as(w, token);
  const drives = `/v1/drives/${driveId}`;
  const treeSave = await fetchRaw(token, 'PUT', `${drives}/files/content?path=${encodeURIComponent(tree)}`, 'synthetic tree save\n');
  const treeDelete = await fetchRaw(token, 'DELETE', `${drives}/files?path=${encodeURIComponent(tree)}`);
  const treeMove = await call(as, 'POST', `${drives}/files/move`, { from: tree, to: '/Config/docs/moved.md' });
  const fileSave = await call(as, 'PUT', `/v1/projects/${w.projectId}/files/content`, { path, ref: 'main', content: 'synthetic save\n', expected_revision: '0'.repeat(40) });
  const change = (body: Record<string, unknown>) => call(as, 'POST', `/v1/workspaces/${w.projectId}/config/changes`, { files: [], removes: [], base: fx.headOf(w), message: 'synthetic: a write', ...body });
  const pushWrite = await change({ files: [{ path, content: 'synthetic push\n' }] });
  const pushRemove = await change({ removes: [path] });
  return {
    'tree save': answer(treeSave),
    'tree delete': answer(treeDelete),
    'tree move': answer(treeMove),
    'files/content': answer(fileSave),
    'config push': answer(pushWrite),
    'config remove': answer(pushRemove),
  };
}

/** A request with a raw text body (the Files tree's save) or none, as `token`: status and JSON body. */
async function fetchRaw(token: string, method: string, path: string, body?: string) {
  const { app } = await import('../index');
  const res = await app.request(path, { method, headers: { Authorization: `Bearer ${token}` }, ...(body === undefined ? {} : { body }) });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    json = { text };
  }
  return { status: res.status, body: json };
}

describe('view mode: a write follows the read rule: a path no level opens is written by no surface, and never held', () => {
  test('a member with a writer grant on /Config: docs/open.md and an absent docs/new.md answer every write as the read of the same surface; the harness file saves; the owner writes docs/open.md', async () => {
    await setMetadata(VIEW);
    await configGrant(true, 'folder-writer');
    try {
      const { driveId } = await classVersion(9);
      const head = fx.headOf(w);
      const requests = await requestCount();
      const readOf = async (path: string, tree: string) => {
        const as = fx.as(w, member.token);
        const [treeRead, content] = await Promise.all([
          call(as, 'GET', `/v1/drives/${driveId}/files/content?path=${encodeURIComponent(tree)}`),
          call(as, 'GET', `/v1/projects/${w.projectId}/files/content?path=${encodeURIComponent(path)}`),
        ]);
        return { tree: answer(treeRead), file: answer(content) };
      };
      for (const [path, tree] of [[DOC, TREE_OF[DOC]!], [NEW_DOC, '/Config/docs/new.md']] as const) {
        const read = await readOf(path, tree);
        // The reads: the Files tree 404 (no code), files/content 403 project_role_insufficient.
        expect([path, read]).toEqual([path, { tree: [404, null], file: [403, 'project_role_insufficient'] }]);
        // Every write: the Files tree answers as its read, every raw route and the config push as files/content's read.
        expect([path, await writesOf(member.token, driveId, path, tree)]).toEqual([
          path,
          {
            'tree save': read.tree,
            'tree delete': read.tree,
            'tree move': read.tree,
            'files/content': read.file,
            'config push': read.file,
            'config remove': read.file,
          },
        ]);
      }
      // A rename of a file the member writes to a path no level opens: the tree's 404, nothing moved.
      const intoDocs = await call(fx.as(w, member.token), 'POST', `/v1/drives/${driveId}/files/move`, { from: TREE_OF[HARNESS], to: '/Config/docs/x.json' });
      expect(answer(intoDocs)).toEqual([404, null]);
      // A delete of the folder that holds only such files: the 404 of an absent folder.
      const folder = await fetchRaw(member.token, 'DELETE', `/v1/drives/${driveId}/files?path=${encodeURIComponent('/Config/docs')}&recursive=true`);
      expect(answer(folder)).toEqual([404, null]);
      // Nothing saved, nothing held.
      expect([fx.headOf(w), await requestCount()]).toEqual([head, requests]);

      // A config path the grant opens saves, from the config push and the Files tree.
      const saved = await call(fx.as(w, member.token), 'POST', `/v1/workspaces/${w.projectId}/config/changes`, {
        files: [{ path: HARNESS, content: '{"member": 9}\n' }], removes: [], base: fx.headOf(w), message: 'synthetic: the member saves',
      });
      expect(saved.status).toBe(200);
      const treeSaved = await fetchRaw(member.token, 'PUT', `/v1/drives/${driveId}/files/content?path=${encodeURIComponent(TREE_OF[HARNESS]!)}`, '{"member": 10}\n');
      expect(treeSaved.status).toBe(200);

      // The owner (project.file.read) writes docs/open.md as today.
      const owner = await call(w, 'POST', `/v1/workspaces/${w.projectId}/config/changes`, {
        files: [{ path: DOC, content: 'owner v9\n' }], removes: [], base: fx.headOf(w), message: 'synthetic: the owner saves',
      });
      expect(owner.status).toBe(200);
      const ownerTree = await fetchRaw(w.token, 'PUT', `/v1/drives/${driveId}/files/content?path=${encodeURIComponent(TREE_OF[DOC]!)}`, 'owner tree v9\n');
      expect(ownerTree.status).toBe(200);
    } finally {
      await configGrant(false);
    }
  });

  test('a member with a reader grant on /Config: a write of docs/open.md is refused as its read, never held as a suggestion; the harness file is held', async () => {
    await setMetadata(VIEW);
    await configGrant(true);
    try {
      const { driveId } = await classVersion(10);
      const head = fx.headOf(w);
      const requests = await requestCount();
      const writes = await writesOf(member.token, driveId, DOC, TREE_OF[DOC]!);
      expect(writes).toEqual({
        'tree save': [404, null],
        'tree delete': [404, null],
        'tree move': [404, null],
        'files/content': [403, 'project_role_insufficient'],
        'config push': [403, 'project_role_insufficient'],
        'config remove': [403, 'project_role_insufficient'],
      });
      expect([fx.headOf(w), await requestCount()]).toEqual([head, requests]);
      // A config path the reader grant reads: the write is held as the member's suggestion (202), as before.
      const held = await call(fx.as(w, member.token), 'POST', `/v1/workspaces/${w.projectId}/config/changes`, {
        files: [{ path: HARNESS, content: '{"suggested": 10}\n' }], removes: [], base: fx.headOf(w), message: 'synthetic: the member suggests',
      });
      expect(held.status).toBe(202);
      expect(fx.headOf(w)).toBe(head);
    } finally {
      await configGrant(false);
    }
  });
});

describe('view mode: a role that writes agents without project.file.read accepts a held change to an agent file it reads', () => {
  test('project.agent.write, no project.file.read: the merge of a held change to agents/b.yaml answers 200 and saves it', async () => {
    await setMetadata(VIEW);
    await classVersion(11);
    const agentWriter = await fx.personWithout(w, ['project.file.read', 'project.file.write', 'project.skill.write']);
    const { upsertResourceGrant } = await import('../iam');
    await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'agent', resourceId: 'b', principalType: 'member', principalId: agentWriter.userId, grantedBy: w.owner });
    clearAuthorizeCaches();
    const cr = await hold(w, w.owner, { [AGENT_B]: agentB(12) });
    const [row] = await db.update(changeRequests).set({ createdBy: agentWriter.userId }).where(eq(changeRequests.crId, cr)).returning({ sessionId: changeRequests.originSessionId, metadata: changeRequests.metadata });
    await db.update(projectSessions).set({ createdBy: agentWriter.userId }).where(eq(projectSessions.sessionId, row!.sessionId!));
    const head = fx.headOf(w);
    // Its diff names the agent file: the role reads /Config/agents.
    const diff = await call(fx.as(w, agentWriter.bearer.token), 'GET', fx.changeRequestsPath(w, `/${cr}/diff`));
    expect([diff.status, ((diff.body.files ?? []) as Array<{ path: string }>).map((f) => f.path)]).toEqual([200, [AGENT_B]]);
    const expected_revision = (row!.metadata as { held_change: { revision: number } }).held_change.revision;
    const merged = await call(fx.as(w, agentWriter.bearer.token), 'POST', fx.changeRequestsPath(w, `/${cr}/merge`), { expected_revision });
    expect([merged.status, merged.body.code ?? null]).toEqual([200, null]);
    expect(fx.headOf(w)).not.toBe(head);
  });
});

/** An agent file the member holds no grant of: `/Config/agents/c.yaml`, agent `c`. */
const AGENT_C = 'agents/c.yaml';
const agentC = (n: number) => `agents:\n  c:\n    description: Synthetic c v${n}.\n    tools: "*"\n    kortix_permissions: []\n    connectors: []\n    secrets: []\n`;

/** What a held change's record names: `requires` (tree paths, agents, skills, reads) and `detail`. */
const heldRecordOf = (body: Record<string, unknown>) => {
  const record = ((body.metadata ?? {}) as Record<string, unknown>).held_change as
    | { requires?: { paths?: Array<{ tree: string }>; agents?: string[]; skills?: string[]; reads?: string[] }; detail?: string | null }
    | undefined;
  return {
    paths: (record?.requires?.paths ?? []).map((p) => p.tree).sort(),
    agents: [...(record?.requires?.agents ?? [])].sort(),
    skills: [...(record?.requires?.skills ?? [])].sort(),
    reads: [...(record?.requires?.reads ?? [])].sort(),
    detail: record?.detail ?? null,
  };
};

describe('view mode: every change request answer names no path, agent or skill its reader may not read', () => {
  test('PATCH, request-changes, close and reopen as a person without project.file.read: no docs/open.md, agent c or skill notes, and no detail', async () => {
    await setMetadata(VIEW);
    await skillsGrant(false);
    await classVersion(13);
    // A person who manages change requests (`project.gitops.push`, `project.review.act`) and reads no file, with a
    // grant of agent b alone. The built-in Member holds neither action.
    const reviewer = await fx.personWithout(w, ['project.file.read']);
    const { upsertResourceGrant } = await import('../iam');
    await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'agent', resourceId: 'b', principalType: 'member', principalId: reviewer.userId, grantedBy: w.owner });
    clearAuthorizeCaches();
    // A person who reads every file and writes none suggests docs/open.md (first: the detail names it), a new agent
    // file c, the notes skill and agent b, each with bytes the head does not hold (a file the change leaves as it is
    // is in no diff). The reviewer reads it as their own.
    const suggester = await fx.personWithout(w, ['project.file.write']);
    const files = { [DOC]: 'open v14\n', [AGENT_C]: agentC(14), [SKILL]: skill(14), [AGENT_B]: agentB(14) };
    const res = await call(suggester.bearer, 'POST', `/v1/workspaces/${w.projectId}/config/changes`, {
      files: Object.entries(files).map(([path, content]) => ({ path, content })), removes: [], base: fx.headOf(w), message: 'synthetic: a suggestion',
    });
    expect(res.status).toBe(202);
    const crId = (res.body.change_request as { cr_id: string }).cr_id;
    await db.update(changeRequests).set({ createdBy: reviewer.userId }).where(eq(changeRequests.crId, crId));

    // The stored record names each: the owner reads it whole. The skill by its path: the manifest declares no skill.
    const whole = await call(w, 'GET', fx.changeRequestsPath(w, `/${crId}`));
    expect(heldRecordOf(whole.body.change_request as Record<string, unknown>)).toEqual({
      paths: ['/Config/agents/b.yaml', '/Config/agents/c.yaml', '/Config/docs/open.md', '/Config/skills/notes/SKILL.md'],
      agents: ['b', 'c'],
      skills: [],
      reads: [],
      detail: 'Saving this change needs write on /Config/docs/open.md. Its author has read there.',
    });

    const as = reviewer.bearer;
    const path = (suffix = '') => fx.changeRequestsPath(w, `/${crId}${suffix}`);
    const diffNames = async (cr: string) => {
      const diff = await call(as, 'GET', fx.changeRequestsPath(w, `/${cr}/diff`));
      return [diff.status, ((diff.body.files ?? []) as Array<{ path: string }>).map((f) => f.path)];
    };
    // The reviewer's diff names what the answers below name: agent b alone.
    expect(await diffNames(crId)).toEqual([200, [AGENT_B]]);
    // A suggestion of agent b alone, from a person who writes no agent: the reviewer's diff names it.
    const agentSuggester = await fx.personWithout(w, ['project.file.write', 'project.agent.write']);
    const own = await call(agentSuggester.bearer, 'POST', `/v1/workspaces/${w.projectId}/config/changes`, {
      files: [{ path: AGENT_B, content: agentB(15) }], removes: [], base: fx.headOf(w), message: 'synthetic: an agent suggestion',
    });
    expect(own.status).toBe(202);
    const ownCr = (own.body.change_request as { cr_id: string }).cr_id;
    await db.update(changeRequests).set({ createdBy: reviewer.userId }).where(eq(changeRequests.crId, ownCr));
    expect(await diffNames(ownCr)).toEqual([200, [AGENT_B]]);
    // The reviewer may not accept the suggestion: the refusal names no requirement they may not read.
    const revision = (whole.body.change_request as { metadata: { held_change: { revision: number } } }).metadata.held_change.revision;
    const refusedMerge = await call(as, 'POST', path('/merge'), { expected_revision: revision });
    expect([refusedMerge.status, ['docs/open.md', 'c.yaml', 'notes'].filter((name) => JSON.stringify(refusedMerge.body).includes(name))]).toEqual([403, []]);
    const patched = await call(as, 'PATCH', path(), { title: 'Synthetic edited title' });
    const requested = await call(as, 'POST', path('/request-changes'), { feedback: 'Synthetic feedback.' });
    // An empty JSON object, as the SDK and the CLI send it: the close route reads an optional dismissal from the body.
    const closed = await call(as, 'POST', path('/close'), {});
    // A held change never reopens (its held files were deleted at close): a request on a branch with the same record does.
    const reopenRefused = await call(as, 'POST', path('/reopen'));
    await db.update(changeRequests).set({ headRef: 'change' }).where(eq(changeRequests.crId, crId));
    const reopened = await call(as, 'POST', path('/reopen'));
    const answers = {
      patch: [patched.status, patched.body],
      'request-changes': [requested.status, requested.body.change_request as Record<string, unknown>],
      close: [closed.status, closed.body],
      reopen: [reopened.status, reopened.body],
    } as const;
    expect([reopenRefused.status, reopenRefused.body.code]).toEqual([409, 'CR_HELD_REOPEN_REFUSED']);
    for (const [route, [status, body]] of Object.entries(answers)) {
      const record = heldRecordOf(body);
      const text = JSON.stringify(body.metadata ?? {});
      // Agent b stays (the reviewer reads it); docs/open.md, agent c and skill notes are absent, and the detail with them.
      expect([route, status, record]).toEqual([route, 200, { paths: ['/Config/agents/b.yaml'], agents: ['b'], skills: [], reads: [], detail: null }]);
      expect([route, ['docs/open.md', 'c.yaml', 'notes'].filter((name) => text.includes(name))]).toEqual([route, []]);
    }
  });
});

describe('a merge preview names no conflict on a file of an agent IAM closes to its reader', () => {
  test('agents/b.yaml and agents/c.yaml conflict: a member with a grant on agent b alone sees the files its diff names (b in view mode); the owner sees both', async () => {
    const { upsertResourceGrant } = await import('../iam');
    await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'agent', resourceId: 'b', principalType: 'member', principalId: member.userId, grantedBy: w.owner });
    clearAuthorizeCaches();
    const [{ next }] = (await db.execute(sql`select coalesce(max(number), 0) + 1 as next from kortix.change_requests where project_id = ${w.projectId}`)) as unknown as Array<{ next: number }>;
    const [cr] = await db
      .insert(changeRequests)
      .values({ accountId: w.accountId, projectId: w.projectId, number: Number(next), title: 'Synthetic agents', baseRef: 'agentsTheirs', headRef: 'agentsOurs', createdBy: member.userId })
      .returning({ crId: changeRequests.crId });
    /** The preview's conflicts and the diff's files as `token`, each `[status, sorted paths]`. */
    const readsAs = async (token: string) => {
      const [preview, diff] = await Promise.all([
        call(fx.as(w, token), 'GET', fx.changeRequestsPath(w, `/${cr!.crId}/merge-preview`)),
        call(fx.as(w, token), 'GET', fx.changeRequestsPath(w, `/${cr!.crId}/diff`)),
      ]);
      return {
        conflicts: [preview.status, Array.isArray(preview.body.conflicts) ? [...(preview.body.conflicts as string[])].sort() : null],
        diff: [diff.status, ((diff.body.files ?? []) as Array<{ path: string }>).map((f) => f.path).sort()],
      };
    };
    const both = ['agents/b.yaml', 'agents/c.yaml'];
    // View mode: IAM closes agent c to the member, by name. The preview names what the diff names: b.
    await setMetadata(VIEW);
    expect(await readsAs(member.token)).toEqual({ conflicts: [200, ['agents/b.yaml']], diff: [200, ['agents/b.yaml']] });
    expect(await readsAs(w.token)).toEqual({ conflicts: [200, both], diff: [200, both] });
    // Flag off: the scope hides an agent the manifest declares, and kortix.yaml declares neither b nor c. The preview
    // still names what the diff names.
    await setMetadata(OFF);
    expect(await readsAs(member.token)).toEqual({ conflicts: [200, both], diff: [200, both] });
    expect(await readsAs(w.token)).toEqual({ conflicts: [200, both], diff: [200, both] });
  });
});

/** A git change request of `headRef` into `baseRef` that `createdBy` opened. Its id. */
async function gitRequest(baseRef: string, headRef: string, createdBy: string, title: string): Promise<string> {
  const [{ next }] = (await db.execute(sql`select coalesce(max(number), 0) + 1 as next from kortix.change_requests where project_id = ${w.projectId}`)) as unknown as Array<{ next: number }>;
  const [cr] = await db
    .insert(changeRequests)
    .values({ accountId: w.accountId, projectId: w.projectId, number: Number(next), title, baseRef, headRef, createdBy })
    .returning({ crId: changeRequests.crId });
  return cr!.crId;
}

describe('view mode: a merge refusal names no path its caller may not read', () => {
  test('a conflict and a volume-served refusal name agents/b.yaml alone to a person with a grant on agent b, and count agents/c.yaml; the owner and the flag off get both', async () => {
    // A person who merges change requests (`project.gitops.merge`) and reads no file, with a grant of agent b alone.
    const merger = await fx.personWithout(w, ['project.file.read']);
    const { upsertResourceGrant } = await import('../iam');
    await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'agent', resourceId: 'b', principalType: 'member', principalId: merger.userId, grantedBy: w.owner });
    // The same role with no agent grant: IAM closes both agents to them.
    const blind = await fx.personWithout(w, ['project.file.read']);
    clearAuthorizeCaches();
    // `agentsOurs` into `agentsTheirs`: each adds agents/b.yaml and agents/c.yaml another way, so both conflict.
    const conflicting = await gitRequest('agentsTheirs', 'agentsOurs', merger.userId, 'Synthetic conflicting agents');
    // `agentsOurs` into `main`, the default branch the config volume serves: it refuses both config paths.
    const served = await gitRequest('main', 'agentsOurs', merger.userId, 'Synthetic served agents');
    /** The merge's answer as `bearer`: status, code, the paths it names (sorted), the count it hides, and the whole body. */
    const mergeAs = async (bearer: Parameters<typeof call>[0], crId: string) => {
      const res = await call(bearer, 'POST', fx.changeRequestsPath(w, `/${crId}/merge`), {});
      const named = (res.body.conflicts ?? res.body.paths ?? null) as string[] | null;
      return { answer: [res.status, res.body.code, named ? [...named].sort() : null, res.body.hidden_count ?? null], text: JSON.stringify(res.body) };
    };
    const both = ['agents/b.yaml', 'agents/c.yaml'];

    // View mode: IAM closes agent c to the merger, by name. Each refusal names agents/b.yaml and counts agents/c.yaml.
    await setMetadata(VIEW);
    for (const [crId, code] of [[conflicting, 'MERGE_CONFLICT'], [served, 'served_from_config_volume']] as const) {
      const member = await mergeAs(merger.bearer, crId);
      expect([code, member.answer, member.text.includes('agents/c.yaml')]).toEqual([code, [409, code, ['agents/b.yaml'], 1], false]);
      expect([code, (await mergeAs(w, crId)).answer]).toEqual([code, [409, code, both, null]]);
      // Every path hidden: a count, and no name.
      await db.update(changeRequests).set({ createdBy: blind.userId }).where(eq(changeRequests.crId, crId));
      const none = await mergeAs(blind.bearer, crId);
      expect([code, none.answer, none.text.includes('agents/')]).toEqual([code, [409, code, [], 2], false]);
      await db.update(changeRequests).set({ createdBy: merger.userId }).where(eq(changeRequests.crId, crId));
    }
    // Flag off: the answers of today, for both.
    await setMetadata(OFF);
    for (const [crId, code] of [[conflicting, 'MERGE_CONFLICT'], [served, 'served_from_config_volume']] as const) {
      expect([code, (await mergeAs(merger.bearer, crId)).answer]).toEqual([code, [409, code, both, null]]);
      expect([code, (await mergeAs(w, crId)).answer]).toEqual([code, [409, code, both, null]]);
    }
  });
});

describe('view mode: a held change\'s detail is null for a reader without project.file.read', () => {
  test('a session\'s held change of agents/b.yaml whose detail quotes agent c: null for a person with a grant on agent b, as stored for the owner', async () => {
    await setMetadata(VIEW);
    const reader = await fx.personWithout(w, ['project.file.read']);
    const { upsertResourceGrant } = await import('../iam');
    await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'agent', resourceId: 'b', principalType: 'member', principalId: reader.userId, grantedBy: w.owner });
    clearAuthorizeCaches();
    const cr = await hold(w, w.owner, { [AGENT_B]: agentB(17) });
    // The sentence the level check stores for a prompt file two agents share (config-source/apply-change.ts
    // `levelRefusal`): it names a path the reader reads and quotes an agent they may not use. A session's held change
    // stores no `requires`.
    const detail = 'Saving this change needs write on /Config/agents/b.yaml. Its author has read there. Agent "worker" does not hold every grant of agent "c".';
    const [row] = await db
      .update(changeRequests)
      .set({ createdBy: reader.userId, metadata: sql`jsonb_set(${changeRequests.metadata}, '{held_change,detail}', ${JSON.stringify(detail)}::jsonb)` })
      .where(eq(changeRequests.crId, cr))
      .returning({ sessionId: changeRequests.originSessionId });
    await db.update(projectSessions).set({ createdBy: reader.userId }).where(eq(projectSessions.sessionId, row!.sessionId!));
    const readAsBearer = async (bearer: Parameters<typeof call>[0]) => {
      const res = await call(bearer, 'GET', fx.changeRequestsPath(w, `/${cr}`));
      return [res.status, heldRecordOf(res.body.change_request as Record<string, unknown>).detail, JSON.stringify(res.body).includes('agent \\"c\\"')];
    };
    expect(await readAsBearer(reader.bearer)).toEqual([200, null, false]);
    expect(await readAsBearer(w)).toEqual([200, detail, true]);
  });
});

describe('view mode: a suggestion\'s merge refusal names no requirement its caller may not read', () => {
  test('a suggestion of docs/open.md, merged by the project member who opened it: 403, and no path named', async () => {
    await setMetadata(VIEW);
    await skillsGrant(false);
    const suggester = await fx.personWithout(w, ['project.file.write']);
    const res = await call(suggester.bearer, 'POST', `/v1/workspaces/${w.projectId}/config/changes`, {
      files: [{ path: DOC, content: 'open v18\n' }], removes: [], base: fx.headOf(w), message: 'synthetic: a suggestion of a file the member may not read',
    });
    expect(res.status).toBe(202);
    const crId = (res.body.change_request as { cr_id: string }).cr_id;
    const [row] = await db.update(changeRequests).set({ createdBy: member.userId }).where(eq(changeRequests.crId, crId)).returning({ metadata: changeRequests.metadata });
    const revision = (row!.metadata as { held_change: { revision: number } }).held_change.revision;
    // The built-in Member reads the request they opened, holds no write and may not read docs/open.md.
    const merged = await call(fx.as(w, member.token), 'POST', fx.changeRequestsPath(w, `/${crId}/merge`), { expected_revision: revision });
    expect([merged.status, JSON.stringify(merged.body).includes('docs/open.md')]).toEqual([403, false]);
    // The owner reads the same refusal's requirement by name when they lack it: no owner lacks one, so the merge saves.
    const owner = await call(w, 'POST', fx.changeRequestsPath(w, `/${crId}/merge`), { expected_revision: revision });
    expect(owner.status).toBe(200);
  });
});
