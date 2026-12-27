/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`):
 * with `path_access` on, a private account in an agent's YAML gives that
 * agent its owner's credentials, so only the owner gives it (Drive-style
 * Access Plan A1.5; design §4 item 5).
 *
 * - A person who manages the agent's file but does not own the account adds
 *   it (the config change route, the Files save, the agent page): 403
 *   `account_owner_only`, nothing saved, no access row. The owner
 *   adds it: saved, and the access sync writes the row. The non-owner
 *   changes its rules: 403. The non-owner removes it: saved, the row goes.
 * - An agent session, started by the account owner, adds it: held for a
 *   person (`account_owner_only`). The
 *   workspace owner's merge: 403, nothing saved, the request stays open. The
 *   account owner's merge: saved, the row appears.
 * - The access sync never gives an account under a set the connector does
 *   not declare (another agent's `@<agent>` set): the fail-closed row.
 *
 * A split config served from its config volume, `path_access` on. Every
 * fixture is synthetic.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { call } = await import('./helpers/config-volume-write-refusal');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { heldChangeFixtures } = await import('./helpers/held-change-fixtures');
const { allowConfigGrants, personWithId, storeGrant } = await import('./helpers/path-access-fixtures');
const { createHash } = await import('node:crypto');
const { and, eq } = await import('drizzle-orm');
const { agentConnectorAccess, changeRequests, connectorConnections, connectors, projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { config } = await import('../config');
const sync = await import('../connectors/sync');
const { UNRESOLVED_ACCOUNT_POLICY_SET, reconcileAgentConnectorAccess } = await import('../connectors/agent-access');
const { ensureAgentServiceAccount } = await import('../repositories/service-accounts');
const { setNoticeBatchHoldForTests } = await import('../projects/session-notice-batch');

const fake = fakePlatinum();
const fx = heldChangeFixtures(fake, { prefix: 'kortix-account-owner-' });
const saved = { configVolumes: config.KORTIX_CONFIG_VOLUMES, pathAccess: config.KORTIX_PATH_ACCESS };
// The save retries wait 0.5 s and 1 s: a fake clock, no real sleep.
const sleep = spyOn(Bun, 'sleep').mockImplementation(async () => undefined);

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-path-access-account-owner');
  fake.install();
  config.KORTIX_CONFIG_VOLUMES = '';
  config.KORTIX_PATH_ACCESS = '';
  setNoticeBatchHoldForTests(60_000);
  await allowConfigGrants();
});
afterAll(() => {
  config.KORTIX_CONFIG_VOLUMES = saved.configVolumes;
  config.KORTIX_PATH_ACCESS = saved.pathAccess;
  sleep.mockRestore();
  fake.uninstall();
  fx.remove();
});

const CRM = 'synthetic-crm';
const ROOT = `default_agent: worker
imports:
  - agents/
connectors:
  - slug: ${CRM}
    provider: mcp
    url: http://127.0.0.1:9/mcp
    policy_sets:
      read-only:
        policies:
          - match: delete_*
            action: block
  - slug: kortix
    provider: mcp
    url: https://agent.mcp.kortix.com/kortix
    policies:
      - match: "@agents"
        action: always_run
    policy_sets:
      careful:
        policies:
          - match: "@agents"
            action: block
project:
  name: Synthetic
`;
const WORKER = 'agents:\n  worker:\n    description: Synthetic.\n    tools: "*"\n    kortix_permissions: [project.agent.write, project.file.write, project.config.automerge]\n    connectors: []\n    secrets: []\n';
/** `alpha` on the CRM, with `accounts` lines (indented under the connector) or none; it may save its own file. */
const alpha = (accounts: string[] = []) =>
  `agents:\n  alpha:\n    description: Synthetic.\n    tools: "*"\n    kortix_permissions: [project.agent.write, project.file.write, project.connector.write, project.config.automerge]\n    connectors: [${CRM}]\n    secrets: []\n${accounts.length ? `    accounts:\n      ${CRM}:\n${accounts.map((a) => `        - ${a}\n`).join('')}` : ''}`;
const CONFIG: Record<string, string> = { 'kortix.yaml': ROOT, 'agents/worker.yaml': WORKER, 'agents/alpha.yaml': alpha() };
/** What an agent session needs to reach the config routes and save an agent's file. */
const SESSION_GRANT = ['project.read', 'project.file.read', 'project.file.write', 'project.gitops.read', 'project.agent.write', 'project.config.automerge'];

/**
 * A workspace served from its volume with `path_access` on, its CRM synced,
 * a shared account and a private account of `member` (a manager who manages
 * `/Config/agents/alpha.yaml`), and the bearer of each person.
 */
async function world() {
  const w = await fx.workspace('on', { main: CONFIG, volume: CONFIG });
  await db.update(projects).set({ metadata: { experimental: { config_volume: true, change_request_automerge: true, path_access: true } } }).where(eq(projects.projectId, w.projectId));
  await sync.syncProjectConnectors(w.projectId, w.accountId);
  const [crm] = await db.select({ id: connectors.connectorId }).from(connectors).where(and(eq(connectors.projectId, w.projectId), eq(connectors.slug, CRM)));
  const member = await personWithId(w, { projectRole: 'manager' }, 'account-owner');
  await storeGrant(w, 'config', '/Config/agents/alpha.yaml', { type: 'user', id: member.userId }, 'manage');
  for (const [label, ownerType] of [['Shared inbox', 'project'], ['Private inbox', 'member']] as const) {
    await db.insert(connectorConnections).values({ accountId: w.accountId, projectId: w.projectId, connectorId: crm!.id, ownerType, ownerId: ownerType === 'member' ? member.userId : null, label, status: 'active' });
  }
  return { w, member, privateEntry: `{ account: Private inbox, owner: ${member.userId} }` };
}

/** A file's git blob id: the revision the Files save checks. */
const blobId = (text: string) => createHash('sha1').update(`blob ${Buffer.byteLength(text)}\0`).update(text).digest('hex');

/** `POST /config/changes` of `agents/alpha.yaml` as `token`, on the head. */
const writeAlpha = (w: Workspace, token: string, content: string) =>
  call({ ...w, token }, 'POST', `/v1/projects/${w.projectId}/config/changes`, {
    base: fx.headOf(w),
    message: 'synthetic: alpha accounts',
    files: [{ path: 'agents/alpha.yaml', content }],
    removes: [],
  });

/** The project's access rows as `agent account set default`, sorted. */
async function accessRows(w: Workspace): Promise<string[]> {
  const rows = await db
    .select({ agent: agentConnectorAccess.agentName, label: connectorConnections.label, set: agentConnectorAccess.policySet, isDefault: agentConnectorAccess.isDefault })
    .from(agentConnectorAccess)
    .leftJoin(connectorConnections, eq(connectorConnections.connectionId, agentConnectorAccess.connectionId))
    .where(eq(agentConnectorAccess.projectId, w.projectId));
  return rows.map((r) => `${r.agent} ${r.label ?? '-'} ${r.set ?? 'base'}${r.isDefault ? ' default' : ''}`).sort();
}

/** Waits until `done()` holds, at most `ms` of real time: the access sync after a save runs after the answer. */
async function until(done: () => boolean | Promise<boolean>, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await done())) {
    if (Date.now() > end) throw new Error(`not done within ${ms} ms`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const rowsAre = (w: Workspace, want: string[]) => until(async () => JSON.stringify(await accessRows(w)) === JSON.stringify(want));

describe("path_access on: only a private account's owner gives it to an agent in YAML", () => {
  test('a manager of the file who is not the owner adds it: 403, nothing saved, no row; the owner adds it: 200 and the row; a rule change by the non-owner: 403; a removal by the non-owner: 200 and the row goes', async () => {
    const { w, member, privateEntry } = await world();
    const head = fx.headOf(w);

    const refused = await writeAlpha(w, w.token, alpha(['{ account: Shared inbox }', privateEntry]));
    expect([refused.status, refused.body.code]).toEqual([403, 'account_owner_only']);
    expect(String(refused.body.error)).toContain('"Private inbox" on synthetic-crm to agent alpha');
    // The Files save and the agent page save through the same check.
    const current = fx.fileAtHead(w, 'agents/alpha.yaml')!;
    const files = await call(w, 'PUT', `/v1/projects/${w.projectId}/files/content`, {
      path: 'agents/alpha.yaml',
      ref: 'main',
      content: alpha([privateEntry]),
      expected_revision: blobId(current),
    });
    expect([files.status, files.body.code]).toEqual([403, 'account_owner_only']);
    const read = await call(w, 'GET', `/v1/projects/${w.projectId}/agents/alpha/config`);
    const page = await call(w, 'PUT', `/v1/projects/${w.projectId}/agents/alpha/config`, {
      ...(read.body.block as Record<string, unknown>),
      accounts: { [CRM]: [{ account: 'Private inbox', owner: member.userId }] },
    });
    expect([page.status, page.body.code]).toEqual([403, 'account_owner_only']);
    expect(fx.headOf(w)).toBe(head);
    await sync.syncProjectConnectors(w.projectId, w.accountId);
    expect(await accessRows(w)).toEqual([]);

    const given = await writeAlpha(w, member.bearer, alpha(['{ account: Shared inbox }', privateEntry]));
    expect(given.status).toBe(200);
    await rowsAre(w, ['alpha Private inbox base', 'alpha Shared inbox base default']);

    const loosened = await writeAlpha(w, w.token, alpha(['{ account: Shared inbox }', `{ account: Private inbox, owner: ${member.userId}, policy_set: read-only }`]));
    expect([loosened.status, loosened.body.code]).toEqual([403, 'account_owner_only']);
    // A shared account needs no owner.
    expect((await writeAlpha(w, w.token, alpha(['{ account: Shared inbox, policy_set: read-only }', privateEntry]))).status).toBe(200);
    await rowsAre(w, ['alpha Private inbox base', 'alpha Shared inbox read-only default']);

    const removed = await writeAlpha(w, w.token, alpha(['{ account: Shared inbox }']));
    expect(removed.status).toBe(200);
    await rowsAre(w, ['alpha Shared inbox base default']);
  });

  test("an agent session started by the account owner adds it: held for a person; the workspace owner's merge: 403, nothing saved, the request open; the account owner's merge: 200 and the row", async () => {
    const { w, member, privateEntry } = await world();
    // alpha's own session, on its own file: no other agent's grants to hold (AD20), so the owner check is what holds it.
    const serviceAccountId = await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'alpha' });
    await storeGrant(w, 'config', '/Config/agents/alpha.yaml', { type: 'service_account', id: serviceAccountId }, 'manage');
    // Started by the account owner: an agent is never the person, so it gives no private account.
    const session = await fx.agentSession(w, member.userId, [...SESSION_GRANT, 'project.connector.write'], 'alpha');

    const held = await writeAlpha(w, session.bearer.token, alpha([privateEntry]));
    expect([held.status, held.body.held, (held.body.reason as { code?: string }).code]).toEqual([202, true, 'account_owner_only']);
    const crId = (held.body.change_request as { cr_id: string }).cr_id;
    const head = fx.headOf(w);

    const notOwner = await call(w, 'POST', fx.changeRequestsPath(w, `/${crId}/merge`), { expected_revision: 1 });
    expect([notOwner.status, notOwner.body.code]).toEqual([403, 'account_owner_only']);
    expect(fx.headOf(w)).toBe(head);
    const [open] = await db.select({ status: changeRequests.status }).from(changeRequests).where(eq(changeRequests.crId, crId));
    expect(open?.status).toBe('open');
    await sync.syncProjectConnectors(w.projectId, w.accountId);
    expect(await accessRows(w)).toEqual([]);

    const merged = await call({ ...w, token: member.bearer }, 'POST', fx.changeRequestsPath(w, `/${crId}/merge`), { expected_revision: 1 });
    expect(merged.status).toBe(200);
    expect(fx.fileAtHead(w, 'agents/alpha.yaml')).toContain(member.userId);
    await rowsAre(w, ['alpha Private inbox base default']);
  });

  test("the access sync never gives an account under a set the connector does not declare: another agent's @<agent> set and an unknown name get the fail-closed row", async () => {
    const { w } = await world();
    const reconcile = (agents: Record<string, unknown>) =>
      db.transaction((tx) => reconcileAgentConnectorAccess(tx, { projectId: w.projectId, agents, connectors: [{ slug: CRM, policy_sets: { 'read-only': {} } }, { slug: 'kortix', policy_sets: { careful: {} } }] }));
    const at = (set: string) => ({ alpha: { accounts: { [CRM]: [{ account: 'Shared inbox', policy_set: set }] } } });

    await reconcile(at('@beta'));
    expect(await accessRows(w)).toEqual([`alpha - ${UNRESOLVED_ACCOUNT_POLICY_SET}`]);
    await reconcile(at('read-only'));
    expect(await accessRows(w)).toEqual(['alpha Shared inbox read-only default']);
    await reconcile(at('nope'));
    expect(await accessRows(w)).toEqual([`alpha - ${UNRESOLVED_ACCOUNT_POLICY_SET}`]);
    // `own` with no inline set of alpha's own.
    await reconcile(at('own'));
    expect(await accessRows(w)).toEqual([`alpha - ${UNRESOLVED_ACCOUNT_POLICY_SET}`]);
    await reconcile({ alpha: { policy_sets: { [CRM]: { policies: [] } }, accounts: { [CRM]: [{ account: 'Shared inbox', policy_set: 'own' }] } } });
    expect(await accessRows(w)).toEqual(['alpha Shared inbox @alpha default']);

    // The built-in connector: a set it declares, another agent's set.
    await reconcile({ alpha: { policy_sets: { kortix: 'careful' } } });
    expect(await accessRows(w)).toEqual(['alpha - careful default']);
    await reconcile({ alpha: { policy_sets: { kortix: '@beta' } } });
    expect(await accessRows(w)).toEqual([`alpha - ${UNRESOLVED_ACCOUNT_POLICY_SET} default`]);
  });
});
