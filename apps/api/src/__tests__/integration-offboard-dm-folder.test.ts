/**
 * Integration test (real local DB, real removal route, fake Drive volume): the
 * own folder of a member who left never resolves for a reader that names them.
 *
 * Offboarding keeps the member's own folder grant as the record of whose
 * folder it is (iam/own-folder-grant.ts), so `personalFolderFor` still finds
 * their folder. Every reader that names a person who may have left (a DM's
 * person, a Bot's owner) asks `memberPersonalFolder` instead, and gets nothing
 * once they are out of the account:
 *
 * - the box of their DM session plans no folder inside theirs (`planSessionDrives`);
 * - a turn in their DM thread lists no DM memory layer (`threadTurnLayers`);
 * - a turn in their DM thread gets no thread files section and writes no
 *   `context.md` into their folder (`threadFilesTurn`);
 * - a watch wake of their DM space has no files folder (`spaceFolderFor`);
 * - a Bot they own takes the fallback path, not their folder (`personalFolderOf`).
 *
 * Each case checks the reader while the member is in the account (it
 * resolves), removes them through `DELETE /v1/accounts/:id/members/:userId`,
 * and checks it again. Every fixture is synthetic.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { accountMembers, accounts, projectSessions, projectSpaces, projects } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { config } from '../config';
import { setVolumeOpsForTests } from '../memory/volume-ops';
import { db } from '../shared/db';
import { insertIntoView } from './helpers/compat-views';
import { FakeVolume } from './helpers/memory-fake-volume';

// This lane has no Platinum key; the fake volume stands in for the Drive, which needs one.
(config as { PLATINUM_API_KEY?: string }).PLATINUM_API_KEY ||= 'test-key';

const { app } = await import('../index');
const { createAccountToken } = await import('../repositories/account-tokens');
const { ensurePersonalFolder, ensureProjectDrive, planSessionDrives } = await import('../drives/service');
const { threadTurnLayers } = await import('../memory/turn-context');
const { threadFilesTurn } = await import('../memory/thread-files');
const { spaceFolderFor } = await import('../projects/lib/space-watch/wake');
const { personalFolderOf } = await import('../projects/lib/bots/context');

const volume = new FakeVolume();
const accountIds: string[] = [];

beforeAll(() => setVolumeOpsForTests(volume));
afterAll(async () => {
  setVolumeOpsForTests(null);
  for (const accountId of accountIds) {
    await db.delete(projects).where(eq(projects.accountId, accountId));
    await db.delete(accounts).where(eq(accounts.accountId, accountId));
  }
});

/** A team account with `chat` on, an owner, and a member with their own folder and a DM with the `sales` agent. */
async function seedDm(label: string) {
  const [account, project, owner, member, spaceId, sessionId] = Array.from({ length: 6 }, () => crypto.randomUUID());
  accountIds.push(account);
  await db.execute(sql`
    INSERT INTO auth.users (id, email, instance_id, aud, role)
    VALUES (${owner}::uuid, ${`dm-owner-${owner.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated'),
           (${member}::uuid, ${`dm-member-${member.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`);
  await db.insert(accounts).values({ accountId: account, name: label });
  await db.insert(projects).values({ projectId: project, accountId: account, name: label, repoUrl: `https://example.test/${label}.git`, metadata: { experimental: { channels: true } } });
  await insertIntoView(db, accountMembers, [
    { accountId: account, userId: owner, accountRole: 'owner' },
    { accountId: account, userId: member, accountRole: 'member' },
  ]);
  await db.insert(projectSpaces).values({ spaceId, accountId: account, projectId: project, kind: 'dm', name: 'sales', dmUserId: member, dmAgentName: 'sales', createdBy: member });
  await db.insert(projectSessions).values({ sessionId, accountId: account, projectId: project, branchName: `session/${sessionId}`, createdBy: member, agentName: 'sales', spaceId, visibility: 'private' });
  const drive = await ensureProjectDrive(account, project);
  const folder = await ensurePersonalFolder(drive, member);
  const ownerToken = (await createAccountToken({ accountId: account, userId: owner, name: `dm-owner-${label}` })).secretKey;
  const remove = async () => {
    const res = await app.request(`/v1/accounts/${account}/members/${member}`, { method: 'DELETE', headers: { Authorization: `Bearer ${ownerToken}` } });
    expect(res.status).toBe(200);
  };
  return { account, project, member, spaceId, sessionId, folder, dmFolder: `${folder}/Agents/sales`, remove };
}

describe("a member who left: no reader resolves their own folder or a DM folder inside it", () => {
  test('the box of their DM session plans no folder inside theirs', async () => {
    const dm = await seedDm('offboard-dm-mounts');
    const inFolder = async () =>
      (await planSessionDrives({ accountId: dm.account, projectId: dm.project, sessionId: dm.sessionId, bootingUserId: dm.member, agentName: 'sales', slots: 16 }))
        .mounts.map((m) => m.path)
        .filter((path) => path === dm.folder || path.startsWith(`${dm.folder}/`));
    // A member's own folder mounts whole, the DM's folder with it.
    expect(await inFolder()).toEqual([dm.folder]);
    await dm.remove();
    expect(await inFolder()).toEqual([]);
  });

  test('a turn in their DM thread lists no DM memory layer', async () => {
    const dm = await seedDm('offboard-dm-layers');
    const dmLayers = async () => ((await threadTurnLayers(dm.sessionId, null))?.layers ?? []).filter((layer) => layer.scope === 'dm').map((layer) => layer.key);
    expect(await dmLayers()).toEqual([dm.spaceId]);
    await dm.remove();
    expect(await dmLayers()).toEqual([]);
  });

  test('a turn in their DM thread gets no thread files and writes no context.md into their folder', async () => {
    const dm = await seedDm('offboard-dm-thread-files');
    const context = `${dm.dmFolder}/context.md`;
    expect(await threadFilesTurn({ sessionId: dm.sessionId })).not.toBeNull();
    // context.md is written off the turn's path: wait for it, then start over.
    for (let i = 0; i < 100 && !volume.files.has(context); i++) await new Promise((r) => setTimeout(r, 10));
    expect(volume.files.has(context)).toBe(true);
    volume.files.delete(context);
    await dm.remove();
    expect(await threadFilesTurn({ sessionId: dm.sessionId })).toBeNull();
    await new Promise((r) => setTimeout(r, 50));
    expect(volume.files.has(context)).toBe(false);
  });

  test('a watch wake of their DM space has no files folder', async () => {
    const dm = await seedDm('offboard-dm-wake');
    const space = async () => (await db.select().from(projectSpaces).where(eq(projectSpaces.spaceId, dm.spaceId)))[0]!;
    expect((await spaceFolderFor(await space()))?.folder).toBe(dm.dmFolder);
    await dm.remove();
    expect(await spaceFolderFor(await space())).toBeNull();
  });

  test('a Bot they own takes the fallback path, not their folder', async () => {
    const dm = await seedDm('offboard-dm-bot');
    expect(await personalFolderOf(dm.project, dm.member)).toBe(dm.folder);
    await dm.remove();
    expect(await personalFolderOf(dm.project, dm.member)).toBe(`/Users/${dm.member}`);
  });
});
