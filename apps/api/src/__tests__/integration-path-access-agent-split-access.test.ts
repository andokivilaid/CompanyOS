/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`):
 * owner decision M5 (Drive-style Access Plan A1.5). The switch of
 * `path_access` to on moves each agent's connector access rows
 * (`agent_connector_access`) into its file, in the split's one version; from
 * then on the connector sync writes the rows from the agents' YAML.
 *
 * - The rows land in one version: `accounts.<slug>` (the default first, a
 *   private account with its owner), `policy_sets.kortix`, the agent's own
 *   set inline. The rows survive; a row of an undeclared agent goes at the
 *   first access sync. The access PUT now writes the YAML (A7.4): the same
 *   access saves no version.
 * - On, off, on again saves no version and changes no row.
 * - A row YAML cannot say refuses 409 `agent_split_access_unexpressible`:
 *   nothing is saved, the flag stays off.
 * - A row written after the split read them refuses 409
 *   `agent_split_access_moved`, and the flag stays off.
 * - A later version moves the rows; an entry with no account fails closed.
 * - The periodic sweep repairs a row changed outside YAML and logs it.
 *
 * Every fixture is synthetic.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { call, writeRefusalFixtures } = await import('./helpers/config-volume-write-refusal');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { browserSession } = await import('./helpers/browser-session');
const { and, eq } = await import('drizzle-orm');
const { agentConnectorAccess, connectorConnections, connectorPolicySets, connectors, platformUserRoles, projects } = await import('@kortix/db');
const { parseManifestText } = await import('@kortix/manifest-schema');
const { db } = await import('../shared/db');
const { config } = await import('../config');
const { app } = await import('../index');
const { logger } = await import('../lib/logger');
const sync = await import('../connectors/sync');
const seeding = await import('../projects/path-access-seed');
const { UNRESOLVED_ACCOUNT_POLICY_SET } = await import('../connectors/agent-access');
const { planAccessMoveDryRun } = await import('../projects/agent-split');
const { loadProjectRow } = await import('../projects/lib/project-access');

/** The operator dry run (`scripts/path-access-seed.ts --access-move`) of `w`: it writes nothing. */
async function dryRun(w: Workspace) {
  const project = await loadProjectRow(w.projectId);
  if (!project) throw new Error('no project row');
  return planAccessMoveDryRun(project);
}

const fake = fakePlatinum();
const { workspace, remove } = writeRefusalFixtures(fake, { prefix: 'kortix-path-access-split-access-' });
const OPERATOR = crypto.randomUUID();
const saved = { configVolumes: config.KORTIX_CONFIG_VOLUMES, pathAccess: config.KORTIX_PATH_ACCESS };
let operator: Awaited<ReturnType<typeof browserSession>>;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-path-access-agent-split-access');
  fake.install();
  // The switch copies the files that are no config to `/Project`.
  fake.opensDrives = true;
  fake.storesDriveWrites = true;
  config.KORTIX_CONFIG_VOLUMES = '';
  config.KORTIX_PATH_ACCESS = '';
  await db.insert(platformUserRoles).values({ accountId: OPERATOR, role: 'admin' });
  operator = await browserSession(OPERATOR);
});
afterAll(async () => {
  config.KORTIX_CONFIG_VOLUMES = saved.configVolumes;
  config.KORTIX_PATH_ACCESS = saved.pathAccess;
  await db.delete(platformUserRoles).where(eq(platformUserRoles.accountId, OPERATOR));
  await operator?.dispose();
  fake.uninstall();
  remove();
});

const CRM = 'synthetic-crm';
/** Two agents in the root; a connector with a shared set and alpha's own set; Kortix with one set. */
const CONFIG: Record<string, string> = {
  'kortix.yaml': `default_agent: alpha
connectors:
  - slug: ${CRM}
    provider: mcp
    url: http://127.0.0.1:9/mcp
    policy_sets:
      read-only:
        policies:
          - match: delete_*
            action: block
      alpha:
        description: Alpha's own rules.
        policies:
          - match: send_*
            action: block
  - slug: kortix
    provider: mcp
    url: https://agent.mcp.kortix.com/kortix
    policy_sets:
      careful:
        policies:
          - match: "@agents"
            action: block
agents:
  alpha:
    description: Synthetic.
    prompt: You are alpha.
    connectors: [${CRM}]
  beta:
    description: Synthetic.
    prompt: You are beta.
    connectors: [${CRM}]
`,
};

const volumeOf = (w: Workspace) => fake.volumes.get(`vol_${w.label.replace(/[^a-z0-9]/g, '')}`)!;
const headOf = (w: Workspace) => [...volumeOf(w).keys()].at(-1)!;
const text = (content: string | Uint8Array | undefined) => (content === undefined || typeof content === 'string' ? content : new TextDecoder().decode(content));
const fileAt = (w: Workspace, path: string) => text(volumeOf(w).get(headOf(w))!.get(path));
const blockOf = (w: Workspace, agent: string) => (parseManifestText(fileAt(w, `agents/${agent}.yaml`)!).agents as Record<string, Record<string, unknown>>)[agent]!;

async function storedOverrides(projectId: string) {
  const [row] = await db.select({ metadata: projects.metadata }).from(projects).where(eq(projects.projectId, projectId));
  return (row?.metadata as { experimental?: Record<string, unknown> } | null)?.experimental;
}

/** The operator route: the status and JSON body. */
async function operatorPut(projectId: string, feature: string, enabled: boolean | null) {
  const res = await app.request(`/v1/admin/api/projects/${projectId}/features`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${operator.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ feature, enabled }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

/** Waits until `done()` holds, at most `ms` of real time: the access sync of the switch runs after the answer. */
async function until(done: () => boolean | Promise<boolean>, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await done())) {
    if (Date.now() > end) throw new Error(`not done within ${ms} ms`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const connectorIdOf = async (w: Workspace, slug: string) =>
  (await db.select({ id: connectors.connectorId }).from(connectors).where(and(eq(connectors.projectId, w.projectId), eq(connectors.slug, slug))))[0]!.id;

/** A workspace with `CONFIG` on its volume, its connectors synced, a shared and a private (the owner's) account on the CRM. */
async function seeded(): Promise<{ w: Workspace; crm: string; kortix: string; shared: string; personal: string }> {
  const w = await workspace('on', { volume: CONFIG });
  await sync.syncProjectConnectors(w.projectId, w.accountId);
  const crm = await connectorIdOf(w, CRM);
  const kortix = await connectorIdOf(w, 'kortix');
  const account = async (label: string, ownerType: 'project' | 'member') =>
    (
      await db
        .insert(connectorConnections)
        .values({ accountId: w.accountId, projectId: w.projectId, connectorId: crm, ownerType, ownerId: ownerType === 'member' ? w.owner : null, label, status: 'active' })
        .returning({ id: connectorConnections.connectionId })
    )[0]!.id;
  return { w, crm, kortix, shared: await account('Shared inbox', 'project'), personal: await account('Private inbox', 'member') };
}

/** The access PUT as the workspace owner. */
const putAccess = (w: Workspace, agent: string, slug: string, accounts: unknown[]) => call(w, 'PUT', `/v1/connectors/projects/${w.projectId}/agents/${agent}/access/${slug}`, { accounts });

/** The project's access rows as `agent/slug account set default`, sorted. */
async function accessRows(w: Workspace): Promise<string[]> {
  const rows = await db
    .select({ agent: agentConnectorAccess.agentName, slug: connectors.slug, label: connectorConnections.label, set: agentConnectorAccess.policySet, isDefault: agentConnectorAccess.isDefault })
    .from(agentConnectorAccess)
    .innerJoin(connectors, eq(connectors.connectorId, agentConnectorAccess.connectorId))
    .leftJoin(connectorConnections, eq(connectorConnections.connectionId, agentConnectorAccess.connectionId))
    .where(eq(agentConnectorAccess.projectId, w.projectId));
  return rows.map((r) => `${r.agent}/${r.slug} ${r.label ?? '-'} ${r.set ?? 'base'}${r.isDefault ? ' default' : ''}`).sort();
}

const setsOf = async (connectorId: string) =>
  (await db.select({ name: connectorPolicySets.name }).from(connectorPolicySets).where(eq(connectorPolicySets.connectorId, connectorId))).map((r) => r.name).sort();

describe('M5: the switch moves the access rows into the agents\' files', () => {
  test('one version holds accounts, the Kortix set and the own set inline; the rows survive; the same access PUT saves no version; on again changes nothing', async () => {
    const { w, crm, kortix, shared, personal } = await seeded();
    // Flag off: the PUT writes rows as today.
    expect((await putAccess(w, 'alpha', CRM, [{ connection_id: shared, policy_set: 'alpha', default: true }, { connection_id: personal, policy_set: null }])).status).toBe(200);
    expect((await putAccess(w, 'beta', 'kortix', [{ connection_id: null, policy_set: 'careful' }])).status).toBe(200);
    // A row of an agent the config does not declare.
    await db.insert(agentConnectorAccess).values({ projectId: w.projectId, agentName: 'ghost', connectorId: crm, connectionId: shared, policySet: null, isDefault: true });
    const before = await accessRows(w);
    expect(before).toEqual(['alpha/synthetic-crm Private inbox base', 'alpha/synthetic-crm Shared inbox alpha default', 'beta/kortix - careful default', 'ghost/synthetic-crm Shared inbox base default']);
    const versions = volumeOf(w).size;
    // The operator dry run counts the move and writes nothing.
    expect(await dryRun(w)).toEqual({ rows: 4, moved: 3, skipped: 1, inlined: 1, refused: null, reasons: {} });
    expect(volumeOf(w).size).toBe(versions);
    expect(await accessRows(w)).toEqual(before);

    const on = await operatorPut(w.projectId, 'path_access', true);
    expect(on.status).toBe(200);
    expect(volumeOf(w).size).toBe(versions + 1);

    const alpha = blockOf(w, 'alpha');
    expect(alpha.accounts).toEqual({ [CRM]: [{ account: 'Shared inbox', policy_set: 'own', default: true }, { account: 'Private inbox', owner: w.owner }] });
    expect(alpha.policy_sets).toEqual({ [CRM]: { description: "Alpha's own rules.", policies: [{ match: 'send_*', action: 'block' }] } });
    expect(blockOf(w, 'beta').policy_sets).toEqual({ kortix: 'careful' });
    expect(blockOf(w, 'beta').accounts).toBeUndefined();
    // AD91: the connector moved into its own file in the same version; the root declares none.
    expect(parseManifestText(fileAt(w, 'kortix.yaml')!).connectors).toBeUndefined();
    const own = parseManifestText(fileAt(w, `connectors/${CRM}/connector.yaml`)!);
    const crmEntry = (own.connectors as Array<Record<string, unknown>>).find((c) => c.slug === CRM)!;
    expect(Object.keys(crmEntry.policy_sets as object)).toEqual(['read-only']);
    for (const id of [shared, personal]) expect(JSON.stringify([...volumeOf(w).get(headOf(w))!.values()].map(text))).not.toContain(id);

    // The first access sync: the rows as the YAML says; the undeclared agent's row goes; alpha's own set is `@alpha`.
    const after = ['alpha/synthetic-crm Private inbox base', 'alpha/synthetic-crm Shared inbox @alpha default', 'beta/kortix - careful default'];
    await until(async () => JSON.stringify(await accessRows(w)) === JSON.stringify(after));
    await until(async () => JSON.stringify(await setsOf(crm)) === JSON.stringify(['@alpha', 'read-only']));
    expect(await setsOf(kortix)).toEqual(['careful']);

    // The access PUT writes the agent's YAML (A7.4): the access the file holds already saves no version.
    const unchangedHead = headOf(w);
    const same = await putAccess(w, 'alpha', CRM, [{ connection_id: shared, policy_set: '@alpha', default: true }, { connection_id: personal, policy_set: null }]);
    expect(same.status).toBe(200);
    expect(headOf(w)).toBe(unchangedHead);
    expect(await accessRows(w)).toEqual(after);

    const head = headOf(w);
    expect((await operatorPut(w.projectId, 'path_access', false)).status).toBe(200);
    // Off: the route writes again; the rows stay as they were.
    expect(await accessRows(w)).toEqual(after);
    expect((await operatorPut(w.projectId, 'path_access', true)).status).toBe(200);
    expect(headOf(w)).toBe(head);
    expect(await accessRows(w)).toEqual(after);

    // Off again: `accounts` has no effect. A version that drops the private account leaves the rows.
    expect((await operatorPut(w.projectId, 'path_access', false)).status).toBe(200);
    const dropped = fileAt(w, 'agents/alpha.yaml')!.replace(/ {8}- account: Private inbox\n {10}owner: .*\n/, '');
    expect(dropped).not.toContain('Private inbox');
    const change = await call(w, 'POST', `/v1/projects/${w.projectId}/config/changes`, { base: headOf(w), message: 'synthetic: drop an account', files: [{ path: 'agents/alpha.yaml', content: dropped }], removes: [] });
    expect(change.status).toBe(200);
    await sync.syncProjectConnectors(w.projectId, w.accountId);
    expect(await accessRows(w)).toEqual(after);
  });

  test('a row the YAML cannot say: 409 agent_split_access_unexpressible, nothing saved, the flag stays off', async () => {
    const { w, shared } = await seeded();
    expect((await putAccess(w, 'alpha', CRM, [{ connection_id: shared, policy_set: 'read-only' }])).status).toBe(200);
    await db.update(connectorConnections).set({ status: 'revoked' }).where(eq(connectorConnections.connectionId, shared));
    const versions = volumeOf(w).size;
    expect(await dryRun(w)).toEqual({ rows: 1, moved: 0, skipped: 0, inlined: 0, refused: 'agent_split_access_unexpressible', reasons: { account_inactive: 1 } });

    const refused = await operatorPut(w.projectId, 'path_access', true);
    expect(refused).toMatchObject({
      status: 409,
      body: { code: 'agent_split_access_unexpressible', rows: [{ agent: 'alpha', connector: CRM, account: 'Shared inbox', reason: 'account_inactive' }], reasons: { account_inactive: 1 } },
    });
    expect(volumeOf(w).size).toBe(versions);
    expect((await storedOverrides(w.projectId))?.path_access).toBeUndefined();
    expect(await accessRows(w)).toEqual(['alpha/synthetic-crm Shared inbox read-only default']);
  });

  test('a row written after the split read them: 409 agent_split_access_moved, the flag stays off; on again moves it', async () => {
    const { w, crm, shared } = await seeded();
    expect((await putAccess(w, 'alpha', CRM, [{ connection_id: shared, policy_set: 'alpha' }])).status).toBe(200);
    const original = seeding.seedPathAccess;
    // Between the split and the flag write: a person gives beta the shared account.
    const seed = spyOn(seeding, 'seedPathAccess').mockImplementationOnce(async (...args) => {
      await db.insert(agentConnectorAccess).values({ projectId: w.projectId, agentName: 'beta', connectorId: crm, connectionId: shared, policySet: 'read-only', isDefault: true });
      return original(...args);
    });
    try {
      const moved = await operatorPut(w.projectId, 'path_access', true);
      expect([moved.status, moved.body.code]).toEqual([409, 'agent_split_access_moved']);
      expect((await storedOverrides(w.projectId))?.path_access).toBeUndefined();
    } finally {
      seed.mockRestore();
    }
    // The saved version holds alpha's row with its own set inline, and the row names `@alpha`, not the set the version removed.
    expect(blockOf(w, 'beta').accounts).toBeUndefined();
    expect(blockOf(w, 'alpha').accounts).toEqual({ [CRM]: [{ account: 'Shared inbox', policy_set: 'own' }] });
    expect(await accessRows(w)).toEqual(['alpha/synthetic-crm Shared inbox @alpha default', 'beta/synthetic-crm Shared inbox read-only default']);
    await until(async () => (await setsOf(crm)).includes('@alpha'));
    // On again moves beta's row too.
    expect((await operatorPut(w.projectId, 'path_access', true)).status).toBe(200);
    expect(blockOf(w, 'beta').accounts).toEqual({ [CRM]: [{ account: 'Shared inbox', policy_set: 'read-only' }] });
    expect(blockOf(w, 'alpha').accounts).toEqual({ [CRM]: [{ account: 'Shared inbox', policy_set: 'own' }] });
  });

  test('with the flag on, a later version moves the rows; an entry that names no account fails closed; the sweep repairs a row changed outside YAML', async () => {
    const { w, crm, shared, personal } = await seeded();
    expect((await putAccess(w, 'alpha', CRM, [{ connection_id: shared, policy_set: null, default: true }, { connection_id: personal, policy_set: null }])).status).toBe(200);
    expect((await operatorPut(w.projectId, 'path_access', true)).status).toBe(200);
    await until(async () => (await accessRows(w)).length === 2);

    const edit = async (accounts: string) => {
      const content = fileAt(w, 'agents/alpha.yaml')!.replace(/ {4}accounts:\n(?: {6}.*\n)+/, accounts);
      const saved = await call(w, 'POST', `/v1/projects/${w.projectId}/config/changes`, { base: headOf(w), message: 'synthetic: alpha accounts', files: [{ path: 'agents/alpha.yaml', content }], removes: [] });
      expect(saved.status).toBe(200);
    };
    await edit(`    accounts:\n      ${CRM}:\n        - account: Private inbox\n          owner: ${w.owner}\n          policy_set: read-only\n`);
    await until(async () => JSON.stringify(await accessRows(w)) === JSON.stringify(['alpha/synthetic-crm Private inbox read-only default']));

    await edit(`    accounts:\n      ${CRM}:\n        - account: Nobody's inbox\n`);
    await until(async () => JSON.stringify(await accessRows(w)) === JSON.stringify([`alpha/synthetic-crm - ${UNRESOLVED_ACCOUNT_POLICY_SET}`]));

    // A row written outside YAML (the route refuses one; a direct write stands for drift): the sweep removes it.
    await db.insert(agentConnectorAccess).values({ projectId: w.projectId, agentName: 'beta', connectorId: crm, connectionId: shared, policySet: null, isDefault: true });
    const warn = spyOn(logger, 'warn');
    try {
      await sync.syncProjectConnectors(w.projectId, w.accountId, { reuseManifestAtTip: true, sweep: true });
      expect(warn.mock.calls.filter(([message]) => message === '[agent-access-sync] drift repaired')).toEqual([
        ['[agent-access-sync] drift repaired', { projectId: w.projectId, inserted: 0, deleted: 1, pairs: 1 }],
      ]);
    } finally {
      warn.mockRestore();
    }
    expect(await accessRows(w)).toEqual([`alpha/synthetic-crm - ${UNRESOLVED_ACCOUNT_POLICY_SET}`]);
  });
});
