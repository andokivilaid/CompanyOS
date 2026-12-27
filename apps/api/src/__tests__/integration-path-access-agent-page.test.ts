/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`):
 * the agent page with `path_access` on (Drive-style Access Plan A7.2, A7.7).
 *
 * - `GET …/agents/:name/config` names the person's level on the agent's file
 *   (`access.level`: manage, write, read) and the keys a save at write
 *   applies. A writer's change of a permission line is held (202); their next
 *   read is their suggestion's copy (`suggestion`, its revision), and their
 *   next save joins it. Another person reads the head. With the flag off the
 *   answer has neither field.
 * - The access route's `revoke`: removing an agent's last account on a
 *   connector drops the connector from its `connectors` list in the same
 *   version (one version, not two).
 * - A reader suggests (AD2): their level saves nothing, and a save is held.
 *
 * A split config served from its config volume; the writer and the reader
 * hold a share of `/Config/agents/alpha.yaml`. Every fixture is synthetic.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { call } = await import('./helpers/config-volume-write-refusal');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { heldChangeFixtures } = await import('./helpers/held-change-fixtures');
const { allowConfigGrants, personWithId, storeGrant } = await import('./helpers/path-access-fixtures');
const { and, eq } = await import('drizzle-orm');
const { connectorConnections, connectors, projects } = await import('@kortix/db');
const { parseManifestText } = await import('@kortix/manifest-schema');
const { db } = await import('../shared/db');
const { config } = await import('../config');
const sync = await import('../connectors/sync');
const { setNoticeBatchHoldForTests } = await import('../projects/session-notice-batch');

const fake = fakePlatinum();
const fx = heldChangeFixtures(fake, { prefix: 'kortix-agent-page-' });
const saved = { configVolumes: config.KORTIX_CONFIG_VOLUMES, pathAccess: config.KORTIX_PATH_ACCESS };
// The save retries wait 0.5 s and 1 s: a fake clock, no real sleep.
const sleep = spyOn(Bun, 'sleep').mockImplementation(async () => undefined);

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-path-access-agent-page');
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
project:
  name: Synthetic
`;
const alpha = (accounts: string[] = []) =>
  `agents:\n  alpha:\n    description: Synthetic.\n    prompt: You are alpha.\n    connectors: [${CRM}]\n${accounts.length ? `    accounts:\n      ${CRM}:\n${accounts.map((a) => `        - ${a}\n`).join('')}` : ''}`;
const CONFIG = (accounts: string[] = []): Record<string, string> => ({ 'kortix.yaml': ROOT, 'agents/alpha.yaml': alpha(accounts) });

/** A plain member's project actions (the built-in member role's reads). */
const MEMBER = { actions: ['project.read', 'project.agent.read', 'project.members.read', 'project.review.read', 'project.session.read'] };

const setFlags = (w: Workspace, pathAccess: boolean) =>
  db.update(projects).set({ metadata: { experimental: { config_volume: true, change_request_automerge: true, path_access: pathAccess } } }).where(eq(projects.projectId, w.projectId));

/** A workspace served from its volume with `path_access` on: a writer and a reader of `/Config/agents/alpha.yaml`. */
async function world(accounts: string[] = []) {
  const w = await fx.workspace('on', { main: CONFIG(accounts), volume: CONFIG(accounts) });
  await setFlags(w, true);
  await sync.syncProjectConnectors(w.projectId, w.accountId);
  const writer = await personWithId(w, MEMBER, 'agent-page-writer');
  await storeGrant(w, 'config', '/Config/agents/alpha.yaml', { type: 'user', id: writer.userId }, 'write');
  const reader = await personWithId(w, MEMBER, 'agent-page-reader');
  await storeGrant(w, 'config', '/Config/agents/alpha.yaml', { type: 'user', id: reader.userId }, 'read');
  return { w, writer, reader };
}

const configPath = (w: Workspace) => `/v1/projects/${w.projectId}/agents/alpha/config`;
const alphaBlock = (w: Workspace) => (parseManifestText(fx.fileAtHead(w, 'agents/alpha.yaml')!).agents as Record<string, Record<string, unknown>>).alpha!;

describe('the agent page reads the person\'s level and their own suggestion (A7.2, A7.7)', () => {
  test('manage, write, read; a writer\'s held change is read back as their suggestion; flag off: neither field', async () => {
    const { w, writer, reader } = await world();

    const owner = await call(w, 'GET', configPath(w));
    expect(owner.status).toBe(200);
    expect((owner.body.access as { level: string }).level).toBe('manage');
    expect((owner.body.access as { saves: string[] }).saves).toEqual(expect.arrayContaining(['prompt', 'model', 'skills']));
    expect((owner.body.access as { saves: string[] }).saves).not.toContain('connectors');
    expect(owner.body.suggestion).toBeUndefined();
    expect(((await call(fx.as(w, writer.bearer), 'GET', configPath(w))).body.access as { level: string }).level).toBe('write');
    expect(((await call(fx.as(w, reader.bearer), 'GET', configPath(w))).body.access as { level: string }).level).toBe('read');

    // The writer drops the connector (a permission line): held for a person with manage.
    const read = (await call(fx.as(w, writer.bearer), 'GET', configPath(w))).body.block as Record<string, unknown>;
    const held = await call(fx.as(w, writer.bearer), 'PUT', configPath(w), { ...read, connectors: [] });
    expect(held.status).toBe(202);
    const crId = (held.body.change_request as { cr_id: string }).cr_id;
    const number = (held.body.change_request as { number: number }).number;
    expect(alphaBlock(w).connectors).toEqual([CRM]);

    // Their next read is their suggestion's copy, not the head.
    const mine = await call(fx.as(w, writer.bearer), 'GET', configPath(w));
    expect(mine.body.suggestion).toEqual({ cr_id: crId, number, revision: 1 });
    expect((mine.body.block as Record<string, unknown>).connectors).toEqual([]);

    // A prompt change on that copy joins the suggestion (revision 2) and keeps the held change.
    const block = mine.body.block as { behavior?: Record<string, unknown> };
    const joined = await call(fx.as(w, writer.bearer), 'PUT', configPath(w), { ...block, behavior: { ...block.behavior, prompt: 'You are alpha, synthetic v2.' } });
    expect(joined.status).toBe(202);
    expect((joined.body.change_request as { cr_id: string }).cr_id).toBe(crId);
    const again = await call(fx.as(w, writer.bearer), 'GET', configPath(w));
    expect(again.body.suggestion).toEqual({ cr_id: crId, number, revision: 2 });
    expect((again.body.block as Record<string, unknown>).connectors).toEqual([]);
    expect(((again.body.block as { behavior: { prompt: string } }).behavior).prompt).toBe('You are alpha, synthetic v2.');

    // The owner still reads the head: the suggestion is the writer's.
    const head = await call(w, 'GET', configPath(w));
    expect(head.body.suggestion).toBeUndefined();
    expect((head.body.block as Record<string, unknown>).connectors).toEqual([CRM]);

    // Flag off: today's answer, with neither field, for every person (a member without the file read reads no agent: 404, as before).
    await setFlags(w, false);
    const answers = [];
    for (const token of [w.token, writer.bearer, reader.bearer]) {
      const off = await call(fx.as(w, token), 'GET', configPath(w));
      answers.push([off.status, 'access' in off.body, 'suggestion' in off.body]);
    }
    expect(answers).toEqual([[200, false, false], [404, false, false], [404, false, false]]);
  });
});

describe('a reader suggests (AD2: read makes a change request)', () => {
  test('a reader\'s level saves nothing: a prompt change is held (202), the head keeps its prompt, and the reader reads their suggestion back', async () => {
    const { w, reader } = await world();
    const first = await call(fx.as(w, reader.bearer), 'GET', configPath(w));
    expect(first.status).toBe(200);
    expect(first.body.access).toEqual({ level: 'read', saves: [] });

    const block = first.body.block as { behavior?: Record<string, unknown> };
    const held = await call(fx.as(w, reader.bearer), 'PUT', configPath(w), { ...block, behavior: { ...block.behavior, prompt: 'You are alpha, as a reader suggests.' } });
    expect(held.status).toBe(202);
    const crId = (held.body.change_request as { cr_id: string }).cr_id;
    expect(alphaBlock(w).prompt).toBe('You are alpha.');

    const mine = await call(fx.as(w, reader.bearer), 'GET', configPath(w));
    expect(mine.body.suggestion).toMatchObject({ cr_id: crId, revision: 1 });
    expect((mine.body.block as { behavior: { prompt: string } }).behavior.prompt).toBe('You are alpha, as a reader suggests.');
  });
});

describe('access removal (A7.7)', () => {
  test('removing the last account with `revoke` saves one version: the accounts and the grant together', async () => {
    const { w } = await world();
    const [crm] = await db.select({ id: connectors.connectorId }).from(connectors).where(and(eq(connectors.projectId, w.projectId), eq(connectors.slug, CRM)));
    const [shared] = await db
      .insert(connectorConnections)
      .values({ accountId: w.accountId, projectId: w.projectId, connectorId: crm!.id, ownerType: 'project', ownerId: null, label: 'Shared inbox', status: 'active' })
      .returning({ id: connectorConnections.connectionId });
    const accessPath = `/v1/connectors/projects/${w.projectId}/agents/alpha/access/${CRM}`;
    const given = await call(w, 'PUT', accessPath, { accounts: [{ connection_id: shared!.id, policy_set: null, default: true }] });
    expect(given.status).toBe(200);
    expect('revoked' in given.body).toBe(false);

    const mark = fake.writes.length;
    const removed = await call(w, 'PUT', accessPath, { accounts: [], revoke: { all_slugs: [CRM, 'kortix'] } });
    expect(removed.status).toBe(200);
    expect(removed.body.revoked).toBe(true);
    expect(fx.commitsSince(mark)).toHaveLength(1);
    const block = alphaBlock(w);
    expect(block.connectors).toEqual([]);
    expect(block.accounts).toBeUndefined();
  });
});
