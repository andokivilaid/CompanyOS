/**
 * Integration test (real local DB, real artifact and Files routes, fake
 * storage): the Artifact routes cut a session's credential to its file scope
 * exactly as the Files routes do (Drive-style Access Plan A5.5, decision AD24).
 * One helper builds the grants both read (drives/caller-grants.ts).
 *
 * With `path_access` on, Ana's chat picked `Picked/`, `notes.pdf` and
 * `Mixed/index.md` of her own folder. Through the chat's credential:
 *   - `POST /artifacts/share` shares a picked folder or file (201), and an
 *     unpicked one answers 404 `not_found` like Files and shares nothing;
 *   - a picked index file does not share its unpicked folder (an artifact of
 *     `Mixed/` would serve `Mixed/hidden.pdf`): 404;
 *   - an artifact Ana shared of an unpicked folder is not found: its read, its
 *     content, its history, a save and a reshare answer 404, and the list
 *     leaves it out; a whole-folder session of Ana's reaches it (200);
 *   - an artifact the chat published itself stays in its reach (open decision
 *     PR7f-R7-Q1), while Files still cuts its folder (404).
 * With the flag off, the same chat reaches every file as before.
 *
 * Storage is faked at the volumes module; routes, grants and the DB are real.
 * Every fixture is synthetic.
 */
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { accountMembers, accounts, artifacts, projectMembers, projectSessions, projects, sessionSandboxes } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import * as realVolumes from '../drives/volumes';
import { config } from '../config';
import { db } from '../shared/db';
import { insertIntoView } from './helpers/compat-views';

/** The files the fake storage holds: path → bytes. */
const stored = new Map<string, Uint8Array>();
const dirs = new Set<string>();

function remember(path: string, bytes: Uint8Array) {
  stored.set(path, bytes);
  for (let at = path.lastIndexOf('/'); at > 0; at = path.lastIndexOf('/', at - 1)) dirs.add(path.slice(0, at));
}

mock.module('../drives/volumes', () => ({
  ...realVolumes,
  driveStorageAvailable: () => true,
  openDriveVolume: async (name: string) => ({ name, id: 'vol', head_commit_id: null }),
  getDriveVolume: async (name: string) => ({ name, id: 'vol', head_commit_id: 'c0' }),
  sandboxMountLimit: async () => 8,
  writeVolumeFile: async (_v: string, path: string, body: Uint8Array) => {
    remember(path, body);
    return { path, size: body.byteLength };
  },
  writeVolumeFiles: async (_v: string, files: Array<{ path: string; bytes: Uint8Array }>) => {
    for (const f of files) remember(f.path, f.bytes);
    return { commit_id: 'c1' };
  },
  listVolumeFiles: async (_v: string, dir: string, recursive: boolean) => [...stored.entries()]
    .filter(([path]) => path.startsWith(`${dir}/`) && (recursive || !path.slice(dir.length + 1).includes('/')))
    .map(([path, bytes]) => ({ path, type: 'file', size: bytes.byteLength, mtime: 0 })),
  listVolumeFilesPage: async () => ({ entries: [], next_cursor: null }),
  statVolumeFile: async (_v: string, path: string) => {
    if (stored.has(path)) return { path, type: 'file', size: stored.get(path)!.byteLength, mtime: 0, version: 'v1' };
    if (dirs.has(path)) return { path, type: 'dir', size: 0, mtime: 0 };
    throw new realVolumes.DriveStorageError(404, 'not found');
  },
  readVolumeFile: async (_v: string, path: string) => {
    if (!stored.has(path)) throw new realVolumes.DriveStorageError(404, 'not found');
    return new Response(new Blob([stored.get(path)! as Uint8Array<ArrayBuffer>]));
  },
  listVolumeCommits: async () => [],
}));
(config as { PLATINUM_API_KEY?: string }).PLATINUM_API_KEY ||= 'test-key';

const { app } = await import('../index');
const { createAccountToken } = await import('../repositories/account-tokens');
const { ensurePersonalFolder, ensureProjectDrive, openVolumeFor } = await import('../drives/service');
const { fileScopeMetadata } = await import('../drives/own-files');
const { clearAuthorizeCaches } = await import('../iam/authorize');

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const ANA = crypto.randomUUID();
/** Ana's chat, cut to `Mixed/index.md`, `Picked/` and `notes.pdf` of her folder. */
const CHAT = crypto.randomUUID();
/** Ana's session with no file scope: her whole folder. */
const WHOLE = crypto.randomUUID();
const PICKS = ['Mixed/index.md', 'Picked', 'notes.pdf'];

const ON = { experimental: { volumes: true, config_volume: true, path_access: true } };
const OFF = { experimental: { volumes: true, config_volume: true } };
const saved = { configVolumes: config.KORTIX_CONFIG_VOLUMES, pathAccess: config.KORTIX_PATH_ACCESS };

const tokens: Record<'ana' | 'chat' | 'whole', string> = { ana: '', chat: '', whole: '' };
let driveId = '';
/** Ana's own folder, `/Users/<handle>`. */
let own = '';
/** Ana's private artifact of her unpicked `Secret/` folder. */
let secretId = '';

const setFlag = (metadata: typeof ON | typeof OFF) => db.update(projects).set({ metadata }).where(eq(projects.projectId, PROJECT));
const as = (who: keyof typeof tokens, path: string, init: RequestInit = {}) =>
  app.request(`/v1/projects/${PROJECT}${path}`, {
    ...init,
    headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${tokens[who]}`, ...(init.body ? { 'content-type': 'application/json' } : {}) },
  });
const shareAs = (who: keyof typeof tokens, path: string) => as(who, '/artifacts/share', { method: 'POST', body: JSON.stringify({ path }) });
const saveAs = (who: keyof typeof tokens, artifactId: string) =>
  as(who, `/artifacts/${artifactId}`, { method: 'PUT', body: JSON.stringify({ files: { 'index.md': { content: '# Synthetic edit\n' } } }) });
async function codeOf(res: Response): Promise<string | undefined> {
  return ((await res.json()) as { code?: string }).code;
}
async function idOf(res: Response): Promise<string> {
  return ((await res.json()) as { artifact_id: string }).artifact_id;
}
async function listed(who: keyof typeof tokens): Promise<string[]> {
  const res = await as(who, '/artifacts');
  expect(res.status).toBe(200);
  return ((await res.json()) as { artifacts: Array<{ artifact_id: string }> }).artifacts.map((a) => a.artifact_id);
}
const artifactCount = async () => (await db.select({ id: artifacts.artifactId }).from(artifacts).where(eq(artifacts.projectId, PROJECT))).length;
/** Every way the caller reaches one artifact by id: its read, content, history, a save and a reshare. */
async function reach(who: keyof typeof tokens, artifactId: string): Promise<Record<string, number>> {
  return {
    read: (await as(who, `/artifacts/${artifactId}`)).status,
    content: (await as(who, `/artifacts/${artifactId}/content`)).status,
    versions: (await as(who, `/artifacts/${artifactId}/versions`)).status,
    save: (await saveAs(who, artifactId)).status,
    reshare: (await as(who, `/artifacts/${artifactId}`, { method: 'PATCH', body: JSON.stringify({ visibility: 'private' }) })).status,
  };
}
/** A read of `path` in Files through the caller's credential: its status. */
async function filesRead(who: keyof typeof tokens, path: string): Promise<number> {
  return (await app.request(`/v1/drives/${driveId}/files/content?path=${encodeURIComponent(path)}`, { headers: { Authorization: `Bearer ${tokens[who]}` } })).status;
}

async function sessionWithCredential(sessionId: string, metadata: Record<string, unknown>): Promise<string> {
  await db.insert(projectSessions).values({ sessionId, accountId: ACCOUNT, projectId: PROJECT, branchName: sessionId, createdBy: ANA, agentName: 'kortix', visibility: 'private', status: 'running', metadata });
  await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId: ACCOUNT, projectId: PROJECT, provider: 'platinum', externalId: `box-${sessionId.slice(0, 8)}`, status: 'active', config: {}, metadata: {} });
  return (await createAccountToken({ accountId: ACCOUNT, userId: ANA, projectId: PROJECT, sessionId, name: `artifact-scope-${sessionId.slice(0, 8)}` })).secretKey;
}

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-artifact-session-file-scope');
  config.KORTIX_CONFIG_VOLUMES = '';
  config.KORTIX_PATH_ACCESS = '';
  await db.execute(sql`INSERT INTO auth.users (id, email, instance_id, aud, role, raw_user_meta_data) VALUES (${ANA}::uuid, ${`artifact-scope-${ANA.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', ${JSON.stringify({ full_name: 'Ana Lima' })}::jsonb)`);
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'artifact-session-scope' });
  await db.insert(projects).values({ projectId: PROJECT, accountId: ACCOUNT, name: 'artifact-session-scope', repoUrl: 'https://example.test/artifact-session-scope.git', metadata: ON });
  await insertIntoView(db, accountMembers, { userId: ANA, accountId: ACCOUNT, accountRole: 'member', isSuperAdmin: false });
  await insertIntoView(db, projectMembers, { accountId: ACCOUNT, projectId: PROJECT, userId: ANA, projectRole: 'member' });
  clearAuthorizeCaches();
  const drive = await ensureProjectDrive(ACCOUNT, PROJECT);
  driveId = drive.driveId;
  await openVolumeFor(drive);
  own = await ensurePersonalFolder(drive, ANA);
  const text = (s: string) => new TextEncoder().encode(s);
  for (const path of ['Picked/index.md', 'Picked/Sub/index.md', 'Secret/index.md', 'Mixed/index.md']) remember(`${own}/${path}`, text(`# ${path}\n`));
  for (const path of ['notes.pdf', 'secret.pdf', 'Mixed/hidden.pdf']) remember(`${own}/${path}`, text('%PDF-1.4 synthetic'));
  tokens.ana = (await createAccountToken({ accountId: ACCOUNT, userId: ANA, name: 'artifact-scope-ana' })).secretKey;
  tokens.chat = await sessionWithCredential(CHAT, { file_scope: fileScopeMetadata(PICKS, 'session') });
  tokens.whole = await sessionWithCredential(WHOLE, {});
  const res = await shareAs('ana', `${own}/Secret`);
  expect(res.status).toBe(201);
  secretId = await idOf(res);
});

afterAll(async () => {
  config.KORTIX_CONFIG_VOLUMES = saved.configVolumes;
  config.KORTIX_PATH_ACCESS = saved.pathAccess;
  await db.execute(sql`delete from kortix.account_tokens where account_id = ${ACCOUNT}`);
  await db.delete(projects).where(eq(projects.projectId, PROJECT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
  await db.execute(sql`DELETE FROM auth.users WHERE id = ${ANA}::uuid`);
});

describe('path_access on: the chat cut to some of its person\'s files', () => {
  test('shares an unpicked folder or file: 404 not_found, as Files answers, and nothing is shared', async () => {
    await setFlag(ON);
    const before = await artifactCount();
    for (const path of [`${own}/Secret`, `${own}/secret.pdf`, `${own}/Secret/index.md`]) {
      const res = await shareAs('chat', path);
      expect([path, res.status, await codeOf(res)]).toEqual([path, 404, 'not_found']);
      expect(await filesRead('chat', path.endsWith('Secret') ? `${path}/index.md` : path)).toBe(404);
    }
    expect(await artifactCount()).toBe(before);
  });

  test('shares a picked folder and a picked file: 201', async () => {
    await setFlag(ON);
    for (const path of [`${own}/Picked`, `${own}/notes.pdf`]) expect([path, (await shareAs('chat', path)).status]).toEqual([path, 201]);
  });

  test('a picked index file does not share its unpicked folder: 404, nothing shared; the whole-folder session shares it (201)', async () => {
    await setFlag(ON);
    const before = await artifactCount();
    const res = await shareAs('chat', `${own}/Mixed/index.md`);
    expect([res.status, await codeOf(res)]).toEqual([404, 'not_found']);
    expect(await filesRead('chat', `${own}/Mixed/index.md`)).toBe(200);
    expect(await filesRead('chat', `${own}/Mixed/hidden.pdf`)).toBe(404);
    expect(await artifactCount()).toBe(before);
    expect((await shareAs('whole', `${own}/Mixed/index.md`)).status).toBe(201);
  });

  test("finds none of Ana's artifacts outside its picks: read, content, history, save and reshare answer 404, and the list leaves it out", async () => {
    await setFlag(ON);
    expect(await reach('chat', secretId)).toEqual({ read: 404, content: 404, versions: 404, save: 404, reshare: 404 });
    expect(await listed('chat')).not.toContain(secretId);
    // An artifact Ana made inside the picked folder stays found.
    const picked = await shareAs('ana', `${own}/Picked/Sub`);
    expect(picked.status).toBe(201);
    const pickedId = await idOf(picked);
    expect((await as('chat', `/artifacts/${pickedId}/content`)).status).toBe(200);
    expect(await listed('chat')).toContain(pickedId);
  });

  test('a session of Ana with no file scope reaches the same artifact (200 everywhere) and lists it', async () => {
    await setFlag(ON);
    expect(await reach('whole', secretId)).toEqual({ read: 200, content: 200, versions: 200, save: 200, reshare: 200 });
    expect(await listed('whole')).toContain(secretId);
  });

  test('an artifact the chat published itself stays in its reach (PR7f-R7-Q1); Files still cuts its folder', async () => {
    await setFlag(ON);
    const res = await as('chat', '/artifacts', { method: 'POST', body: JSON.stringify({ title: 'Synthetic chat report', files: { 'index.md': { content: '# Synthetic chat report\n' } } }) });
    expect(res.status).toBe(201);
    const id = await idOf(res);
    const [row] = await db.select({ root: artifacts.root }).from(artifacts).where(eq(artifacts.artifactId, id));
    expect(row!.root.startsWith(`${own}/Artifacts/`)).toBe(true);
    expect(await reach('chat', id)).toEqual({ read: 200, content: 200, versions: 200, save: 200, reshare: 200 });
    expect(await listed('chat')).toContain(id);
    expect(await filesRead('chat', `${row!.root}/index.md`)).toBe(404);
  });
});

describe('path_access off: the same chat reaches every file of its person, as before', () => {
  test("it shares an unpicked folder (201) and reaches Ana's artifact of it", async () => {
    await setFlag(OFF);
    expect((await shareAs('chat', `${own}/secret.pdf`)).status).toBe(201);
    expect(await reach('chat', secretId)).toEqual({ read: 200, content: 200, versions: 200, save: 200, reshare: 200 });
    expect(await listed('chat')).toContain(secretId);
    await setFlag(ON);
  });
});
