/**
 * A workspace in view mode answers a Files list and a change-request read in
 * a number of database statements that does not grow with the agents that
 * have a share. Real Postgres, the real app, Platinum faked at `fetch`,
 * synthetic ids and files.
 *
 * For each agent with a share, these reads ask IAM whether the agent reads
 * files on its own (decision AD83, `agentsOwnReads`). Every agent of a
 * workspace in view mode holds only `agent-default`, so it is "not
 * activated", and that answer is never cached (iam/actor.ts
 * `loadServiceAccountActivation`): asked once per agent, it cost two
 * statements per agent on every request. A web client polls every open
 * folder every 10 s, and a workspace with a few dozen shares filled the
 * database pool. The reads now decide every agent from one read of the
 * activations (`agentPrincipalsMay`).
 *
 * As prod answers them: every memo is on (`KORTIX_TTL_MEMO_IN_TESTS`,
 * shared/ttl-memo.ts), and each route is read once before it is counted.
 * Under `bun test` the memos are off unless the switch is set before the
 * modules load: this file sets it first and imports the rest after.
 */
process.env.KORTIX_TTL_MEMO_IN_TESTS = '1';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

const { pathAccessSeedWorld, CONFIG, SKILL_MD, agentFile } = await import('./helpers/path-access-seed-world');
const { call } = await import('./helpers/config-volume-write-refusal');
const { changeRequests, drives } = await import('@kortix/db');
const { eq } = await import('drizzle-orm');
const { db } = await import('../shared/db');
const { app } = await import('../index');
const { ensureProjectDrive } = await import('../drives/service');
const { bustVolumeListCache } = await import('../drives/volumes');
const { setConfigGrant } = await import('../iam/path-access');
const { ensureAgentServiceAccount } = await import('../repositories/service-accounts');

const world = pathAccessSeedWorld('kortix-view-shared-agent-reads-');
beforeAll(() => world.setup('integration-view-shared-agent-reads-statement-budget'));
afterAll(() => world.teardown());

/** The `db n=` count of one GET as the owner, from `Server-Timing`. */
async function statements(token: string, path: string): Promise<number> {
  const res = await app.request(path, { headers: { Authorization: `Bearer ${token}` } });
  const timing = res.headers.get('server-timing') ?? '';
  await res.text();
  expect(res.status).toBe(200);
  const n = /db;dur=[0-9.]+;desc="n=(\d+)"/.exec(timing)?.[1];
  expect(n).toBeDefined();
  return Number(n);
}

/**
 * A seeded workspace with `extra` more agents, every agent with a write
 * share on its own skill, and one change request: the statements of a list
 * of the top of Files, of `/Config/skills`, and of the change request.
 */
async function sharedReadsWith(extra: number) {
  const files: Record<string, string> = { ...CONFIG };
  for (let i = 0; i < extra; i++) files[`agents/extra-${i}.yaml`] = agentFile(`extra-${i}`, ['project.read']);
  const agents = Object.keys(files).flatMap((path) => /^agents\/([^/]+)\.yaml$/.exec(path)?.[1] ?? []);
  for (const agent of agents) files[`skills/${agent}/SKILL.md`] = SKILL_MD.replace('name: triage', `name: ${agent}`);
  const w = await world.workspaceAt('seeded', files);
  for (const agent of agents) {
    const id = await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: agent });
    await setConfigGrant({ accountId: w.accountId, projectId: w.projectId, path: `/Config/skills/${agent}`, principal: { type: 'agent', id }, level: 'write', source: 'manual', grantedBy: null });
  }
  const drive = await ensureProjectDrive(w.accountId, w.projectId);
  const volume = `vol_drive${w.label.replace(/[^a-z0-9]/g, '')}`;
  await db.update(drives).set({ platinumVolumeName: volume, platinumVolumeId: volume }).where(eq(drives.driveId, drive.driveId));
  world.fake.volumes.set(volume, new Map([['', new Map<string, string | Uint8Array>([['Project/README.md', '# Synthetic\n']])]]));
  bustVolumeListCache(volume);
  await db.insert(changeRequests).values({ accountId: w.accountId, projectId: w.projectId, number: 1, title: 'synthetic', baseRef: 'main', headRef: 'synthetic-1', status: 'merged', createdBy: w.owner });
  const list = await call(w, 'GET', `/v1/workspaces/${w.projectId}/change-requests?status=all`);
  const crId = (list.body as { change_requests: Array<{ cr_id: string }> }).change_requests[0]!.cr_id;
  const reads = {
    top: `/v1/drives/${drive.driveId}/files?path=${encodeURIComponent('/')}`,
    skills: `/v1/drives/${drive.driveId}/files?path=${encodeURIComponent('/Config/skills')}`,
    detail: `/v1/workspaces/${w.projectId}/change-requests/${crId}`,
  };
  const out: Record<string, number> = {};
  for (const [name, path] of Object.entries(reads)) {
    await statements(w.token, path);
    out[name] = await statements(w.token, path);
  }
  return out;
}

describe('view mode: reads that decide every agent that has a share', () => {
  test('a Files list and a change request spend the same statements with 9 shared agents and with 39', async () => {
    const few = await sharedReadsWith(0);
    const many = await sharedReadsWith(30);
    // Equal, not "close": one more statement per agent is the regression.
    expect(many).toEqual(few);
  });
});
