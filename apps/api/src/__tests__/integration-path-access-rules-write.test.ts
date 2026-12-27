/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`):
 * with `path_access` on, every rule change writes the agent's YAML
 * (Drive-style Access Plan A7.4, owner decision M3).
 *
 * - `PUT .../agents/:agent/access/:slug` changes `accounts` (and a built-in
 *   connector's `policy_sets`) in `agents/<name>.yaml` through the config
 *   save: manage on the file saves it (200, the access row follows), write
 *   makes the person's suggestion (202, the file unchanged until a manager
 *   accepts it), a person who does not see the agent gets 404, a non-owner
 *   giving a private account 403 `account_owner_only` (AD51). An account
 *   name two accounts share: 409 `agent_access_in_yaml`.
 * - AD52: the owner of a private account who has write suggests it; a
 *   manager who is not its owner accepts: saved, the row appears. The same
 *   suggestion written with a workspace key (not the person's full
 *   identity): the manager's accept is 403. An agent session's suggestion
 *   still needs the owner (integration-path-access-account-owner, test 2).
 * - The policy set routes that name `@<agent>` write the agent's own set
 *   inline in its file, and the `@<agent>` set and rows follow.
 * - AD53: a save keeps every account entry the saver cannot see (another
 *   member's private account the request does not name), with its rules and
 *   default flag; it replaces only the entries the saver sees. A default
 *   that is such an account stays: a second default, or a save that would
 *   make such an account the default, answers 409.
 * - A 200 save records `connector.agent_access.set` (the database path's
 *   fields plus the config version id); a 202 suggestion records none.
 * - A direct write of `agent_connector_access` is reverted by the next sync.
 * - A request name that is a key of Object.prototype (`__proto__`,
 *   `constructor`, `prototype`) as an agent or an `@<agent>` set: the routes
 *   answer 4xx (an invalid set name 400, an agent 404), the services answer
 *   404 `agent_not_found`, and Object.prototype gains no key. Both flags.
 *   A declared agent named `constructor` or `prototype`: with the flag off
 *   the access route writes its row as before (200); with the flag on the
 *   YAML path refuses the name (404, its `@<agent>` set 400).
 * - `path_access` off: the access route writes the database as before, and
 *   `@<agent>` names answer 400 as before.
 *
 * Every fixture is synthetic.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { call } = await import('./helpers/config-volume-write-refusal');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { heldChangeFixtures } = await import('./helpers/held-change-fixtures');
const { allowConfigGrants, personWithId, storeGrant } = await import('./helpers/path-access-fixtures');
const { and, eq, sql } = await import('drizzle-orm');
const { agentConnectorAccess, auditEvents, connectorConnections, connectorPolicySets, connectors, projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { config } = await import('../config');
const sync = await import('../connectors/sync');
const { createAccountToken } = await import('../repositories/account-tokens');
const { setNoticeBatchHoldForTests } = await import('../projects/session-notice-batch');
const { systemConfigWriter } = await import('../projects/surface');
const ownRules = await import('../connectors/agent-own-rules');
const { setAgentConnectorAccessInYaml } = await import('../connectors/agent-access-yaml');
const { agentOwnSetIn } = await import('../connectors/manifest-policies');

const fake = fakePlatinum();
const fx = heldChangeFixtures(fake, { prefix: 'kortix-rules-write-' });
const saved = { configVolumes: config.KORTIX_CONFIG_VOLUMES, pathAccess: config.KORTIX_PATH_ACCESS };
// The save retries wait 0.5 s and 1 s: a fake clock, no real sleep.
const sleep = spyOn(Bun, 'sleep').mockImplementation(async () => undefined);

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-path-access-rules-write');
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
const ROOT = `default_agent: alpha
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
project:
  name: Synthetic
`;
const ALPHA = `agents:\n  alpha:\n    description: Synthetic.\n    tools: "*"\n    kortix_permissions: []\n    connectors: [${CRM}]\n    secrets: []\n`;
const CONFIG: Record<string, string> = { 'kortix.yaml': ROOT, 'agents/alpha.yaml': ALPHA };
/** A person who changes connectors and reads files, and no agent: their level on the agent's file decides. */
const CONNECTOR_PERSON = ['project.read', 'project.file.read', 'project.connector.write'];

/**
 * A workspace served from its volume with `path_access` as given, its CRM
 * synced, a shared account, and `writer`: a person with write on
 * `/Config/agents/alpha.yaml` who owns the private account. The account ids.
 */
async function world(pathAccess = true, files: Record<string, string> = CONFIG) {
  const w = await fx.workspace('on', { main: files, volume: files });
  await db
    .update(projects)
    .set({ metadata: { experimental: { config_volume: true, change_request_automerge: true, ...(pathAccess ? { path_access: true } : {}) } } })
    .where(eq(projects.projectId, w.projectId));
  await sync.syncProjectConnectors(w.projectId, w.accountId);
  const [crm] = await db.select({ id: connectors.connectorId }).from(connectors).where(and(eq(connectors.projectId, w.projectId), eq(connectors.slug, CRM)));
  const writer = await personWithId(w, { actions: CONNECTOR_PERSON }, 'rules-writer');
  await storeGrant(w, 'config', '/Config/agents/alpha.yaml', { type: 'user', id: writer.userId }, 'write');
  const account = async (label: string, ownerId: string | null) => {
    const [row] = await db
      .insert(connectorConnections)
      .values({ accountId: w.accountId, projectId: w.projectId, connectorId: crm!.id, ownerType: ownerId ? 'member' : 'project', ownerId, label, status: 'active' })
      .returning({ id: connectorConnections.connectionId });
    return row!.id;
  };
  return { w, writer, crmId: crm!.id, shared: await account('Shared inbox', null), private: await account('Private inbox', writer.userId), account };
}

const accessPath = (w: Workspace, slug = CRM) => `/v1/connectors/projects/${w.projectId}/agents/alpha/access/${slug}`;
const putAccess = (w: Workspace, token: string, accounts: Array<{ connection_id: string | null; policy_set: string | null; default?: boolean }>, slug = CRM) =>
  call({ ...w, token }, 'PUT', accessPath(w, slug), { accounts });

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
const alphaFile = (w: Workspace) => fx.fileAtHead(w, 'agents/alpha.yaml') ?? '';
const merge = (w: Workspace, token: string, crId: string) => call({ ...w, token }, 'POST', fx.changeRequestsPath(w, `/${crId}/merge`), { expected_revision: 1 });

describe('path_access on: the access route writes the agent YAML, and levels decide', () => {
  test('manage saves (200, the file and the row); write suggests (202, nothing saved until a manager accepts); a non-owner private account 403; a shared name 409', async () => {
    const { w, writer, shared, private: privateId, account } = await world();

    const savedAnswer = await putAccess(w, w.token, [{ connection_id: shared, policy_set: 'read-only' }]);
    expect([savedAnswer.status, savedAnswer.body.ok]).toEqual([200, true]);
    expect(savedAnswer.body.accounts).toEqual([{ slug: CRM, connectionId: shared, policySet: 'read-only', isDefault: true }]);
    expect(alphaFile(w)).toContain(`accounts:\n      ${CRM}:\n        - account: Shared inbox\n          policy_set: read-only\n`);
    expect(fx.fileAtHead(w, 'kortix.yaml')).toBe(ROOT);
    await rowsAre(w, ['alpha Shared inbox read-only default']);

    // A person with write on the file: their suggestion, the file and the rows unchanged.
    const head = fx.headOf(w);
    const suggested = await putAccess(w, writer.bearer, [{ connection_id: shared, policy_set: null }]);
    expect([suggested.status, suggested.body.held, (suggested.body.reason as { code: string }).code]).toEqual([202, true, 'config_level_insufficient']);
    expect(fx.headOf(w)).toBe(head);
    await sync.syncProjectConnectors(w.projectId, w.accountId);
    expect(await accessRows(w)).toEqual(['alpha Shared inbox read-only default']);
    const accepted = await merge(w, w.token, (suggested.body.change_request as { cr_id: string }).cr_id);
    expect(accepted.status).toBe(200);
    expect(alphaFile(w)).toContain(`accounts:\n      ${CRM}:\n        - account: Shared inbox\n`);
    expect(alphaFile(w)).not.toContain('policy_set: read-only');
    await rowsAre(w, ['alpha Shared inbox base default']);

    // AD51 unchanged: the workspace owner is not the private account's owner.
    const notOwner = await putAccess(w, w.token, [{ connection_id: shared, policy_set: null }, { connection_id: privateId, policy_set: null }]);
    expect([notOwner.status, notOwner.body.code]).toEqual([403, 'account_owner_only']);
    // The access route's own refusals, before any save.
    expect((await putAccess(w, w.token, [{ connection_id: shared, policy_set: 'nope' }])).body.code).toBe('policy_set_missing');
    expect((await putAccess(w, w.token, [{ connection_id: shared, policy_set: '@beta' }])).body.code).toBe('policy_set_missing');
    expect((await putAccess(w, w.token, [{ connection_id: shared, policy_set: '@alpha' }])).body.code).toBe('policy_set_missing');
    expect((await putAccess(w, w.token, [{ connection_id: crypto.randomUUID(), policy_set: null }])).body.code).toBe('account_not_found');
    // Two accounts whose names differ only in a space: the file names an account by its name, trimmed, so YAML cannot say which.
    const twin = await account('Twin inbox', null);
    await account(' Twin inbox', null);
    const ambiguous = await putAccess(w, w.token, [{ connection_id: twin, policy_set: null }]);
    expect([ambiguous.status, ambiguous.body.code]).toEqual([409, 'agent_access_in_yaml']);
    expect(String(ambiguous.body.error)).toContain('Rename one of them');
    expect(fx.fileAtHead(w, 'agents/alpha.yaml')).toBe(alphaFile(w));
    await rowsAre(w, ['alpha Shared inbox base default']);

    // [] takes the connector's accounts out of the file: the row goes.
    expect((await putAccess(w, w.token, [])).status).toBe(200);
    expect(alphaFile(w)).not.toContain('accounts:');
    await rowsAre(w, []);
  });

  test('a person who does not see the agent (general access on, no row, no grant) gets 404, as for an agent that does not exist', async () => {
    const { w, shared } = await world();
    await db
      .update(projects)
      .set({ metadata: sql`${projects.metadata} || '{"path_access_seed": {"general": true}}'::jsonb` })
      .where(eq(projects.projectId, w.projectId));
    const stranger = await personWithId(w, { actions: CONNECTOR_PERSON }, 'rules-stranger');
    const hidden = await putAccess(w, stranger.bearer, [{ connection_id: shared, policy_set: null }]);
    expect([hidden.status, hidden.body]).toEqual([404, { error: 'No agent "alpha" in kortix.yaml.', code: 'agent_not_found' }]);
    const missing = await call({ ...w, token: stranger.bearer }, 'PUT', `/v1/connectors/projects/${w.projectId}/agents/nobody/access/${CRM}`, { accounts: [] });
    expect([missing.status, missing.body]).toEqual([404, { error: 'No agent "nobody" in kortix.yaml.', code: 'agent_not_found' }]);
    // The agent's own set, through the policy set routes: the same 404.
    const ownSet = await call({ ...w, token: stranger.bearer }, 'GET', `/v1/connectors/projects/${w.projectId}/connectors/${CRM}/policies?policy_set=@alpha`);
    expect([ownSet.status, ownSet.body.code]).toEqual([404, 'agent_not_found']);
  });
});

describe('AD52: a manager accepts a private account its owner suggested as the person', () => {
  test("the owner (write) suggests their account; a manager who is not the owner accepts: 200 and the row. Written with a workspace key: the manager's accept is 403", async () => {
    const { w, writer, private: privateId } = await world();
    const suggested = await putAccess(w, writer.bearer, [{ connection_id: privateId, policy_set: null }]);
    expect([suggested.status, suggested.body.held]).toEqual([202, true]);
    const crId = (suggested.body.change_request as { cr_id: string }).cr_id;
    expect(alphaFile(w)).toBe(ALPHA);
    const accepted = await merge(w, w.token, crId);
    expect(accepted.status).toBe(200);
    expect(alphaFile(w)).toContain(`- account: Private inbox\n          owner: ${writer.userId}\n`);
    await rowsAre(w, ['alpha Private inbox base default']);

    // The owner's workspace key is not their full identity: its suggestion gives no private account of theirs.
    const key = await createAccountToken({ accountId: w.accountId, userId: writer.userId, projectId: w.projectId, name: 'synthetic-rules-key', scopes: { permissions: [...CONNECTOR_PERSON, 'project.file.write', 'project.agent.write'] } });
    const keyAnswer = await putAccess(w, key.secretKey, [{ connection_id: privateId, policy_set: 'read-only' }]);
    expect([keyAnswer.status, keyAnswer.body.code]).toEqual([403, 'account_owner_only']);
    // The same change as a Files save with the key: held at the level, its record without the author's identity.
    const viaFiles = await call({ ...w, token: key.secretKey }, 'POST', `/v1/projects/${w.projectId}/config/changes`, {
      base: fx.headOf(w),
      message: 'synthetic: private account rules',
      files: [{ path: 'agents/alpha.yaml', content: alphaFile(w).replace(`owner: ${writer.userId}\n`, `owner: ${writer.userId}\n          policy_set: read-only\n`) }],
      removes: [],
    });
    expect([viaFiles.status, viaFiles.body.held]).toEqual([202, true]);
    const refused = await merge(w, w.token, (viaFiles.body.change_request as { cr_id: string }).cr_id);
    expect([refused.status, refused.body.code]).toEqual([403, 'account_owner_only']);
    await sync.syncProjectConnectors(w.projectId, w.accountId);
    expect(await accessRows(w)).toEqual(['alpha Private inbox base default']);
  });
});

/** The `connector.agent_access.set` audit rows of the workspace, oldest first. */
async function accessAudits(w: Workspace) {
  const rows = await db
    .select({ actorUserId: auditEvents.actorUserId, resourceId: auditEvents.resourceId, metadata: auditEvents.metadata, occurredAt: auditEvents.occurredAt })
    .from(auditEvents)
    .where(and(eq(auditEvents.projectId, w.projectId), eq(auditEvents.action, 'connector.agent_access.set')));
  return rows.sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime()).map(({ occurredAt: _, ...row }) => row);
}

/** The labels of the accounts the access view shows `token` for alpha on the CRM: what the web sends back. */
async function seenAccounts(w: Workspace, token: string): Promise<string[]> {
  const view = await call({ ...w, token }, 'GET', `/v1/connectors/projects/${w.projectId}/agents/alpha/access`);
  const cell = (view.body.connectors as Array<{ slug: string; accounts: Array<{ label: string; default: boolean }> }>).find((c) => c.slug === CRM)!;
  return cell.accounts.map((a) => `${a.label}${a.default ? ' default' : ''}`);
}

describe('AD53: a save keeps the account entries the saver cannot see', () => {
  test("the owner's web-shaped save after the AD52 accept keeps the writer's Private inbox (file + row); the audit records each 200 and no 202; a save that would make the private account the default: 409", async () => {
    const { w, writer, crmId, shared, private: privateId } = await world();
    expect((await putAccess(w, w.token, [{ connection_id: shared, policy_set: 'read-only' }])).status).toBe(200);
    const firstVersion = fx.headOf(w);
    const suggested = await putAccess(w, writer.bearer, [{ connection_id: shared, policy_set: 'read-only' }, { connection_id: privateId, policy_set: null }]);
    expect([suggested.status, suggested.body.held]).toEqual([202, true]);
    expect((await merge(w, w.token, (suggested.body.change_request as { cr_id: string }).cr_id)).status).toBe(200);
    await rowsAre(w, ['alpha Private inbox base', 'alpha Shared inbox read-only default']);

    // The owner sees the Shared inbox only, and the web sends that list back: "Default rules" on it.
    expect(await seenAccounts(w, w.token)).toEqual(['Shared inbox default']);
    const saved = await putAccess(w, w.token, [{ connection_id: shared, policy_set: null, default: true }]);
    expect([saved.status, saved.body.accounts]).toEqual([200, [{ slug: CRM, connectionId: shared, policySet: null, isDefault: true }]]);
    expect(alphaFile(w)).toContain(`accounts:\n      ${CRM}:\n        - account: Shared inbox\n          default: true\n        - account: Private inbox\n          owner: ${writer.userId}\n`);
    await rowsAre(w, ['alpha Private inbox base', 'alpha Shared inbox base default']);
    const secondVersion = fx.headOf(w);

    // Removing the Shared inbox would make the writer's private account the default: only its owner may.
    const head = fx.headOf(w);
    const promotes = await putAccess(w, w.token, []);
    expect([promotes.status, promotes.body.code]).toEqual([409, 'default_account_not_yours']);
    expect(String(promotes.body.error)).toContain("another member's private account would become the default");
    expect(fx.headOf(w)).toBe(head);

    // One record per 200 save, with the version it made; the suggestion (202) and the 409 record none.
    expect(await accessAudits(w)).toEqual([
      { actorUserId: w.owner, resourceId: crmId, metadata: { agent: 'alpha', connector: CRM, accounts: [{ connection_id: shared, policy_set: 'read-only', default: true }], config_version_id: firstVersion } },
      { actorUserId: w.owner, resourceId: crmId, metadata: { agent: 'alpha', connector: CRM, accounts: [{ connection_id: shared, policy_set: null, default: true }], config_version_id: secondVersion } },
    ]);
  });

  test("a member's save keeps the owner's private account; removing a visible account still removes it; a second default while the owner's account is the default: 409", async () => {
    const { w, shared, account } = await world();
    const manager = await personWithId(w, { actions: CONNECTOR_PERSON }, 'rules-manager');
    await storeGrant(w, 'config', '/Config/agents/alpha.yaml', { type: 'user', id: manager.userId }, 'manage');
    const ownerPrivate = await account('Owner inbox', w.owner);
    const team = await account('Team inbox', null);
    const given = await putAccess(w, w.token, [{ connection_id: shared, policy_set: null, default: true }, { connection_id: team, policy_set: null }, { connection_id: ownerPrivate, policy_set: 'read-only' }]);
    expect(given.status).toBe(200);
    await rowsAre(w, ['alpha Owner inbox read-only', 'alpha Shared inbox base default', 'alpha Team inbox base']);
    const ownerEntry = `        - account: Owner inbox\n          owner: ${w.owner}\n          policy_set: read-only\n`;

    // The member sees the two shared accounts; their save (manage) changes them and keeps the owner's entry as it was.
    expect(await seenAccounts(w, manager.bearer)).toEqual(['Shared inbox default', 'Team inbox']);
    const changed = await putAccess(w, manager.bearer, [{ connection_id: shared, policy_set: null, default: true }, { connection_id: team, policy_set: 'read-only', default: false }]);
    expect(changed.status).toBe(200);
    expect(alphaFile(w)).toContain(ownerEntry);
    await rowsAre(w, ['alpha Owner inbox read-only', 'alpha Shared inbox base default', 'alpha Team inbox read-only']);

    // Removing a visible account removes it.
    expect((await putAccess(w, manager.bearer, [{ connection_id: shared, policy_set: null, default: true }])).status).toBe(200);
    expect(alphaFile(w)).not.toContain('Team inbox');
    expect(alphaFile(w)).toContain(ownerEntry);
    await rowsAre(w, ['alpha Owner inbox read-only', 'alpha Shared inbox base default']);

    // The owner makes their account the default; the member's "make default" on the Shared inbox is a second default: 409.
    expect((await putAccess(w, w.token, [{ connection_id: shared, policy_set: null }, { connection_id: ownerPrivate, policy_set: 'read-only', default: true }])).status).toBe(200);
    await rowsAre(w, ['alpha Owner inbox read-only default', 'alpha Shared inbox base']);
    expect(await seenAccounts(w, manager.bearer)).toEqual(['Shared inbox']);
    const head = fx.headOf(w);
    const second = await putAccess(w, manager.bearer, [{ connection_id: shared, policy_set: null, default: true }]);
    expect([second.status, second.body.code]).toEqual([409, 'default_account_not_yours']);
    expect(String(second.body.error)).toContain("The default account of alpha on synthetic-crm is another member's private account");
    expect(fx.headOf(w)).toBe(head);

    // A change that marks no default keeps the owner's default; removing the last visible account keeps the owner's.
    const level = await putAccess(w, manager.bearer, [{ connection_id: shared, policy_set: 'read-only', default: false }]);
    expect([level.status, level.body.accounts]).toEqual([200, [{ slug: CRM, connectionId: shared, policySet: 'read-only', isDefault: false }]]);
    await rowsAre(w, ['alpha Owner inbox read-only default', 'alpha Shared inbox read-only']);
    expect((await putAccess(w, manager.bearer, [])).status).toBe(200);
    expect(alphaFile(w)).not.toContain('Shared inbox');
    await rowsAre(w, ['alpha Owner inbox read-only default']);
  });
});

describe("path_access on: the policy set routes write an agent's own set inline in its file", () => {
  test('create, rules, read, give to an account (own), delete (409 while in use), the built-in connector, and a suggestion at write', async () => {
    const { w, writer, shared, crmId } = await world();
    const setPath = (slug: string) => `/v1/connectors/projects/${w.projectId}/connectors/${slug}/policy-sets/@alpha`;
    const rulesPath = (slug: string) => `/v1/connectors/projects/${w.projectId}/connectors/${slug}/policies?policy_set=@alpha`;
    const storedSet = async (connectorId: string) =>
      (await db.select({ policies: connectorPolicySets.policies }).from(connectorPolicySets).where(and(eq(connectorPolicySets.connectorId, connectorId), eq(connectorPolicySets.name, '@alpha'))))[0]?.policies ?? null;

    const created = await call(w, 'PUT', setPath(CRM), { description: 'Synthetic own rules' });
    expect([created.status, created.body.created]).toEqual([200, true]);
    expect(alphaFile(w)).toContain(`policy_sets:\n      ${CRM}:\n        description: Synthetic own rules\n        policies: []\n`);
    expect(fx.fileAtHead(w, 'kortix.yaml')).toBe(ROOT);
    await until(async () => (await storedSet(crmId)) !== null);

    const rules = [{ match: 'send_*', action: 'require_approval' }];
    expect((await call(w, 'PUT', rulesPath(CRM), { policies: rules })).status).toBe(200);
    expect(alphaFile(w)).toContain('- match: send_*\n            action: require_approval\n');
    await until(async () => JSON.stringify(await storedSet(crmId)) === JSON.stringify(rules));
    const read = await call(w, 'GET', rulesPath(CRM));
    expect([read.status, read.body.policy_set, read.body.policies]).toEqual([200, '@alpha', rules]);

    // Given to an account: `own` in the file, `@alpha` in the row.
    expect((await putAccess(w, w.token, [{ connection_id: shared, policy_set: '@alpha' }])).status).toBe(200);
    expect(alphaFile(w)).toContain('- account: Shared inbox\n          policy_set: own\n');
    await rowsAre(w, ['alpha Shared inbox @alpha default']);
    const inUse = await call(w, 'DELETE', setPath(CRM));
    expect([inUse.status, inUse.body.code]).toEqual([409, 'policy_set_in_use']);

    // A person with write on the file: a suggestion, nothing saved.
    const head = fx.headOf(w);
    const suggested = await call({ ...w, token: writer.bearer }, 'PUT', rulesPath(CRM), { policies: [] });
    expect([suggested.status, suggested.body.held]).toEqual([202, true]);
    expect(fx.headOf(w)).toBe(head);

    expect((await putAccess(w, w.token, [{ connection_id: shared, policy_set: null }])).status).toBe(200);
    expect((await call(w, 'DELETE', setPath(CRM))).status).toBe(200);
    expect(alphaFile(w)).not.toContain('policy_sets:');
    await until(async () => (await storedSet(crmId)) === null);
    await rowsAre(w, ['alpha Shared inbox base default']);

    // The built-in connector: the inline set is what the agent runs under; deleting it returns it to the base rules.
    expect((await call(w, 'PUT', setPath('kortix'), {})).status).toBe(200);
    expect(alphaFile(w)).toContain('policy_sets:\n      kortix:\n        policies: []\n');
    await rowsAre(w, ['alpha - @alpha default', 'alpha Shared inbox base default']);
    expect((await putAccess(w, w.token, [{ connection_id: null, policy_set: '@alpha' }], 'kortix')).status).toBe(200);
    await rowsAre(w, ['alpha - @alpha default', 'alpha Shared inbox base default']);
    expect((await call(w, 'DELETE', setPath('kortix'))).status).toBe(200);
    await rowsAre(w, ['alpha Shared inbox base default']);
  });
});

describe('path_access on: drift repair', () => {
  test('a direct write of agent_connector_access is reverted by the next sync', async () => {
    const { w, shared, crmId, private: privateId } = await world();
    expect((await putAccess(w, w.token, [{ connection_id: shared, policy_set: null }])).status).toBe(200);
    await rowsAre(w, ['alpha Shared inbox base default']);
    await db.insert(agentConnectorAccess).values({ projectId: w.projectId, agentName: 'alpha', connectorId: crmId, connectionId: privateId, policySet: null, isDefault: false, grantedBy: null });
    await db.update(agentConnectorAccess).set({ policySet: 'read-only' }).where(and(eq(agentConnectorAccess.projectId, w.projectId), eq(agentConnectorAccess.connectionId, shared)));
    expect(await accessRows(w)).toEqual(['alpha Private inbox base', 'alpha Shared inbox read-only default']);
    await sync.syncProjectConnectors(w.projectId, w.accountId, { sweep: true });
    expect(await accessRows(w)).toEqual(['alpha Shared inbox base default']);
  });
});

describe('path_access off: the routes answer as before', () => {
  test('the access route writes the database and not the file; an `@<agent>` set name answers 400', async () => {
    const { w, shared } = await world(false);
    const answer = await putAccess(w, w.token, [{ connection_id: shared, policy_set: 'read-only' }]);
    expect([answer.status, answer.body.accounts]).toEqual([200, [{ slug: CRM, connectionId: shared, policySet: 'read-only', isDefault: true }]]);
    expect(alphaFile(w)).toBe(ALPHA);
    expect(await accessRows(w)).toEqual(['alpha Shared inbox read-only default']);
    const own = await call(w, 'PUT', `/v1/connectors/projects/${w.projectId}/connectors/${CRM}/policies?policy_set=@alpha`, { policies: [] });
    expect([own.status, own.body.code]).toEqual([400, 'invalid_policy_set_name']);
    const create = await call(w, 'PUT', `/v1/connectors/projects/${w.projectId}/connectors/${CRM}/policy-sets/@alpha`, {});
    expect([create.status, create.body.code]).toEqual([400, 'invalid_policy_set_name']);
  });
});

/** The own keys of Object.prototype, sorted: a request that writes onto it adds one (Strix, PR4b). */
const prototypeKeys = () => Object.getOwnPropertyNames(Object.prototype).sort();
const PROTOTYPE_KEYS = prototypeKeys();
/** Every key a request added to Object.prototype goes, after the assertion saw it: a red run does not poison the next test. */
afterEach(() => {
  for (const key of prototypeKeys()) if (!PROTOTYPE_KEYS.includes(key)) delete (Object.prototype as Record<string, unknown>)[key];
});
function prototypeUntouched(): void {
  expect(({} as Record<string, unknown>).policy_sets).toBeUndefined();
  expect(({} as Record<string, unknown>).accounts).toBeUndefined();
  expect(prototypeKeys()).toEqual(PROTOTYPE_KEYS);
}
const PROTOTYPE_NAMES = ['__proto__', 'constructor', 'prototype'];

describe('a name of Object.prototype never reaches it: the routes', () => {
  for (const pathAccess of [true, false]) {
    test(`path_access ${pathAccess ? 'on' : 'off'}: policy-sets/@<name> PUT and DELETE, policies ?policy_set=@<name> PUT and GET, and the access PUT for agent <name> answer 4xx; the files stay`, async () => {
      const { w, shared } = await world(pathAccess);
      const head = fx.headOf(w);
      // Object.prototype first: a red run shows the key a request added, then the answer.
      const answers = async (name: string, slug: string, method: string, path: string, body?: unknown) => {
        const answer = await call(w, method, path, body);
        prototypeUntouched();
        return [name, slug, method, answer.status, answer.body.code];
      };
      for (const name of PROTOTYPE_NAMES) {
        for (const slug of [CRM, 'kortix']) {
          const base = `/v1/connectors/projects/${w.projectId}/connectors/${slug}`;
          expect(await answers(name, slug, 'PUT', `${base}/policy-sets/@${name}`, { description: 'Synthetic' })).toEqual([name, slug, 'PUT', 400, 'invalid_policy_set_name']);
          expect(await answers(name, slug, 'PUT', `${base}/policies?policy_set=@${name}`, { policies: [{ match: 'send_*', action: 'block' }] })).toEqual([name, slug, 'PUT', 400, 'invalid_policy_set_name']);
          expect(await answers(name, slug, 'GET', `${base}/policies?policy_set=@${name}`)).toEqual([name, slug, 'GET', 400, 'invalid_policy_set_name']);
          expect(await answers(name, slug, 'DELETE', `${base}/policy-sets/@${name}`)).toEqual([name, slug, 'DELETE', 404, 'policy_set_not_found']);
        }
        const access = await call(w, 'PUT', `/v1/connectors/projects/${w.projectId}/agents/${name}/access/${CRM}`, { accounts: [{ connection_id: shared, policy_set: null }] });
        prototypeUntouched();
        expect([name, access.status, access.body]).toEqual([name, 404, { error: `No agent "${name}" in kortix.yaml.`, code: 'agent_not_found' }]);
      }
      expect(fx.headOf(w)).toBe(head);
      expect(alphaFile(w)).toBe(ALPHA);
    });
  }
});

describe('a declared agent named as a key of Object.prototype', () => {
  const block = (name: string) => `  ${name}:\n    description: Synthetic.\n    tools: "*"\n    kortix_permissions: []\n    connectors: [${CRM}]\n    secrets: []\n`;
  // One root file, no `imports:`: with imports, a `constructor` agent makes the manifest unreadable on dev too (the
  // import merge reads `origins.agents.constructor`, the inherited Object function, as a second file).
  const root = `${ROOT.replace('imports:\n  - agents/\n', '')}agents:\n${block('alpha')}${block('constructor')}${block('prototype')}`;
  const files = { 'kortix.yaml': root };
  const accessOf = (w: Workspace, name: string, shared: string) =>
    call(w, 'PUT', `/v1/connectors/projects/${w.projectId}/agents/${name}/access/${CRM}`, { accounts: [{ connection_id: shared, policy_set: 'read-only' }] });

  test('path_access off: the access route writes its row as before (200); the prototype stays clean', async () => {
    const { w, shared } = await world(false, files);
    for (const name of ['constructor', 'prototype']) {
      const answer = await accessOf(w, name, shared);
      prototypeUntouched();
      expect([name, answer.status, answer.body.accounts]).toEqual([name, 200, [{ slug: CRM, connectionId: shared, policySet: 'read-only', isDefault: true }]]);
    }
    expect(await accessRows(w)).toEqual(['constructor Shared inbox read-only default', 'prototype Shared inbox read-only default']);
    expect(fx.fileAtHead(w, 'kortix.yaml')).toBe(root);
  });

  test('path_access on: the YAML path refuses the name (access 404, its own set 400); the file stays; the prototype stays clean', async () => {
    const { w, shared } = await world(true, files);
    const head = fx.headOf(w);
    for (const name of ['constructor', 'prototype']) {
      const answer = await accessOf(w, name, shared);
      prototypeUntouched();
      expect([name, answer.status, answer.body]).toEqual([name, 404, { error: `No agent "${name}" in kortix.yaml.`, code: 'agent_not_found' }]);
      const own = await call(w, 'PUT', `/v1/connectors/projects/${w.projectId}/connectors/${CRM}/policy-sets/@${name}`, { description: 'Synthetic' });
      prototypeUntouched();
      expect([name, own.status, own.body.code]).toEqual([name, 400, 'invalid_policy_set_name']);
    }
    expect(fx.headOf(w)).toBe(head);
    expect(fx.fileAtHead(w, 'kortix.yaml')).toBe(root);
  });
});

describe('a name of Object.prototype never reaches it: the services (an own key of `agents` only)', () => {
  for (const pathAccess of [true, false]) {
    test(`path_access ${pathAccess ? 'on' : 'off'}: the own-set writes and the access write for agent <name> answer 404 agent_not_found, the own-set read finds none`, async () => {
      const { w, shared } = await world(pathAccess);
      const head = fx.headOf(w);
      const writer = systemConfigWriter(w.accountId);
      // Object.prototype first: a red run shows the key the call added, then the answer.
      const answer = async (name: string, slug: string, what: string, run: () => Promise<{ ok: boolean; status?: number; code?: string; body?: Record<string, unknown> }>) => {
        const result = await run();
        prototypeUntouched();
        return [name, slug, what, result.ok, result.status, result.code ?? result.body?.code];
      };
      const rules = [{ match: 'send_*', action: 'block' as const }];
      for (const name of PROTOTYPE_NAMES) {
        for (const slug of [CRM, 'kortix']) {
          expect(await answer(name, slug, 'upsert', () => ownRules.upsertAgentOwnPolicySet(w.projectId, w.accountId, slug, name, 'Synthetic', rules, writer))).toEqual([name, slug, 'upsert', false, 404, 'agent_not_found']);
          expect(await answer(name, slug, 'rules', () => ownRules.setAgentOwnPolicies(w.projectId, w.accountId, slug, name, rules, writer))).toEqual([name, slug, 'rules', false, 404, 'agent_not_found']);
          expect(await answer(name, slug, 'delete', () => ownRules.deleteAgentOwnPolicySet(w.projectId, w.accountId, slug, name, writer))).toEqual([name, slug, 'delete', false, 404, 'agent_not_found']);
        }
        const access = () =>
          setAgentConnectorAccessInYaml({ projectId: w.projectId, accountId: w.accountId, agentName: name, slug: CRM, entries: [{ connection_id: shared, policy_set: null }], writer, giver: null, saverUserId: w.owner });
        expect(await answer(name, CRM, 'access', access)).toEqual([name, CRM, 'access', false, 404, 'agent_not_found']);
        // A manifest whose `agents` inherits the name: only an own agent block is read.
        const inherited = { raw: { agents: Object.create({ [name]: { policy_sets: { [CRM]: { policies: [] } } } }) as Record<string, unknown> } };
        expect([name, agentOwnSetIn(inherited, CRM, name)]).toEqual([name, null]);
      }
      expect(fx.headOf(w)).toBe(head);
      expect(alphaFile(w)).toBe(ALPHA);
    });
  }
});
