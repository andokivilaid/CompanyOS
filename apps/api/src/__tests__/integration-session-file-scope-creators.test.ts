/**
 * Integration test (real local DB): every session creator gets one file scope
 * rule (Drive-style Access Plan A5.5, decision AD25). The shared create
 * (`projects/session-lifecycle` `createSession`, which every creator calls)
 * resolves it, so:
 *
 *   (a) a chat narrowed to some of its person's files starts a goal: the
 *       goal's owner, verifier and successor sessions see at most the chat's
 *       files, also when the reconciler finishes the owner create later;
 *   (b) a session's own child (`callerSessionId`: what the sessions route
 *       passes for a session credential) sees at most its parent's files;
 *   (c) a session with no calling session (a scheduled trigger run, a goal a
 *       person made) gets the person's saved default for the agent;
 *   (d) a goal's own folder (`Goals/<slug>`) stays in reach of that goal's
 *       sessions, like Memory, and of no other session (AD25 clarification);
 *   (e) a create made inside a request of a session's own credential, or
 *       caused by an event a session emitted, is cut to that session's files
 *       whatever its creator passes: the trigger replay route, a creator that
 *       names no calling session, a trigger run with no request (the drain);
 *   (f) a mount plan that mounts no folder carries no copies of picked files;
 *   (g) a person's create that chooses nothing, with no saved default, sees
 *       none of their files (AD84); My Kortix and "All" see the whole folder.
 *
 * Only `createProjectSession` (the box create) and the storage calls
 * (`drives/volumes`) are stubbed: the first records what it was asked and
 * writes the session row. The goal service, the lifecycle create, the trigger
 * fire, the Files routes and their authorization, the mount plan and every
 * query are real.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { accountMembers, accounts, projectGoals, projectSessions, projectTriggerExecutions, projects, sessionLifecycleCommands, sessionSandboxes } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import * as realVolumes from '../drives/volumes';
import * as realTriggerEntry from '../projects/trigger-entry';
import { insertIntoView } from './helpers/compat-views';

const { config } = await import('../config');
(config as { PLATINUM_API_KEY?: string }).PLATINUM_API_KEY ||= 'test-key';
const { db } = await import('../shared/db');

interface Created {
  sessionId: string;
  metadata: Record<string, unknown>;
  body: Record<string, unknown>;
  callerSessionId: string | null;
}
/** Every box create the shared layer asked for, in order. */
const created: Created[] = [];
/** The next N box creates fail (a provider outage). */
let failCreates = 0;

const realSessions = await import('../projects/lib/sessions');
mock.module('../projects/lib/sessions', () => ({
  ...realSessions,
  createProjectSession: async (input: {
    project: { projectId: string; accountId: string };
    userId: string;
    body: Record<string, unknown>;
    metadata?: Record<string, unknown>;
    callerSessionId?: string | null;
  }) => {
    if (failCreates > 0) {
      failCreates -= 1;
      return { error: { status: 503, body: { error: 'stubbed: the box did not start' } } };
    }
    const sessionId = typeof input.body.session_id === 'string' ? input.body.session_id : crypto.randomUUID();
    const metadata = { ...(input.metadata ?? {}) };
    created.push({ sessionId, metadata, body: { ...input.body }, callerSessionId: input.callerSessionId ?? null });
    const [row] = await db
      .insert(projectSessions)
      .values({
        sessionId,
        accountId: input.project.accountId,
        projectId: input.project.projectId,
        branchName: sessionId,
        createdBy: input.userId,
        agentName: String(input.body.agent_name ?? 'kortix'),
        visibility: 'private',
        // Running, not queued: the stubbed boxes never hold the project at its provisioning limit.
        status: 'running',
        metadata,
      })
      .returning();
    return { row };
  },
}));

// Storage: a path ending in `.md` is a file, anything else a folder; reads and writes succeed.
mock.module('../drives/volumes', () => ({
  ...realVolumes,
  driveStorageAvailable: () => true,
  openDriveVolume: async (name: string) => ({ name, id: 'vol', head_commit_id: null }),
  getDriveVolume: async (name: string) => ({ name, id: 'vol', head_commit_id: 'c0' }),
  sandboxMountLimit: async () => 8,
  writeVolumeFile: async (_v: string, path: string, body: Uint8Array) => ({ path, size: body.byteLength }),
  readVolumeFile: async (_v: string, path: string) => new Response(`content of ${path}`, { status: 200 }),
  listVolumeFilesPage: async () => ({ entries: [], next_cursor: null }),
  statVolumeFile: async (_v: string, path: string) => ({ path, type: path.endsWith('.md') ? 'file' : 'dir', size: 0, mtime: 1 }),
  removeVolumeFile: async () => {},
}));

/** The trigger the routes find by its slug (the workspace has no kortix.yaml here); null: the real lookup. */
let foundTrigger: Record<string, unknown> | null = null;
mock.module('../projects/trigger-entry', () => ({
  ...realTriggerEntry,
  findProjectTriggerBySlug: async (...args: Parameters<typeof realTriggerEntry.findProjectTriggerBySlug>) =>
    foundTrigger ? (foundTrigger as never) : realTriggerEntry.findProjectTriggerBySlug(...args),
}));

const { __setManagedLineupForTest } = await import('../llm-gateway/models/managed-models');
const { TEST_MANAGED_LINEUP } = await import('./fixtures/managed-lineup');
__setManagedLineupForTest(TEST_MANAGED_LINEUP);
const { setVolumeOpsForTests } = await import('../memory/volume-ops');
const { FakeVolume } = await import('./helpers/memory-fake-volume');
const { ensurePersonalFolder, ensureProjectDrive, openVolumeFor, planSessionDrives, sessionVolumeMounts, withoutDriveMounts } = await import('../drives/service');
const { runWithContext, setContextField } = await import('../lib/request-context');
const gitAuth = await import('../projects/lib/git');
const agentAccess = await import('../projects/lib/agent-access');
const { fireTriggerNow } = await import('../projects/lib/trigger-fire-now');
const { app } = await import('../index');
const { createAccountToken } = await import('../repositories/account-tokens');
const { clearAuthorizeCaches } = await import('../iam/authorize');
const { writeAgentFileDefault } = await import('../drives/own-file-defaults');
const { fileScopeMetadata } = await import('../drives/own-files');
const { setGoalEffectsForTests } = await import('../projects/goals/effects');
const goals = await import('../projects/goals/service');
const { runGoalReconcilerTick } = await import('../projects/goals/reconcile');
const { getGoal } = await import('../projects/goals/store');
const { createSession } = await import('../projects/session-lifecycle');
const { fireGitTrigger } = await import('../projects/lib/trigger-fire');
type GoalActor = import('../projects/goals/rules').GoalActor;
type ProjectRow = import('../projects/lib/serializers').ProjectRow;

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const ANA = crypto.randomUUID();
/** Ana's chat, narrowed to `a.md` of her folder. */
const CHAT = crypto.randomUUID();
const volume = new FakeVolume();

let project: ProjectRow;
const ON = { experimental: { goals: true, reminders: true, volumes: true, config_volume: true, path_access: true } };
const OFF = { experimental: { goals: true, reminders: true, volumes: true, config_volume: true } };
const ana: GoalActor = { kind: 'user', userId: ANA, isAdmin: false };
const asSession = (sessionId: string): GoalActor => ({ kind: 'session', sessionId, userId: ANA });
const ctx = (actor: GoalActor, row: ProjectRow = project) => ({ project: row, actor });
const NARROWED = { paths: ['a.md'], from: 'parent' };
const DEFAULT = { paths: ['b.md'], from: 'default' };

function createdFor(sessionId: string | null | undefined): Created {
  const hit = created.find((c) => c.sessionId === sessionId);
  if (!hit) throw new Error(`no box create recorded for ${sessionId}`);
  return hit;
}

async function chatGoal(actor: GoalActor = asSession(CHAT), row: ProjectRow = project) {
  return goals.createGoal(ctx(actor, row), {
    goal_id: crypto.randomUUID(),
    brief: `Publish the synthetic report ${crypto.randomUUID().slice(0, 6)}\nFrom the chat.`,
    criteria: ['The report is published'],
    agent: 'kortix',
  });
}

let driveId = '';
/** Ana's own folder, `/Users/<handle>`. */
let own = '';
const tokens = new Map<string, string>();

/** A live sandbox row for the session and a credential bound to it. */
async function credential(sessionId: string): Promise<string> {
  const known = tokens.get(sessionId);
  if (known) return known;
  await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId: ACCOUNT, projectId: PROJECT, provider: 'platinum', externalId: `box-${sessionId.slice(0, 8)}`, status: 'active', config: {}, metadata: {} });
  const { secretKey } = await createAccountToken({ accountId: ACCOUNT, userId: ANA, projectId: PROJECT, sessionId, name: `scope-${sessionId.slice(0, 8)}` });
  tokens.set(sessionId, secretKey);
  return secretKey;
}

/** A write of `path` through the session's credential: its status. */
async function write(sessionId: string, path: string): Promise<number> {
  const res = await app.request(`/v1/drives/${driveId}/files/content?path=${encodeURIComponent(path)}`, { method: 'PUT', body: 'synthetic', headers: { Authorization: `Bearer ${await credential(sessionId)}` } });
  return res.status;
}

/** A read of `path` through the session's credential: its status. */
async function read(sessionId: string, path: string): Promise<number> {
  const res = await app.request(`/v1/drives/${driveId}/files/content?path=${encodeURIComponent(path)}`, { headers: { Authorization: `Bearer ${await credential(sessionId)}` } });
  return res.status;
}

/** The folders of Ana's drive the session's box mounts. */
async function mounted(sessionId: string): Promise<string[]> {
  const plan = await planSessionDrives({ accountId: ACCOUNT, projectId: PROJECT, sessionId, bootingUserId: ANA, agentName: 'kortix' });
  return plan.mounts.map((m) => m.path);
}

const inGoal = (goal: { slug: string }) => ({ ...NARROWED, goal_folder: `Goals/${goal.slug}` });

async function reconcileAll() {
  let cursor: string | null = null;
  do {
    cursor = (await runGoalReconcilerTick(cursor)).cursor;
  } while (cursor);
}

beforeAll(async () => {
  setVolumeOpsForTests(volume);
  await db.execute(sql`INSERT INTO auth.users (id, email, instance_id, aud, role, raw_user_meta_data) VALUES (${ANA}::uuid, ${`scope-ana-${ANA.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', ${JSON.stringify({ full_name: 'Ana Lima' })}::jsonb)`);
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'scope-creators' });
  await insertIntoView(db, accountMembers, { userId: ANA, accountId: ACCOUNT, accountRole: 'owner' });
  [project] = await db
    .insert(projects)
    .values({ projectId: PROJECT, accountId: ACCOUNT, name: 'scope-creators', repoUrl: 'https://example.test/scope.git', metadata: ON })
    .returning();
  clearAuthorizeCaches();
  const drive = await ensureProjectDrive(ACCOUNT, PROJECT);
  driveId = drive.driveId;
  await openVolumeFor(drive);
  own = await ensurePersonalFolder(drive, ANA);
  // The live session create stays; the prompt and the abort are recorded nowhere.
  setGoalEffectsForTests({ queuePrompt: async () => true, abortTurn: async () => {} });
  await writeAgentFileDefault(PROJECT, ANA, 'kortix', ['b.md']);
  await db.insert(projectSessions).values({
    sessionId: CHAT,
    accountId: ACCOUNT,
    projectId: PROJECT,
    branchName: CHAT,
    createdBy: ANA,
    agentName: 'kortix',
    visibility: 'private',
    metadata: { file_scope: fileScopeMetadata(['a.md'], 'session') },
  });
});

afterAll(async () => {
  setVolumeOpsForTests(null);
  setGoalEffectsForTests(null);
  await db.execute(sql`delete from kortix.account_tokens where account_id = ${ACCOUNT}`);
  await db.delete(projects).where(eq(projects.projectId, PROJECT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
  await db.execute(sql`DELETE FROM auth.users WHERE id = ${ANA}::uuid`);
});

beforeEach(() => {
  created.length = 0;
  failCreates = 0;
});

describe('(a) a goal a narrowed chat starts', () => {
  test("its owner session sees at most the chat's files, not the person's saved default, and is no child of the chat", async () => {
    const goal = await chatGoal();
    const owner = createdFor(goal.ownerSessionId);
    expect(owner.metadata.file_scope).toEqual(inGoal(goal));
    expect(owner.callerSessionId).toBeNull();
    expect(owner.body.file_scope).toBeUndefined();
  });

  test("its verifier, asked for by the owner session, sees at most the owner's files", async () => {
    const goal = await chatGoal();
    const owner = asSession(goal.ownerSessionId!);
    const active = await goals.activateGoal(ctx(owner), goal.goalId, { revision: goal.revision, reason: 'criteria are checkable' });
    volume.put(`${goal.folder}/evidence/report.md`, 'the report');
    const reported = await goals.reportProgress(ctx(owner), goal.goalId, {
      revision: active.revision,
      criteria: [{ id: 'c1', reported_met: true, evidence: 'evidence/report.md' }],
    });
    const verifying = await goals.requestVerification(ctx(owner), goal.goalId, { revision: reported.revision });
    const verifier = createdFor(verifying.verifierSessionId);
    expect(verifier.metadata.file_scope).toEqual(inGoal(goal));
    expect(verifier.callerSessionId).toBeNull();
  });

  test('its successor on a handover is the old owner’s child and sees at most its files', async () => {
    const goal = await chatGoal();
    const owner = asSession(goal.ownerSessionId!);
    const active = await goals.activateGoal(ctx(owner), goal.goalId, { revision: goal.revision, reason: 'criteria are checkable' });
    const handed = await goals.handoverGoal(ctx(owner), goal.goalId, { revision: active.revision, note: 'Synthetic handover note.' });
    const successor = createdFor(handed.ownerSessionId);
    expect(successor.metadata.file_scope).toEqual(inGoal(goal));
    expect(successor.callerSessionId).toBe(goal.ownerSessionId);
  });

  test('the reconciler finishes an owner create that failed and still cuts it to the chat’s files', async () => {
    failCreates = 1;
    const goal = await chatGoal();
    expect(goal.blockedReason).toBe('setup');
    expect(created.length).toBe(0);
    await db.update(projectGoals).set({ createdAt: new Date(Date.now() - 60_000) }).where(eq(projectGoals.goalId, goal.goalId));
    await reconcileAll();
    expect((await getGoal(PROJECT, goal.goalId))!.blockedReason).toBeNull();
    expect(createdFor(goal.ownerSessionId).metadata.file_scope).toEqual(inGoal(goal));
  });

  test('a goal the person makes, with no chat, gets her saved default for the agent', async () => {
    const goal = await chatGoal(ana);
    expect(createdFor(goal.ownerSessionId).metadata.file_scope).toEqual({ ...DEFAULT, goal_folder: `Goals/${goal.slug}` });
  });
});

describe('(b) a session’s own child', () => {
  const child = (body: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    createSession({
      source: 'ui',
      project,
      userId: ANA,
      requestingPrincipalType: 'human',
      body: { agent_name: 'kortix', ...body },
      inSession: true,
      callerSessionId: CHAT,
      ...extra,
    });

  test('a list that reaches past the parent is cut to it; null and nothing both give the parent’s files', async () => {
    const wider = await child({ file_scope: ['a.md', 'c.md'] });
    expect(wider.status).toBe('created');
    expect(createdFor(wider.sessionId).metadata.file_scope).toEqual({ paths: ['a.md'], from: 'session' });
    expect(createdFor(wider.sessionId).body.file_scope).toBeUndefined();
    const whole = await child({ file_scope: null });
    expect(createdFor(whole.sessionId).metadata.file_scope).toEqual(NARROWED);
    const none = await child({});
    expect(createdFor(none.sessionId).metadata.file_scope).toEqual(NARROWED);
  });

  test('a queued create stores the cut scope in its command, so the drain creates what was decided', async () => {
    const queued = await child({ file_scope: ['a.md', 'c.md'] }, { queuePolicy: 'always' });
    expect(queued.status).toBe('queued');
    const [row] = await db.select({ payload: sessionLifecycleCommands.payload }).from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.commandId, queued.commandId!));
    const payload = row!.payload as { body: Record<string, unknown>; metadata?: Record<string, unknown> };
    expect(payload.metadata?.file_scope).toEqual({ paths: ['a.md'], from: 'session' });
    expect(payload.body.file_scope).toBeUndefined();
    expect(created.length).toBe(0);
  });

  test('a path outside the folder → 400 invalid_file_scope, and no box create', async () => {
    const refused = await child({ file_scope: ['../other.md'] });
    expect(refused.status).toBe('failed');
    expect(refused.error).toMatchObject({ status: 400, body: { code: 'invalid_file_scope' } });
    expect(created.length).toBe(0);
  });
});

describe('a creator that names the calling session without making a child (chat post, build fix, eval)', () => {
  const asked = (fileScopeFromSessionId: string) =>
    createSession({
      source: 'system:chat-post',
      project,
      userId: ANA,
      requestingPrincipalType: 'human',
      body: { agent_name: 'kortix' },
      inSession: false,
      callerSessionId: null,
      fileScopeFromSessionId,
    } as Parameters<typeof createSession>[0]);

  test('sees at most that session’s files and gets no parent', async () => {
    const result = await asked(CHAT);
    const made = createdFor(result.sessionId);
    expect(made.metadata.file_scope).toEqual(NARROWED);
    expect(made.callerSessionId).toBeNull();
  });

  test('a calling session that no longer exists leaves only the memory folder', async () => {
    const result = await asked(crypto.randomUUID());
    expect(createdFor(result.sessionId).metadata.file_scope).toEqual({ paths: [], from: 'parent' });
  });
});

describe("(d) a goal's own folder", () => {
  test('the owner session reads and writes the goal folder and mounts it; c.md, the folder beside it and another goal stay 404', async () => {
    const goal = await chatGoal();
    const owner = goal.ownerSessionId!;
    expect(await write(owner, `${goal.folder}/notes.md`)).toBe(200);
    expect(await read(owner, `${goal.folder}/GOAL.md`)).toBe(200);
    expect(await write(owner, `${own}/a.md`)).toBe(200);
    expect(await write(owner, `${own}/c.md`)).toBe(404);
    expect(await write(owner, `${own}/Goals/another-goal/notes.md`)).toBe(404);
    expect(await mounted(owner)).toContain(goal.folder);
  });

  test('the verifier the owner asks for reads and writes the goal folder; c.md stays 404', async () => {
    const goal = await chatGoal();
    const owner = asSession(goal.ownerSessionId!);
    const active = await goals.activateGoal(ctx(owner), goal.goalId, { revision: goal.revision, reason: 'criteria are checkable' });
    volume.put(`${goal.folder}/evidence/report.md`, 'the report');
    const reported = await goals.reportProgress(ctx(owner), goal.goalId, {
      revision: active.revision,
      criteria: [{ id: 'c1', reported_met: true, evidence: 'evidence/report.md' }],
    });
    const verifier = (await goals.requestVerification(ctx(owner), goal.goalId, { revision: reported.revision })).verifierSessionId!;
    expect(await read(verifier, `${goal.folder}/evidence/report.md`)).toBe(200);
    expect(await write(verifier, `${goal.folder}/evidence/check.md`)).toBe(200);
    expect(await write(verifier, `${own}/c.md`)).toBe(404);
  });

  test('a session cut to the same chat that is no session of the goal never reaches the goal folder: the chat, its child, the owner’s child', async () => {
    const goal = await chatGoal();
    const child = (callerSessionId: string) =>
      createSession({ source: 'ui', project, userId: ANA, requestingPrincipalType: 'human', body: { agent_name: 'kortix' }, inSession: true, callerSessionId });
    const ofChat = (await child(CHAT)).sessionId!;
    const ofOwner = (await child(goal.ownerSessionId!)).sessionId!;
    expect(createdFor(ofChat).metadata.file_scope).toEqual(NARROWED);
    expect(createdFor(ofOwner).metadata.file_scope).toEqual(NARROWED);
    for (const session of [CHAT, ofChat, ofOwner]) {
      expect(await write(session, `${goal.folder}/notes.md`)).toBe(404);
      expect(await read(session, `${goal.folder}/GOAL.md`)).toBe(404);
      expect(await write(session, `${own}/a.md`)).toBe(200);
      expect(await mounted(session)).not.toContain(goal.folder);
    }
  });

  test('a creator cannot hand a session a goal folder through its metadata', async () => {
    const goal = await chatGoal();
    const result = await createSession({
      source: 'ui',
      project,
      userId: ANA,
      requestingPrincipalType: 'human',
      body: { agent_name: 'kortix' },
      metadata: { file_scope: { paths: ['a.md'], from: 'session', goal_folder: `Goals/${goal.slug}` } },
      inSession: true,
      callerSessionId: CHAT,
    });
    expect(createdFor(result.sessionId).metadata.file_scope).toEqual(NARROWED);
    expect(await write(result.sessionId!, `${goal.folder}/notes.md`)).toBe(404);
  });

  test("a narrowed chat's goal never takes over an existing Goals/ folder: it gets the next free slug, and its sessions get 404 in the old one", async () => {
    const tag = crypto.randomUUID().slice(0, 6).replace(/[^a-f]/g, 'x');
    const slug = `synthetic-folder-${tag}`;
    // Ana's own folder under Goals/ that no goal made: no goal row, no GOAL.md, a private file; and an empty one beside it.
    volume.put(`${own}/Goals/${slug}/secret.md`, 'private notes');
    await volume.createFolder({} as never, `${own}/Goals/${slug}-2`);
    const goal = await goals.createGoal(ctx(asSession(CHAT)), { goal_id: crypto.randomUUID(), brief: `Synthetic folder ${tag}\nFrom the chat.`, criteria: ['The folder is ready'], agent: 'kortix' });
    expect([goal.slug, goal.folder]).toEqual([`${slug}-3`, `${own}/Goals/${slug}-3`]);
    const owner = goal.ownerSessionId!;
    expect(createdFor(owner).metadata.file_scope).toEqual({ ...NARROWED, goal_folder: `Goals/${slug}-3` });
    expect(await read(owner, `${own}/Goals/${slug}/secret.md`)).toBe(404);
    expect(await write(owner, `${own}/Goals/${slug}-2/notes.md`)).toBe(404);
    expect(await write(owner, `${goal.folder}/notes.md`)).toBe(200);
    expect(volume.files.get(`${own}/Goals/${slug}/secret.md`)?.text).toBe('private notes');
  });

  test('a goal a person starts still takes an existing Goals/ folder no goal made, as before', async () => {
    const tag = crypto.randomUUID().slice(0, 6).replace(/[^a-f]/g, 'x');
    const slug = `synthetic-person-${tag}`;
    volume.put(`${own}/Goals/${slug}/brief-notes.md`, 'notes');
    const goal = await goals.createGoal(ctx(ana), { goal_id: crypto.randomUUID(), brief: `Synthetic person ${tag}\nFrom Ana.`, criteria: ['The folder is ready'], agent: 'kortix' });
    expect([goal.slug, goal.folder]).toEqual([slug, `${own}/Goals/${slug}`]);
  });
});

describe('(c) a session with no calling session', () => {
  test('a scheduled trigger run gets the saved default of the person it runs as', async () => {
    const result = await fireGitTrigger({
      spec: {
        slug: `scope-${crypto.randomUUID().slice(0, 6)}`,
        path: 'kortix.yaml#triggers.scope',
        name: 'Synthetic scope trigger',
        type: 'cron',
        agent: 'kortix',
        model: null,
        enabled: true,
        promptTemplate: 'Run it.',
        cron: '0 * * * * *',
        runAt: null,
        timezone: 'UTC',
        secretEnv: null,
        sessionMode: 'fresh',
        pinnedSessionId: null,
        sessionKey: null,
        filter: null,
      } as never,
      project,
      payload: {},
      renderedPrompt: 'Run it.',
      source: 'cron',
    });
    expect(result).toMatchObject({ status: 'fired' });
    expect(created.length).toBe(1);
    expect(created[0]!.metadata.file_scope).toEqual(DEFAULT);
  });
});

/** A cron trigger that runs the `kortix` agent in a fresh session. */
function cronSpec(slug: string) {
  return {
    slug,
    path: `kortix.yaml#triggers.${slug}`,
    name: 'Synthetic scope trigger',
    type: 'cron',
    agent: 'kortix',
    model: null,
    enabled: true,
    promptTemplate: 'Run it.',
    cron: '0 * * * * *',
    runAt: null,
    timezone: 'UTC',
    secretEnv: null,
    sessionMode: 'fresh',
    pinnedSessionId: null,
    sessionKey: null,
    filter: null,
  } as never;
}

/** `fn` inside a request whose credential the auth middleware bound as `authType` with `authSessionId` (middleware/auth-principal.ts). */
function inRequest<T>(authType: string, authSessionId: string, fn: () => Promise<T>): Promise<T> {
  return runWithContext('POST', '/v1/synthetic', async () => {
    setContextField('authType', authType);
    setContextField('authSessionId', authSessionId);
    return fn();
  });
}

describe("(e) a create made for a narrowed session's credential or event is cut, whatever its creator passes", () => {
  test("the trigger replay route, called with the narrowed chat's credential: the replay's session sees at most the chat's files and is no child of it", async () => {
    const slug = `replay-${crypto.randomUUID().slice(0, 6)}`;
    foundTrigger = cronSpec(slug) as never;
    // The workspace has no repository and no kortix.yaml: the route's git and agent reads are answered here.
    const git = spyOn(gitAuth, 'withProjectGitAuth').mockImplementation(async (row) => row as never);
    const may = spyOn(agentAccess, 'assertMayRunAgent').mockImplementation(async () => {});
    try {
      const [run] = await db
        .insert(projectTriggerExecutions)
        .values({ projectId: PROJECT, slug, scheduleRevision: 'synthetic', scheduledFor: new Date(), status: 'failed', spec: {}, payload: { message: 'synthetic' }, source: 'cron' })
        .returning({ id: projectTriggerExecutions.executionId });
      const res = await app.request(`/v1/workspaces/${PROJECT}/triggers/${slug}/runs/${run!.id}/replay`, {
        method: 'POST',
        body: '{}',
        headers: { 'content-type': 'application/json', Authorization: `Bearer ${await credential(CHAT)}` },
      });
      const body = (await res.json()) as { session_id?: string };
      expect(res.status).toBe(202);
      const made = createdFor(body.session_id);
      expect(made.metadata.file_scope).toEqual(NARROWED);
      expect(made.callerSessionId).toBeNull();
    } finally {
      git.mockRestore();
      may.mockRestore();
      foundTrigger = null;
    }
  });

  test("a creator that names no calling session, inside a request of the chat's credential: cut to the chat's files; a browser login, a session of another workspace and a Bot chat are no cut", async () => {
    const bare = { source: 'ui' as const, project, userId: ANA, requestingPrincipalType: 'human' as const, body: { agent_name: 'kortix' } };
    const cut = await inRequest('pat', CHAT, () => createSession(bare));
    expect(createdFor(cut.sessionId).metadata.file_scope).toEqual(NARROWED);
    // A browser login's id is a Supabase auth session, never a Kortix one (middleware/caller-session.ts).
    const browser = await inRequest('supabase', CHAT, () => createSession(bare));
    expect(createdFor(browser.sessionId).metadata.file_scope).toEqual(DEFAULT);
    const elsewhere = await inRequest('pat', crypto.randomUUID(), () => createSession(bare));
    expect(createdFor(elsewhere.sessionId).metadata.file_scope).toEqual(DEFAULT);
    // Decision Q2: a Bot chat is its owner's shared session, never cut by whoever opened it.
    const bot = await inRequest('pat', CHAT, () => createSession({ ...bare, botChatId: crypto.randomUUID() }));
    expect(createdFor(bot.sessionId).metadata.file_scope).toEqual(DEFAULT);
  });

  test('a trigger run caused by an event the chat emitted, run with no request and no calling session (as the drain runs it): cut; a person’s fire gets the default', async () => {
    const bySession = await fireTriggerNow({ projectId: PROJECT, spec: cronSpec(`event-${crypto.randomUUID().slice(0, 6)}`), payload: {}, source: 'manual', actor: { type: 'session', id: CHAT } });
    expect(bySession.result?.result?.status).toBe('fired');
    expect(createdFor(bySession.result?.result?.sessionId).metadata.file_scope).toEqual(NARROWED);
    const byPerson = await fireTriggerNow({ projectId: PROJECT, spec: cronSpec(`event-${crypto.randomUUID().slice(0, 6)}`), payload: {}, source: 'manual', actor: { type: 'person', id: ANA } });
    expect(createdFor(byPerson.result?.result?.sessionId).metadata.file_scope).toEqual(DEFAULT);
  });
});

describe('(f) a mount plan that mounts no folder carries no copies', () => {
  test("the chat's plan copies a.md beside its folders; the same plan with its folders left out (region, moving) or with no mount slot left has no copies", async () => {
    const plan = (await sessionVolumeMounts({ accountId: ACCOUNT, projectId: PROJECT, sessionId: CHAT, bootingUserId: ANA, agentName: 'kortix' }))!;
    expect(plan.copies?.files).toEqual(['a.md']);
    expect(plan.mounts.length).toBeGreaterThan(0);
    expect(withoutDriveMounts(plan, 'region').copies).toBeUndefined();
    expect(withoutDriveMounts(plan, 'moving').copies).toBeUndefined();
    const noSlot = await sessionVolumeMounts({ accountId: ACCOUNT, projectId: PROJECT, sessionId: CHAT, bootingUserId: ANA, agentName: 'kortix', reservedSlots: 8 });
    expect(noSlot?.mounts ?? []).toEqual([]);
    expect(noSlot?.copies).toBeUndefined();
  });
});

describe('(g) a person’s create that chooses nothing (AD84)', () => {
  const start = (body: Record<string, unknown>, row: ProjectRow = project) =>
    createSession({ source: 'ui', project: row, userId: ANA, requestingPrincipalType: 'human', body, inSession: false, callerSessionId: null } as Parameters<typeof createSession>[0]);

  test('no choice and no saved default: the agent view only; the session reaches Memory and none of the folder', async () => {
    const made = await start({ agent_name: 'scout' });
    expect(made.status).toBe('created');
    expect(createdFor(made.sessionId).metadata.file_scope).toEqual({ paths: [], from: 'agent_view' });
    expect(await write(made.sessionId!, `${own}/a.md`)).toBe(404);
    expect(await read(made.sessionId!, `${own}/b.md`)).toBe(404);
    expect(await write(made.sessionId!, `${own}/Memory/page.md`)).toBe(200);
  });

  test('"All your files" (file_scope null), My Kortix with no choice and a saved whole-folder default: no scope, the whole folder', async () => {
    const all = await start({ agent_name: 'scout', file_scope: null });
    expect(createdFor(all.sessionId).metadata.file_scope).toBeUndefined();
    expect(await write(all.sessionId!, `${own}/c.md`)).toBe(200);
    const myKortix = await start({ agent_name: 'mykortix' });
    expect(createdFor(myKortix.sessionId).metadata.file_scope).toBeUndefined();
    await writeAgentFileDefault(PROJECT, ANA, 'helper', null);
    const saved = await start({ agent_name: 'helper' });
    expect(createdFor(saved.sessionId).metadata.file_scope).toBeUndefined();
  });

  test('a chosen list still wins over the rule; path_access off stores no scope', async () => {
    const picked = await start({ agent_name: 'scout', file_scope: ['c.md'] });
    expect(createdFor(picked.sessionId).metadata.file_scope).toEqual({ paths: ['c.md'], from: 'session' });
    const off = await start({ agent_name: 'scout' }, { ...project, metadata: OFF } as ProjectRow);
    expect(createdFor(off.sessionId).metadata.file_scope).toBeUndefined();
  });
});

describe('path_access off: every creator runs as before', () => {
  test('a narrowed chat’s goal stores no scope on its owner and no source on the goal; file_scope null changes nothing, a list → 400', async () => {
    const off = { ...project, metadata: OFF } as ProjectRow;
    const goal = await chatGoal(asSession(CHAT), off);
    expect(createdFor(goal.ownerSessionId).metadata.file_scope).toBeUndefined();
    expect(Object.keys((await getGoal(PROJECT, goal.goalId))!.setup)).not.toContain('file_scope_from');
    const base = { source: 'ui' as const, project: off, userId: ANA, requestingPrincipalType: 'human' as const, inSession: true, callerSessionId: CHAT };
    const plain = await createSession({ ...base, body: { agent_name: 'kortix', file_scope: null } });
    expect(createdFor(plain.sessionId).metadata.file_scope).toBeUndefined();
    expect(createdFor(plain.sessionId).body.file_scope).toBeUndefined();
    const listed = await createSession({ ...base, body: { agent_name: 'kortix', file_scope: ['a.md'] } });
    expect(listed.error).toMatchObject({ status: 400, body: { code: 'file_scope_unavailable' } });
  });
});
