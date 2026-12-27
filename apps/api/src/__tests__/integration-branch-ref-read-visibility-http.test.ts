/**
 * A route that reads a branch named by the caller reads only branches the
 * caller may open.
 *
 * A session branch is named by its session id. A caller who may not open that
 * session (`projectReadView(...).refsVisible`) gets, from each route that
 * reads a caller-named ref, exactly the answer for a ref that does not exist:
 *
 * - the six file reads (`GET /files`, `/files/content`, `/files/raw`,
 *   `/files/archive`, `/files/search`, `/files/history`): same status,
 *   content type, `X-Kortix-Repo-Status` and body, the asked ref aside;
 * - the eval reads (`GET /evals`, `GET /evals/tasks`) and an eval job plan
 *   (`POST /evals/jobs`): the 422 of a ref that does not resolve.
 *
 * A Manager outside a private channel gets, for a session branch in that
 * channel, git's own answer for a branch name that does not exist: an error
 * names the asked ref.
 *
 * A session whose branch is not pushed reads its base (`sessionReadRef`).
 * The check runs on that base too: a base the caller may not open gets the
 * same answers, and `GET /commits` and `GET /version-diff` answer 404, as for
 * a ref the caller may not open. Every member reads the default branch, so
 * `PATCH` refuses, for every caller, a `default_branch` that is a session
 * branch (any name with a UUID in it) or a commit id: 400
 * `DEFAULT_BRANCH_INVALID`, and so does a name git reads as another ref
 * (`refs/heads/main`, `heads/main`, `HEAD`, a tag, a remote).
 *
 * Session create refuses such a `base_ref` with 404 `BASE_REF_NOT_VISIBLE`
 * and writes no session. A base that does not exist creates a session whose
 * box cannot check it out, so the refusal does not copy that answer. A
 * UUID-named base that is no session gets the same refusal, so the answer
 * does not say whether the session exists.
 *
 * The caller is a person with a custom role: every Manager action but
 * `project.members.manage`, so it reads only its own work and the sessions
 * it may open. The hidden branch is a Manager's private session's.
 *
 * Real HTTP routes, real PostgreSQL, a real local git upstream.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { accountMembers, projectSessions, projectSpaceMembers, projectSpaces, projects, sessionSandboxes } from '@kortix/db';
import { eq, inArray, sql } from 'drizzle-orm';
import { config } from '../config';
import { clearAuthorizeCaches } from '../iam/authorize';
import { upsertResourceGrant } from '../iam/resource-grants';
import { app } from '../index';
import { db } from '../shared/db';
import { bustSpaceAccess } from '../shared/space-access';
import { MANIFEST, createAutomergeWorld, type AutomergeWorld, type MintedSession } from './helpers/automerge-world';
import { insertIntoView } from './helpers/compat-views';

let world: AutomergeWorld;
const WRITER = crypto.randomUUID();
const writerRole = crypto.randomUUID();
let writer = '';
let manager = '';
let hidden: MintedSession;
let own: MintedSession;
/** The commit the hidden branch points at. */
let hiddenSha = '';
const kortixUrl = config.KORTIX_URL;
/** Sessions the create route wrote, removed after. */
const created: string[] = [];

const project = () => `/v1/projects/${world.project.project_id}`;

interface Answer {
  status: number;
  contentType: string | null;
  repoStatus: string | null;
  body: string;
}

/** The answer to `GET <path with REF>` as `token`, with the ref in the body read as `<ref>`. */
async function answerFor(path: string, ref: string, token: string): Promise<Answer> {
  const res = await app.request(`${project()}${path.replace('REF', encodeURIComponent(ref))}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  let body: string;
  try {
    body = await res.text();
  } catch {
    // A zip stream that fails after its headers. HTTP carries no message after the headers: a client sees the
    // connection end, never the error text, so the text is not part of the answer.
    body = 'stream error';
  }
  return {
    status: res.status,
    contentType: res.headers.get('content-type'),
    repoStatus: res.headers.get('x-kortix-repo-status'),
    body: body.replaceAll(ref, '<ref>'),
  };
}

beforeAll(async () => {
  config.KORTIX_URL = 'https://api.example.test';
  world = await createAutomergeWorld('branch-ref-read');
  const accountId = world.project.account_id;
  const projectId = world.project.project_id;
  await db.execute(sql`
    insert into auth.users (id, email, instance_id, aud, role)
    values (${WRITER}::uuid, ${`branch-ref-read-${WRITER.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`);
  await insertIntoView(db, accountMembers, [{ userId: WRITER, accountId, accountRole: 'member', isSuperAdmin: false }]);
  await db.execute(sql`
    insert into kortix.roles (role_id, account_id, key, name, scope_type, is_system)
    values (${writerRole}, ${accountId}, ${`writer-${writerRole.slice(0, 8)}`}, 'Manager without members.manage', 'project', false)`);
  await db.execute(sql`
    insert into kortix.role_permissions (role_id, action)
    select ${writerRole}::uuid, rp.action from kortix.role_permissions rp
      join kortix.roles r on r.role_id = rp.role_id
     where r.account_id is null and r.key = 'manager' and rp.action <> 'project.members.manage'`);
  await db.execute(sql`
    insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
    values (${accountId}, 'user', ${WRITER}, ${writerRole}, 'project', ${projectId})`);
  // Session create starts a program agent (no model needed) the WRITER and the Manager hold a grant on.
  for (const principalId of [WRITER, world.MANAGER]) {
    await upsertResourceGrant({ accountId, projectId, resourceType: 'agent', resourceId: 'runner', principalType: 'member', principalId, grantedBy: world.OWNER });
  }
  await db
    .update(projects)
    .set({ metadata: sql`coalesce(${projects.metadata}, '{}'::jsonb) || '{"experimental":{"program_agents":true,"evals":true}}'::jsonb` })
    .where(eq(projects.projectId, projectId));
  world.providerPush('main', {
    'kortix.yaml': `${MANIFEST}  runner:\n    run: echo synthetic\n`,
    'evals/synthetic/synthetic-task/task.toml': 'version = "1.0"\n',
    'evals/synthetic/synthetic-task/instruction.md': 'Synthetic task.\n',
  });
  clearAuthorizeCaches();
  writer = await world.personToken(WRITER);
  manager = await world.personToken(world.MANAGER);
  hidden = await world.session('builder', world.MANAGER, { branchIsSessionId: true });
  own = await world.session('builder', WRITER, { branchIsSessionId: true });
  hiddenSha = world.providerPush(hidden.branch, { 'notes/hidden.md': 'hidden\n' });
  world.providerPush(own.branch, { 'notes/own.md': 'own\n' });
});

afterAll(async () => {
  config.KORTIX_URL = kortixUrl;
  if (created.length > 0) {
    await db.update(projectSessions).set({ metadata: { deletedAt: 'cleanup' } }).where(inArray(projectSessions.sessionId, created));
    await db.delete(sessionSandboxes).where(inArray(sessionSandboxes.sessionId, created));
    await db.delete(projectSessions).where(inArray(projectSessions.sessionId, created));
  }
  await db.execute(sql`delete from kortix.role_assignments where role_id = ${writerRole}::uuid`);
  await db.execute(sql`delete from kortix.role_permissions where role_id = ${writerRole}::uuid`);
  await db.execute(sql`delete from kortix.roles where role_id = ${writerRole}::uuid`);
  await world.remove();
  await db.execute(sql`delete from auth.users where id = ${WRITER}::uuid`);
});

/** A branch name with no UUID in it that no repository holds: every route reads it as asked. */
const missingBranchName = () => `no-such-branch-${crypto.randomUUID().slice(0, 8)}`;

const FILE_READS: Array<[string, string]> = [
  ['GET /files (one folder level)', '/files?ref=REF&path=notes&depth=1'],
  ['GET /files (recursive)', '/files?ref=REF&path=notes'],
  ['GET /files/content', '/files/content?ref=REF&path=notes/hidden.md'],
  ['GET /files/raw', '/files/raw?ref=REF&path=notes/hidden.md'],
  ['GET /files/archive', '/files/archive?ref=REF&path=notes'],
  ['GET /files/search', '/files/search?ref=REF&q=hidden'],
  ['GET /files/history', '/files/history?ref=REF&path=notes/hidden.md'],
];

describe('the file reads answer a branch the caller may not open as a branch that does not exist', () => {
  test('the precondition: the Manager reads the hidden branch, the WRITER reads its own', async () => {
    const shown = await answerFor('/files/content?ref=REF&path=notes/hidden.md', hidden.branch, manager);
    expect(shown.status, shown.body).toBe(200);
    expect(JSON.parse(shown.body).content).toBe('hidden\n');
    const mine = await answerFor('/files/content?ref=REF&path=notes/own.md', own.branch, writer);
    expect(mine.status, mine.body).toBe(200);
    expect(JSON.parse(mine.body).content).toBe('own\n');
  });

  for (const [name, path] of FILE_READS) {
    test(`${name}: the answer for a branch that does not exist`, async () => {
      const refused = await answerFor(path, hidden.branch, writer);
      expect(refused.body).not.toContain('hidden\n');
      // A UUID-named branch no repository holds: the same shape of name.
      const absent = await answerFor(path, crypto.randomUUID(), writer);
      expect(refused).toEqual(absent);
      // A name with no UUID in it reads as asked: git's own answer for a branch that does not exist.
      expect(refused).toEqual(await answerFor(path, missingBranchName(), writer));
      // The Manager's read of the same route differs: the branch is there.
      expect(await answerFor(path, hidden.branch, manager)).not.toEqual(absent);
    });
  }
});

describe('a session whose branch is not pushed reads its base only when the caller may open that base', () => {
  // The WRITER's own sessions, never pushed: each reads the base its row names.
  let onHidden: MintedSession;
  let onOwn: MintedSession;
  beforeAll(async () => {
    onHidden = await world.session('builder', WRITER, { branchIsSessionId: true });
    onOwn = await world.session('builder', WRITER, { branchIsSessionId: true });
    await db.update(projectSessions).set({ baseRef: hidden.branch }).where(eq(projectSessions.sessionId, onHidden.sessionId));
    await db.update(projectSessions).set({ baseRef: own.branch }).where(eq(projectSessions.sessionId, onOwn.sessionId));
  });

  test('the precondition: on a base the WRITER may open, the session reads that base', async () => {
    const shown = await answerFor('/files/content?ref=REF&path=notes/own.md', onOwn.branch, writer);
    expect(shown.status, shown.body).toBe(200);
    expect(JSON.parse(shown.body).content).toBe('own\n');
  });

  for (const [name, path] of FILE_READS) {
    test(`${name}: a base the WRITER may not open reads as a branch that does not exist`, async () => {
      const refused = await answerFor(path, onHidden.branch, writer);
      expect(refused.body).not.toContain('hidden\n');
      expect(refused).toEqual(await answerFor(path, crypto.randomUUID(), writer));
      expect(refused).toEqual(await answerFor(path, missingBranchName(), writer));
    });
  }

  for (const [name, path] of [['GET /commits', '/commits?ref=REF'], ['GET /version-diff', '/version-diff?from=REF&into=main']] as const) {
    test(`${name}: 404 on a base the WRITER may not open, as on that branch itself; 200 on a base it may open`, async () => {
      const refused = await answerFor(path, onHidden.branch, writer);
      expect(refused.status, refused.body).toBe(404);
      expect(refused).toEqual(await answerFor(path, hidden.branch, writer));
      const read = await answerFor(path, onOwn.branch, writer);
      expect(read.status, read.body).toBe(200);
    });
  }
});

describe("a Manager outside a private channel reads a session branch in that channel as a branch that does not exist", () => {
  // The Manager's agent and skill scope does not apply, so an error names the ref git read: it must name the asked ref.
  let channelled: MintedSession;
  let owner = '';
  beforeAll(async () => {
    owner = await world.personToken(world.OWNER);
    channelled = await world.session('builder', world.OWNER, { branchIsSessionId: true });
    world.providerPush(channelled.branch, { 'notes/hidden.md': 'channelled\n' });
    const [channel] = await db
      .insert(projectSpaces)
      .values({
        accountId: world.project.account_id,
        projectId: world.project.project_id,
        kind: 'channel',
        slug: 'branch-ref-read-private',
        name: 'Private channel',
        visibility: 'private',
        createdBy: world.OWNER,
      })
      .returning({ spaceId: projectSpaces.spaceId });
    await db.insert(projectSpaceMembers).values({ spaceId: channel!.spaceId, userId: world.OWNER, addedBy: world.OWNER });
    await db.update(projectSessions).set({ spaceId: channel!.spaceId }).where(eq(projectSessions.sessionId, channelled.sessionId));
    bustSpaceAccess(world.project.project_id);
  });

  for (const [name, path] of FILE_READS) {
    test(`${name}: the Manager gets git's answer for a branch that does not exist; the owner, in the channel, reads it`, async () => {
      const refused = await answerFor(path, channelled.branch, manager);
      expect(refused.body).not.toContain('channelled\n');
      expect(refused).toEqual(await answerFor(path, missingBranchName(), manager));
      expect(await answerFor(path, channelled.branch, owner)).not.toEqual(refused);
    });
  }
});

describe('PATCH default_branch takes a branch name: never a session branch, never a commit id', () => {
  const patch = async (token: string, defaultBranch: string, route = project()) => {
    const res = await app.request(route, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ default_branch: defaultBranch }),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const defaultBranch = async () =>
    (await db.select({ branch: projects.defaultBranch }).from(projects).where(eq(projects.projectId, world.project.project_id)))[0]?.branch;
  const REFUSED = {
    status: 400,
    body: {
      error: 'default_branch must name a branch by its name: a session branch, a commit id, HEAD or a full ref name (refs/, heads/, tags/, remotes/) cannot be the default branch.',
      code: 'DEFAULT_BRANCH_INVALID',
    },
  };

  test('a session branch, whoever may open it, and a UUID that is no session: the same 400, and the default branch stays', async () => {
    expect(await patch(writer, hidden.branch)).toEqual(REFUSED);
    // The WRITER and the Manager may open these, and are refused all the same: every member reads the default branch.
    expect(await patch(writer, own.branch)).toEqual(REFUSED);
    expect(await patch(manager, own.branch)).toEqual(REFUSED);
    expect(await patch(manager, hidden.branch)).toEqual(REFUSED);
    expect(await patch(manager, `kortix/${hidden.branch}`)).toEqual(REFUSED);
    expect(await patch(writer, crypto.randomUUID())).toEqual(REFUSED);
    expect(await patch(manager, hidden.branch, `/v1/workspaces/${world.project.project_id}`)).toEqual(REFUSED);
    expect(await defaultBranch()).toBe('main');
  });

  test('a commit id, full, short or in capitals: the same 400, and the default branch stays', async () => {
    expect(hiddenSha).toMatch(/^[0-9a-f]{40}$/);
    expect(await patch(manager, hiddenSha)).toEqual(REFUSED);
    expect(await patch(manager, hiddenSha.slice(0, 7))).toEqual(REFUSED);
    expect(await patch(manager, hiddenSha.slice(0, 12).toUpperCase())).toEqual(REFUSED);
    expect(await patch(manager, hiddenSha, `/v1/workspaces/${world.project.project_id}`)).toEqual(REFUSED);
    expect(await defaultBranch()).toBe('main');
  });

  test('a name git reads as another ref (refs/heads/main, heads/main, HEAD, origin/HEAD, a tag, a remote): the same 400, and the default branch stays', async () => {
    // Each is a second name for a branch or a tag: a save that names the branch plainly would not match it, and skip
    // the checks the default branch takes.
    for (const alias of ['refs/heads/main', 'heads/main', 'HEAD', 'origin/HEAD', 'refs/tags/v1', 'tags/v1', 'remotes/origin/main']) {
      expect([alias, await patch(manager, alias)]).toEqual([alias, REFUSED]);
    }
    expect(await patch(manager, 'refs/heads/main', `/v1/workspaces/${world.project.project_id}`)).toEqual(REFUSED);
    expect(await defaultBranch()).toBe('main');
  });

  test('a branch name: 200, then back to main', async () => {
    // The owner: another default branch makes another manifest the served one, and its grants are compared with the
    // writer's own (project-detail.ts, the root switch); the WRITER lacks some of the agents' permissions.
    const owner = await world.personToken(world.OWNER);
    const moved = await patch(owner, 'release/next-2026');
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    expect(await defaultBranch()).toBe('release/next-2026');
    expect((await patch(owner, 'main')).status).toBe(200);
    expect(await defaultBranch()).toBe('main');
  });
});

describe('the eval reads answer a branch the caller may not open as a ref that does not resolve', () => {
  // The flag is available only where Files storage (Platinum) is configured. No eval route here reaches Platinum.
  const platinumKey = config.PLATINUM_API_KEY;
  beforeAll(() => {
    config.PLATINUM_API_KEY = 'synthetic-eval-flag-only';
  });
  afterAll(() => {
    config.PLATINUM_API_KEY = platinumKey;
  });
  const EVAL_READS: Array<[string, (ref: string, token: string) => Promise<Answer>]> = [
    ['GET /evals', (ref, token) => answerFor('/evals?ref=REF', ref, token)],
    ['GET /evals/tasks', (ref, token) => answerFor('/evals/tasks?path=evals/synthetic&ref=REF', ref, token)],
    [
      'POST /evals/jobs (dry run)',
      async (ref, token) => {
        const res = await world.post(`${project()}/evals/jobs`, token, { suite: 'synthetic', ref, dry_run: true });
        return { status: res.status, contentType: res.headers.get('content-type'), repoStatus: null, body: (await res.text()).replaceAll(ref, '<ref>') };
      },
    ],
  ];
  for (const [name, read] of EVAL_READS) {
    test(`${name}: 422 as for a ref that does not resolve`, async () => {
      const absent = await read(crypto.randomUUID(), writer);
      expect(absent.status, absent.body).toBe(422);
      expect(await read(hidden.branch, writer)).toEqual(absent);
      // The Manager reads past the ref check: a different answer.
      expect(await read(hidden.branch, manager)).not.toEqual(absent);
    });
  }
});

describe('session create refuses a base_ref the caller may not open', () => {
  const start = (token: string, baseRef: string) =>
    world.post(`${project()}/sessions`, token, { base_ref: baseRef, agent_name: 'runner' });
  const sessionsOn = async (baseRef: string) =>
    (await db.select({ sessionId: projectSessions.sessionId }).from(projectSessions).where(eq(projectSessions.baseRef, baseRef)))
      .map((row) => row.sessionId)
      .sort();

  test('a hidden branch: 404 BASE_REF_NOT_VISIBLE, no session written; a UUID that is no session: the same answer', async () => {
    // Other cases start sessions on that base by a direct row write; the refused create adds none.
    const before = await sessionsOn(hidden.branch);
    const refused = await start(writer, hidden.branch);
    const refusedBody = await refused.json();
    expect(refused.status, JSON.stringify(refusedBody)).toBe(404);
    expect(refusedBody).toEqual({ error: 'base_ref names a branch you may not open.', code: 'BASE_REF_NOT_VISIBLE' });
    expect(await sessionsOn(hidden.branch)).toEqual(before);
    const unknown = await start(writer, crypto.randomUUID());
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual(refusedBody);
  });

  test('a branch the caller may open: 201 on it', async () => {
    for (const [token, baseRef] of [[writer, own.branch], [writer, 'main'], [manager, hidden.branch]] as const) {
      const res = await start(token, baseRef);
      const body = (await res.json()) as { session_id?: string; base_ref?: string };
      expect(res.status, JSON.stringify(body)).toBe(201);
      created.push(body.session_id!);
      expect(body.base_ref).toBe(baseRef);
    }
  });
});
