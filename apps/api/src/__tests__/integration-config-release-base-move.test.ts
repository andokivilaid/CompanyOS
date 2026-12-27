/** Real PostgreSQL, local Git and sandbox-token HTTP: an invalidated base is not current. */
import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { accounts, accountMembers, baseTipChecks, configReleases, projects, projectSessions, sessionSandboxes } from '@kortix/db';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { app } from '../index';
import { config } from '../config';
import { createAccountToken } from '../repositories/account-tokens';
import { dbBaseTipStore, expireBaseTips, publishBaseTipProof, sharedBaseTip, storedBaseTipProof } from '../config-releases/base-tip';
import * as archiveStore from '../config-releases/store';
import { MemoryConfigArchiveStore } from '../config-releases/__tests__/fakes';
import { dbConfigReleaseLedger } from '../config-releases/quarantine';
import { createLocalGitUpstream, type LocalGitUpstream } from './helpers/local-git-upstream';
import { insertIntoView } from './helpers/compat-views';
import { localTestDatabaseUrl } from './helpers/integration-fixtures';

const accountId = crypto.randomUUID();
const projectId = crypto.randomUUID();
const userId = crypto.randomUUID();
const sessionId = crypto.randomUUID();
const otherSessionId = crypto.randomUUID();
const REF = 'release';
const MANIFEST = 'kortix_version: 3\ndefault_agent: helper\nagents:\n  helper:\n    tools: "*"\n    kortix_permissions: "*"\n';
const originalPathAccess = config.KORTIX_PATH_ACCESS;
let upstream: LocalGitUpstream;
let token: string;
let seed: string;
const archive = new MemoryConfigArchiveStore();
const store = spyOn(archiveStore, 'getConfigArchiveStore').mockReturnValue(archive);
const git = (...args: string[]) => execFileSync('git', ['--git-dir', upstream.repoUrl, ...args], { encoding: 'utf8' }).trim();
const project = () => ({ projectId, repoUrl: upstream.repoUrl, defaultBranch: 'main', manifestPath: 'kortix.yaml', gitAuthToken: null });

beforeAll(async () => {
  localTestDatabaseUrl();
  config.KORTIX_PATH_ACCESS = 'off';
  upstream = createLocalGitUpstream('config-release-base-move', { 'kortix.yaml': MANIFEST, 'AGENTS.md': 'Config A.\n' });
  seed = upstream.tip();
  git('branch', REF, seed);
  await db.insert(accounts).values({ accountId, name: 'base-move' });
  await db.execute(sql`insert into auth.users (id, email) values (${userId}::uuid, ${`${userId}@example.test`})`);
  await insertIntoView(db, accountMembers, { accountId, userId, accountRole: 'owner' });
  await db.insert(projects).values({ projectId, accountId, name: 'base-move', repoUrl: upstream.repoUrl, defaultBranch: 'main', metadata: {} });
  for (const id of [sessionId, otherSessionId]) await db.insert(projectSessions).values({
    sessionId: id, projectId, accountId, branchName: id, baseRef: REF, createdBy: userId,
    agentName: 'helper', status: 'running', metadata: { repository_access: true },
  });
  await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, projectId, accountId, status: 'active' });
  token = (await createAccountToken({ accountId, projectId, userId, sessionId, onBehalfOfUserId: userId,
    name: 'base-move', agentGrant: { agent: 'helper', permissions: 'all', connectors: 'all' } })).secretKey;
});

afterAll(async () => {
  store.mockRestore();
  config.KORTIX_PATH_ACCESS = originalPathAccess;
  await db.execute(sql`delete from kortix.account_tokens where account_id = ${accountId}`);
  await db.delete(projects).where(eq(projects.projectId, projectId));
  await db.delete(accounts).where(eq(accounts.accountId, accountId));
  await db.execute(sql`delete from auth.users where id = ${userId}::uuid`);
  upstream?.remove();
});

const descriptor = (id = sessionId, body: unknown = {}) => app.request(`/v1/workspaces/${projectId}/sessions/${id}/config-release`, {
  method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
});

async function expectDescriptor(commit: string): Promise<string> {
  const response = await descriptor();
  expect(response.status, await response.clone().text()).toBe(200);
  const body = await response.json();
  expect(body).toMatchObject({ source_commit: commit, mode: 'follow-base', reason: null });
  const blob = git('rev-parse', `${commit}:AGENTS.md`);
  expect(body.files).toContainEqual(['AGENTS.md', '100644', blob]);
  expect(body.release_id).toMatch(/^[a-f0-9]{64}$/);
  return body.release_id;
}

for (const { latePublisher, coldRef } of [
  { latePublisher: false, coldRef: false },
  { latePublisher: true, coldRef: false },
  { latePublisher: true, coldRef: true },
]) {
  test(`held post-move winner, late publisher=${latePublisher}, cold ref=${coldRef}: HTTP returns B's commit and blob, never A`, async () => {
    git('update-ref', `refs/heads/${REF}`, seed);
    await expireBaseTips(projectId);
    await expectDescriptor(seed);
    if (coldRef) await db.delete(baseTipChecks).where(and(
      eq(baseTipChecks.projectId, projectId), eq(baseTipChecks.ref, REF),
    ));
    const beforeMove = Date.now();
    const next = upstream.push({ 'AGENTS.md': `Config B ${latePublisher}, cold ref ${coldRef}.\n` }, 'update config');
    // Only the non-default ref moves for this session. The permission read on main cannot prove release.
    git('update-ref', `refs/heads/${REF}`, next);
    git('update-ref', 'refs/heads/main', seed);
    await expireBaseTips(projectId);
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const winner = sharedBaseTip(project(), REF, {
      store: dbBaseTipStore, now: () => new Date(), intervalMs: () => 60_000,
      ask: async () => { entered.resolve(); await resume.promise; return next; },
    });
    await entered.promise;
    try {
      if (latePublisher) await publishBaseTipProof(projectId, REF, seed, beforeMove);
      const boot = await descriptor(sessionId, { base_sha: seed });
      expect(boot.status).toBe(200);
      expect((await boot.json()).source_commit).toBe(next);
      const releaseId = await expectDescriptor(next);
      expect(await expectDescriptor(next)).toBe(releaseId);
      // app.request does not boot the background mirror publisher. Publish the
      // fresh Git answer as that production adapter does before testing reuse.
      await publishBaseTipProof(projectId, REF, next, Date.now());
      const claim = spyOn(dbBaseTipStore, 'claim');
      try {
        const warm = await descriptor(sessionId, { base_sha: next });
        expect(warm.status).toBe(200);
        expect((await warm.json()).source_commit).toBe(next);
        expect(claim).not.toHaveBeenCalled();
      } finally {
        claim.mockRestore();
      }
      const assigned = await db.select().from(configReleases).where(and(
        eq(configReleases.projectId, projectId), eq(configReleases.releaseId, releaseId),
      ));
      expect(assigned).toHaveLength(1);
      expect(assigned[0]?.sourceCommit).toBe(next);
      expect((await descriptor(otherSessionId)).status).toBe(403);
      const forged = await descriptor(sessionId, { base_sha: 'f'.repeat(40) });
      expect(forged.status).toBe(200);
      expect((await forged.json()).source_commit).toBe(next);
      const [session] = await db.select().from(projectSessions).where(eq(projectSessions.sessionId, sessionId));
      expect(session).toMatchObject({ baseRef: REF, agentName: 'helper', createdBy: userId, metadata: { repository_access: true } });
    } finally {
      resume.resolve();
      await winner;
    }
  });
}

test('missing upstream returns 409 without assigning the invalidated release, even with a proven fallback', async () => {
  const releaseId = await expectDescriptor(git('rev-parse', REF));
  await dbConfigReleaseLedger.recordProof({ projectId, releaseId, sessionId });
  await expireBaseTips(projectId);
  const assignments = () => db.select().from(configReleases).where(and(eq(configReleases.projectId, projectId), eq(configReleases.variant, 'agent:helper')));
  const before = await assignments();
  git('update-ref', '-d', `refs/heads/${REF}`);
  const response = await descriptor();
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ error: expect.stringContaining(`base ref ${REF} does not resolve`) });
  expect(await assignments()).toEqual(before);
  expect(await storedBaseTipProof(projectId, REF)).toBeNull();
  expect((await db.select().from(baseTipChecks).where(and(eq(baseTipChecks.projectId, projectId), eq(baseTipChecks.ref, REF))))[0]?.tip).toBeNull();
});
