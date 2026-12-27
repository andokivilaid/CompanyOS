/**
 * Integration test (real Postgres, the real app, git from a local bare
 * repository): with `path_access` off, `PUT /v1/connectors/projects/:id/
 * agents/:agent/access/:slug` writes `agent_connector_access` (the database
 * path), and a save keeps the accounts the saver cannot see (Drive-style
 * Access Plan A7.6, decision AD53, `SAVE_KEEPS_ACCOUNTS_THE_SAVER_CANNOT_SEE`).
 *
 * The saver sees what the access view shows them: workspace accounts and
 * their own private accounts. Another member's private account the request
 * does not name keeps its row as it was: same row, same rule set, same
 * default flag. The save replaces only the rows the saver sees. A default
 * that is such an account stays: a request that marks another default, or a
 * save that would make such an account the default, answers 409
 * `default_account_not_yours` with the YAML path's sentences.
 *
 * The workspace is served from git, `config_volume` and `path_access` off:
 * today's workspace. Every fixture is synthetic.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { call, writeRefusalFixtures } = await import('./helpers/config-volume-write-refusal');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { personWithId } = await import('./helpers/path-access-fixtures');
const { and, eq } = await import('drizzle-orm');
const { agentConnectorAccess, connectorConnections, connectors } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { config } = await import('../config');
const sync = await import('../connectors/sync');

const fake = fakePlatinum();
const fx = writeRefusalFixtures(fake, { prefix: 'kortix-access-keeps-private-' });
const saved = { configVolumes: config.KORTIX_CONFIG_VOLUMES, pathAccess: config.KORTIX_PATH_ACCESS };

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-agent-access-keeps-private');
  fake.install();
  config.KORTIX_CONFIG_VOLUMES = '';
  config.KORTIX_PATH_ACCESS = '';
});
afterAll(() => {
  config.KORTIX_CONFIG_VOLUMES = saved.configVolumes;
  config.KORTIX_PATH_ACCESS = saved.pathAccess;
  fake.uninstall();
  fx.remove();
});

const CRM = 'synthetic-crm';
const MANIFEST = `default_agent: alpha
agents:
  alpha:
    description: Synthetic.
    connectors: [${CRM}]
connectors:
  - slug: ${CRM}
    provider: mcp
    url: http://127.0.0.1:9/mcp
    policy_sets:
      read-only:
        policies:
          - match: delete_*
            action: block
`;
/** Member B: changes connectors and agents (`project.agent.write`: manage on every agent file with the flag off). */
const AGENT_WRITER = ['project.read', 'project.file.read', 'project.connector.write', 'project.agent.write'];

/**
 * A git-served workspace with the CRM synced; owner A (the workspace owner,
 * `w.token`) and member B. Accounts: two workspace accounts and A's private
 * account. The account ids.
 */
async function world() {
  const w = await fx.workspace('off', { main: { 'kortix.yaml': MANIFEST } });
  await sync.syncProjectConnectors(w.projectId, w.accountId);
  const [crm] = await db.select({ id: connectors.connectorId }).from(connectors).where(and(eq(connectors.projectId, w.projectId), eq(connectors.slug, CRM)));
  if (!crm) throw new Error('the sync made no CRM connector');
  const account = async (label: string, ownerId: string | null) => {
    const [row] = await db
      .insert(connectorConnections)
      .values({ accountId: w.accountId, projectId: w.projectId, connectorId: crm.id, ownerType: ownerId ? 'member' : 'project', ownerId, label, status: 'active' })
      .returning({ id: connectorConnections.connectionId });
    return row!.id;
  };
  const b = await personWithId(w, { actions: AGENT_WRITER }, 'access-saver');
  return { w, b, shared: await account('Shared inbox', null), team: await account('Team inbox', null), ownerPrivate: await account('Owner inbox', w.owner) };
}

type Entry = { connection_id: string | null; policy_set: string | null; default?: boolean };
const putAccess = (w: Workspace, token: string, accounts: Entry[]) =>
  call({ ...w, token }, 'PUT', `/v1/connectors/projects/${w.projectId}/agents/alpha/access/${CRM}`, { accounts });

/** The agent's rows: `label set [default]`, sorted, and the row id of each label. */
async function rows(w: Workspace) {
  const all = await db
    .select({ id: agentConnectorAccess.accessId, label: connectorConnections.label, set: agentConnectorAccess.policySet, isDefault: agentConnectorAccess.isDefault })
    .from(agentConnectorAccess)
    .innerJoin(connectorConnections, eq(connectorConnections.connectionId, agentConnectorAccess.connectionId))
    .where(and(eq(agentConnectorAccess.projectId, w.projectId), eq(agentConnectorAccess.agentName, 'alpha')));
  return {
    lines: all.map((r) => `${r.label} ${r.set ?? 'base'}${r.isDefault ? ' default' : ''}`).sort(),
    idOf: Object.fromEntries(all.map((r) => [r.label, r.id])) as Record<string, string>,
  };
}

/** The CRM cell the access view shows `token`'s person. */
async function cellOf(w: Workspace, token: string) {
  const view = await call({ ...w, token }, 'GET', `/v1/connectors/projects/${w.projectId}/agents/alpha/access`);
  expect(view.status).toBe(200);
  return (view.body.connectors as Array<{ slug: string; has_hidden_default: boolean; accounts: Array<{ label: string; default: boolean }> }>).find((c) => c.slug === CRM)!;
}

/** The accounts of the CRM cell the access view shows `token`'s person: `label [default]`. */
async function seen(w: Workspace, token: string): Promise<string[]> {
  return (await cellOf(w, token)).accounts.map((a) => `${a.label}${a.default ? ' default' : ''}`);
}

describe("path_access off: a save keeps another member's private account (AD53 on the database path)", () => {
  test("B's save keeps A's private row (same row, rule set, default flag); removing a visible account removes it; [] keeps it", async () => {
    const { w, b, shared, team, ownerPrivate } = await world();
    const given = await putAccess(w, w.token, [
      { connection_id: shared, policy_set: null, default: true },
      { connection_id: team, policy_set: null },
      { connection_id: ownerPrivate, policy_set: 'read-only' },
    ]);
    expect(given.status).toBe(200);
    const before = await rows(w);
    expect(before.lines).toEqual(['Owner inbox read-only', 'Shared inbox base default', 'Team inbox base']);

    // B sees the two workspace accounts only, and saves them with new rules. The default is one B sees.
    expect(await seen(w, b.bearer)).toEqual(['Shared inbox default', 'Team inbox']);
    expect((await cellOf(w, b.bearer)).has_hidden_default).toBe(false);
    const changed = await putAccess(w, b.bearer, [
      { connection_id: shared, policy_set: 'read-only', default: true },
      { connection_id: team, policy_set: null },
    ]);
    expect([changed.status, changed.body.accounts]).toEqual([
      200,
      [
        { slug: CRM, connectionId: shared, policySet: 'read-only', isDefault: true },
        { slug: CRM, connectionId: team, policySet: null, isDefault: false },
      ],
    ]);
    const after = await rows(w);
    expect(after.lines).toEqual(['Owner inbox read-only', 'Shared inbox read-only default', 'Team inbox base']);
    expect(after.idOf['Owner inbox']).toBe(before.idOf['Owner inbox']!);

    // Removing a visible account removes it; A's row stays.
    expect((await putAccess(w, b.bearer, [{ connection_id: shared, policy_set: 'read-only', default: true }])).status).toBe(200);
    expect((await rows(w)).lines).toEqual(['Owner inbox read-only', 'Shared inbox read-only default']);

    // A still sees their account, and the owner's own save still replaces it.
    expect(await seen(w, w.token)).toEqual(['Shared inbox default', 'Owner inbox']);
    expect((await putAccess(w, w.token, [{ connection_id: shared, policy_set: null }])).status).toBe(200);
    expect((await rows(w)).lines).toEqual(['Shared inbox base default']);
  });

  test("A's private account is the default: B's save keeps it the default; B's second default 409; [] keeps A's row", async () => {
    const { w, b, shared, ownerPrivate } = await world();
    expect(
      (await putAccess(w, w.token, [{ connection_id: shared, policy_set: null }, { connection_id: ownerPrivate, policy_set: 'read-only', default: true }])).status,
    ).toBe(200);
    const before = await rows(w);
    expect(before.lines).toEqual(['Owner inbox read-only default', 'Shared inbox base']);
    expect(await seen(w, b.bearer)).toEqual(['Shared inbox']);
    // The view tells B the default is an account B is not shown; A sees it and nothing is hidden.
    expect((await cellOf(w, b.bearer)).has_hidden_default).toBe(true);
    expect((await cellOf(w, w.token)).has_hidden_default).toBe(false);

    // A change that marks no default keeps A's default.
    const level = await putAccess(w, b.bearer, [{ connection_id: shared, policy_set: 'read-only', default: false }]);
    expect([level.status, level.body.accounts]).toEqual([200, [{ slug: CRM, connectionId: shared, policySet: 'read-only', isDefault: false }]]);
    expect((await rows(w)).lines).toEqual(['Owner inbox read-only default', 'Shared inbox read-only']);

    // "Make default" on the Shared inbox is a second default: 409, nothing changed.
    const second = await putAccess(w, b.bearer, [{ connection_id: shared, policy_set: null, default: true }]);
    expect([second.status, second.body.code]).toEqual([409, 'default_account_not_yours']);
    expect(String(second.body.error)).toBe(
      "The default account of alpha on synthetic-crm is another member's private account, and only its owner can change that. Save without marking a default, or ask its owner.",
    );
    expect((await rows(w)).lines).toEqual(['Owner inbox read-only default', 'Shared inbox read-only']);

    // Removing the last visible account keeps A's row, still the default.
    expect((await putAccess(w, b.bearer, [])).status).toBe(200);
    const after = await rows(w);
    expect(after.lines).toEqual(['Owner inbox read-only default']);
    expect(after.idOf['Owner inbox']).toBe(before.idOf['Owner inbox']!);
  });

  test("a save that would make A's private account the default: 409, nothing changed", async () => {
    const { w, b, shared, ownerPrivate } = await world();
    expect((await putAccess(w, w.token, [{ connection_id: shared, policy_set: null, default: true }, { connection_id: ownerPrivate, policy_set: null }])).status).toBe(200);
    const promotes = await putAccess(w, b.bearer, []);
    expect([promotes.status, promotes.body.code]).toEqual([409, 'default_account_not_yours']);
    expect(String(promotes.body.error)).toBe(
      "After this save, another member's private account would become the default account of alpha on synthetic-crm, and only its owner can make it the default. Keep one of your accounts, or ask its owner.",
    );
    expect((await rows(w)).lines).toEqual(['Owner inbox base', 'Shared inbox base default']);
  });
});
