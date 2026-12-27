/**
 * Integration test (real Postgres, no Platinum call): the workspace region
 * (projects/workspace-region.ts) through its routes, on a deployment that
 * offers Europe and the United States.
 *
 * - A workspace chooses its region until it holds data (a session, its Files
 *   volume, its config volume); then a change answers 409.
 * - A Drive row without a volume follows the choice.
 * - Files in a region decide the region shown.
 * - The EU data boundary keeps the workspace in `eu`: 403 `data_boundary`.
 * - The `us_region` feature flag ("US sandboxes") writes the region.
 * - `GET /v1/platform/regions` lists what a create may name.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

const { and, eq, sql } = await import('drizzle-orm');
const { accountMembers, auditEvents, drives, projectMembers, projects } = await import('@kortix/db');
const { config } = await import('../config');
const { db } = await import('../shared/db');
const { app } = await import('../index');
const { createAccountToken } = await import('../repositories/account-tokens');
const { insertIntoView } = await import('../__tests__/helpers/compat-views');
const { seedProject, seedSession } = await import('../__tests__/helpers/integration-fixtures');
const { ensureProjectDrive } = await import('../drives/service');

const original = {
  PLATINUM_API_URL: config.PLATINUM_API_URL,
  PLATINUM_API_KEY: config.PLATINUM_API_KEY,
  US_DEFAULT: config.KORTIX_PLATINUM_US_REGION_DEFAULT,
  US_REGION: process.env.KORTIX_PLATINUM_US_REGION,
};

interface Workspace {
  seeded: Awaited<ReturnType<typeof seedProject>>;
  projectId: string;
  accountId: string;
  secret: string;
  memberSecret: string;
}

/** A new account with its one project: an owner and a plain member, each with a PAT. */
async function workspace(metadata: Record<string, unknown> = {}): Promise<Workspace> {
  const p = await seedProject('workspace-region', { metadata });
  const owner = crypto.randomUUID();
  const member = crypto.randomUUID();
  await insertIntoView(db, accountMembers, [
    { userId: owner, accountId: p.account_id, accountRole: 'owner', isSuperAdmin: false },
    { userId: member, accountId: p.account_id, accountRole: 'member', isSuperAdmin: false },
  ]);
  await insertIntoView(db, projectMembers, [
    { accountId: p.account_id, projectId: p.project_id, userId: owner, projectRole: 'manager' },
    { accountId: p.account_id, projectId: p.project_id, userId: member, projectRole: 'viewer' },
  ]);
  const ownerToken = await createAccountToken({ accountId: p.account_id, userId: owner, name: 'region-owner' });
  const memberToken = await createAccountToken({ accountId: p.account_id, userId: member, name: 'region-member' });
  return { seeded: p, projectId: p.project_id, accountId: p.account_id, secret: ownerToken.secretKey, memberSecret: memberToken.secretKey };
}

async function call(secret: string, method: string, path: string, body?: unknown) {
  const res = await app.request(path, {
    method,
    headers: { Authorization: `Bearer ${secret}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

const region = (w: Workspace) => call(w.secret, 'GET', `/v1/workspaces/${w.projectId}/region`);
const setRegion = (w: Workspace, value: unknown, secret = w.secret) => call(secret, 'PATCH', `/v1/workspaces/${w.projectId}/region`, { region: value });

async function metadataOf(projectId: string): Promise<Record<string, unknown>> {
  const [row] = await db.select({ metadata: projects.metadata }).from(projects).where(eq(projects.projectId, projectId));
  return (row?.metadata ?? {}) as Record<string, unknown>;
}

const BOTH = [
  { id: 'eu', name: 'Europe' },
  { id: 'us', name: 'United States' },
];

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only workspace-region');
  config.PLATINUM_API_URL = 'https://api.platinum.test';
  config.PLATINUM_API_KEY = 'pt_synthetic_workspace_region';
  config.KORTIX_PLATINUM_US_REGION_DEFAULT = false;
  process.env.KORTIX_PLATINUM_US_REGION = 'us-east';
});

afterAll(() => {
  config.PLATINUM_API_URL = original.PLATINUM_API_URL;
  config.PLATINUM_API_KEY = original.PLATINUM_API_KEY;
  config.KORTIX_PLATINUM_US_REGION_DEFAULT = original.US_DEFAULT;
  if (original.US_REGION === undefined) delete process.env.KORTIX_PLATINUM_US_REGION;
  else process.env.KORTIX_PLATINUM_US_REGION = original.US_REGION;
  // The suite's database is its own (pnpm test -- --db-only): no row cleanup.
});

describe('the workspace region', () => {
  test('GET /v1/platform/regions lists Europe then the United States, and the default follows the deployment', async () => {
    const res = await app.request('/v1/platform/regions');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ regions: BOTH, default: 'eu' });
    config.KORTIX_PLATINUM_US_REGION_DEFAULT = true;
    try {
      expect(await (await app.request('/v1/platform/regions')).json()).toEqual({ regions: BOTH, default: 'us' });
    } finally {
      config.KORTIX_PLATINUM_US_REGION_DEFAULT = false;
    }
  });

  test('a new workspace reads eu and may change; the owner moves it to us, the Drive row without a volume follows, and the change is audited', async () => {
    const w = await workspace();
    expect(await region(w)).toEqual({ status: 200, json: { region: 'eu', regions: BOTH, can_change: true, locked_by: null } });

    const drive = await ensureProjectDrive(w.accountId, w.projectId);
    expect(drive.platinumVolumeRegion).toBeNull();
    expect(drive.platinumVolumeId).toBeNull();

    expect(await setRegion(w, 'us')).toEqual({ status: 200, json: { region: 'us', regions: BOTH, can_change: true, locked_by: null } });
    expect((await metadataOf(w.projectId)).region).toBe('us');
    expect((await metadataOf(w.projectId)).experimental).toEqual({ us_region: true });
    const [moved] = await db.select().from(drives).where(eq(drives.driveId, drive.driveId));
    expect(moved?.platinumVolumeRegion).toBe('us-east');

    const audit = await db
      .select({ before: auditEvents.before, after: auditEvents.after })
      .from(auditEvents)
      .where(and(eq(auditEvents.accountId, w.accountId), eq(auditEvents.action, 'project.region.update')));
    expect(audit).toEqual([{ before: { region: 'eu' }, after: { region: 'us' } }]);

    // Back to Europe while nothing is stored: allowed, and the Drive row follows again.
    expect((await setRegion(w, 'eu')).json.region).toBe('eu');
    const [back] = await db.select().from(drives).where(eq(drives.driveId, drive.driveId));
    expect(back?.platinumVolumeRegion).toBeNull();
  });

  test('a member reads the region but may not change it; a bad value answers 400', async () => {
    const w = await workspace();
    expect((await call(w.memberSecret, 'GET', `/v1/workspaces/${w.projectId}/region`)).status).toBe(200);
    expect((await setRegion(w, 'us', w.memberSecret)).status).toBe(403);
    const bad = await setRegion(w, 'mars');
    expect(bad.status).toBe(400);
    expect(bad.json.code).toBe('invalid_region');
    expect((await region(w)).json.region).toBe('eu');
  });

  test('once the workspace has a session, the region is locked: another region answers 409, the same region 200', async () => {
    const w = await workspace();
    await seedSession(w.seeded, crypto.randomUUID());
    expect(await region(w)).toEqual({ status: 200, json: { region: 'eu', regions: BOTH, can_change: false, locked_by: 'in_use' } });
    const refused = await setRegion(w, 'us');
    expect(refused.status).toBe(409);
    expect(refused.json.code).toBe('workspace_region_locked');
    expect((await metadataOf(w.projectId)).region).toBeUndefined();
    expect((await setRegion(w, 'eu')).status).toBe(200);
  });

  test('Files stored in us-east decide the region, whatever the workspace chose; turning the flag on there only corrects it', async () => {
    const w = await workspace({ region: 'eu', experimental: { us_region: false } });
    const drive = await ensureProjectDrive(w.accountId, w.projectId);
    await db.update(drives).set({ platinumVolumeRegion: 'us-east', platinumVolumeId: 'vol_synthetic' }).where(eq(drives.driveId, drive.driveId));
    expect(await region(w)).toEqual({ status: 200, json: { region: 'us', regions: BOTH, can_change: false, locked_by: 'in_use' } });

    const on = await call(w.secret, 'PATCH', `/v1/projects/${w.projectId}/features`, { feature: 'us_region', enabled: true });
    expect([on.status, on.json.experimental.us_region]).toEqual([200, true]);
    const off = await call(w.secret, 'PATCH', `/v1/projects/${w.projectId}/features`, { feature: 'us_region', enabled: false });
    expect([off.status, off.json.code]).toEqual([409, 'workspace_region_locked']);
  });

  test('the EU data boundary keeps the workspace in eu: us answers 403 data_boundary', async () => {
    const w = await workspace();
    await db.execute(sql`update kortix.accounts set data_boundary = 'eu' where account_id = ${w.accountId}`);
    expect(await region(w)).toEqual({ status: 200, json: { region: 'eu', regions: BOTH, can_change: false, locked_by: 'data_boundary' } });
    const refused = await setRegion(w, 'us');
    expect(refused.status).toBe(403);
    expect(refused.json).toMatchObject({ code: 'data_boundary', feature: 'sandbox_region' });
  });

  test('the us_region feature flag ("US sandboxes") writes the region and keeps its override equal; reset clears both', async () => {
    const w = await workspace({ experimental: { us_region: false, reminders: true } });
    const res = await call(w.secret, 'PATCH', `/v1/projects/${w.projectId}/features`, { feature: 'us_region', enabled: true });
    expect(res.status).toBe(200);
    expect(res.json.experimental.us_region).toBe(true);
    expect((await region(w)).json.region).toBe('us');
    let metadata = await metadataOf(w.projectId);
    expect([metadata.region, metadata.experimental]).toEqual(['us', { us_region: true, reminders: true }]);

    const reset = await call(w.secret, 'PATCH', `/v1/projects/${w.projectId}/features`, { feature: 'us_region', enabled: null });
    expect([reset.status, reset.json.experimental.us_region]).toEqual([200, false]);
    metadata = await metadataOf(w.projectId);
    expect([metadata.region, metadata.experimental]).toEqual([undefined, { reminders: true }]);
    expect((await region(w)).json.region).toBe('eu');
  });

  test('the us_region flag is refused once the workspace has a session, and the flag stays off', async () => {
    const w = await workspace();
    await seedSession(w.seeded, crypto.randomUUID());
    const res = await call(w.secret, 'PATCH', `/v1/projects/${w.projectId}/features`, { feature: 'us_region', enabled: true });
    expect([res.status, res.json.code]).toEqual([409, 'workspace_region_locked']);
    expect((await metadataOf(w.projectId)).experimental).toBeUndefined();
  });

  test('a value stored by the retired flag still places a workspace that never chose', async () => {
    const w = await workspace({ experimental: { us_region: true } });
    expect((await region(w)).json.region).toBe('us');
  });
});
