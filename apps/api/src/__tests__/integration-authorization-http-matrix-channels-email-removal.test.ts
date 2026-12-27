import assert from 'node:assert/strict';
import { afterAll, beforeAll, expect, spyOn } from 'bun:test';
import { accountMembers, chatChannelBindings, chatInstalls, connectionCredentials, connectorConnections, connectorProjectPolicies, connectors } from '@kortix/db';
import { and, eq, sql } from 'drizzle-orm';
import { insertEmailInboxAccount, normalizeSenderPolicy, releaseEmailInbox, reserveEmailInbox } from '../channels/install-store';
import { config } from '../config';
import { db } from '../shared/db';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
import { createLocalGitUpstream } from './helpers/local-git-upstream';
import { insertIntoView } from './helpers/compat-views';

const upstream = createLocalGitUpstream('matrix-email-removal', { 'kortix.yaml': `kortix_version: 3
project:
  name: matrix-email-removal
connectors:
  - slug: kortix_email
    provider: channel
    platform: email
` });
const fetchBefore = globalThis.fetch;
const providerOrigin = new URL(config.RESEND_API_URL).origin;
let providerCalls = 0;
const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(
  (...args: Parameters<typeof fetch>) => {
    const [input] = args;
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin === providerOrigin) {
      providerCalls++;
      throw new Error('Attached inbox removal must not call Resend');
    }
    return fetchBefore(...args);
  },
  { preconnect: fetchBefore.preconnect },
));
// eslint-disable-next-line kortix-api/layers -- Run representative refusals over the assembled app's loopback listener.
const { app } = await import('../app');
let server: ReturnType<typeof Bun.serve>;
beforeAll(() => { server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: app.fetch }); });
afterAll(() => { server?.stop(true); fetchSpy.mockRestore(); upstream.remove(); });

async function verifyRemoval(cell: AuthorizationMatrixCell, legacy: boolean) {
  const operation = legacy ? 'channels.email.disconnect' : 'channels.email.inboxes.delete';
  const scope = { accountId: cell.accountId, projectId: cell.projectId };
  const [created] = await db.insert(connectors).values({ ...scope, slug: 'kortix_email', name: 'Email', providerType: 'channel', config: { platform: 'email' } })
    .onConflictDoNothing().returning({ connectorId: connectors.connectorId });
  const connector = created ?? (await db.select({ connectorId: connectors.connectorId }).from(connectors)
    .where(and(eq(connectors.projectId, cell.projectId), eq(connectors.slug, 'kortix_email'))))[0];
  assert(connector, 'Email connector exists');
  const { connectorId } = connector;

  async function seedInbox(email: string, ownerId: string | null = null, agentName = 'fixture-email-agent') {
    const inboxId = crypto.randomUUID();
    await reserveEmailInbox({ projectId: cell.projectId, inboxId, email, agentName });
    return insertEmailInboxAccount({
      ...scope, connectorId, ownerType: ownerId === null ? 'project' : 'member', ownerId,
      email, inboxId, agentName, displayName: null, senderPolicy: normalizeSenderPolicy(null),
      managed: false, createdByKortix: false, webhookId: null, apiKey: null, webhookSecret: null, createdBy: null,
    });
  }

  const first = await seedInbox('default@example.test');
  const second = await seedInbox('attached@example.test');
  const [target, other] = legacy ? [first, second] : [second, first];
  async function state(inbox: typeof target) {
    const [account] = await db.select({ status: connectorConnections.status, isDefault: connectorConnections.isDefault, metadata: connectorConnections.metadata })
      .from(connectorConnections).where(eq(connectorConnections.connectionId, inbox.connectionId));
    const credentials = await db.select({ connectionId: connectionCredentials.connectionId })
      .from(connectionCredentials).where(eq(connectionCredentials.connectionId, inbox.connectionId));
    const installs = await db.select().from(chatInstalls).where(and(eq(chatInstalls.projectId, cell.projectId), eq(chatInstalls.platform, 'email'), eq(chatInstalls.platformTeamId, inbox.inboxId)));
    const bindings = await db.select().from(chatChannelBindings).where(and(eq(chatChannelBindings.projectId, cell.projectId), eq(chatChannelBindings.platform, 'email'), eq(chatChannelBindings.platformTeamId, inbox.inboxId)));
    return { account, credentials, installs, bindings };
  }
  const targetBefore = await state(target);
  const otherBefore = await state(other);
  for (const [before, inbox] of [[targetBefore, target], [otherBefore, other]] as const) {
    expect(before.account).toMatchObject({ status: 'active', isDefault: inbox === first });
    expect(before.credentials).toHaveLength(1);
    expect(before.installs).toHaveLength(1);
    expect(before.bindings).toHaveLength(1);
  }
  async function assertUnchanged() {
    expect(await state(target)).toEqual(targetBefore);
    expect(await state(other)).toEqual(otherBefore);
  }

  const attempts = providerCalls;
  // The legacy success syncs the manifest, which replaces DB-only policies. Keep the
  // matrix's separately seeded rule for the next operation in this same cell.
  const nextRuleMatch = and(eq(connectorProjectPolicies.projectId, cell.projectId), eq(connectorProjectPolicies.match, 'kortix.channels.email.inboxes.delete'));
  const [nextRule] = legacy ? await db.select().from(connectorProjectPolicies).where(nextRuleMatch) : [];
  if (cell.caller === 'person' && cell.role === 'member' && cell.policy === 'allow') {
    const path = `/v1/workspaces/${cell.projectId}/channels/email/${legacy ? 'installation' : `inboxes/${target.connectionId}`}`;
    const wire = await fetch(new URL(path, server.url), { method: 'DELETE', headers: { authorization: `Bearer ${cell.token}` } });
    expect(wire.status).toBe(403);
    await wire.body?.cancel();
    await assertUnchanged();
  }
  const success = legacy ? { status: 'disconnected' } : { status: 'deleted', inbox_deleted: false };
  const boundaryRefused = ['named-agent', 'child', 'cron'].includes(cell.caller);
  const canWrite = !boundaryRefused && cell.caller !== 'service-account' && (cell.role === 'owner' || cell.role === 'manager');
  const response = await cell.request(operation, legacy ? undefined : { params: { connectionId: target.connectionId } });
  let removed = false;
  if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
  } else if (boundaryRefused) {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'agent_boundary', operation, source: 'boundary' });
  } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const id = await cell.approvalId(response, operation);
    expect(await cell.held(id)).toMatchObject({ state: 'held' });
    await assertUnchanged();
    expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role !== 'none') {
      await cell.runHeldCall(id);
      if (cell.decision === 'deny') expect(await cell.held(id)).toMatchObject({ state: 'cancelled' });
      else if (!canWrite) expect(await cell.held(id)).toMatchObject({ state: 'error', outcome: { message: expect.stringContaining('answered HTTP 403') } });
      else {
        expect(await cell.held(id)).toMatchObject({ state: 'ok', outcome: { output_preview: expect.stringContaining(JSON.stringify(success).slice(1, -1)) } });
        removed = true;
      }
    }
  } else {
    expect(response.status, operation).toBe(canWrite ? 200 : 403);
    const output = await response.json();
    if (canWrite) expect(output).toEqual(success);
    else expect(output.error ?? output.message).toBeTruthy();
    removed = canWrite;
  }

  if (removed) {
    const remaining = await state(target);
    expect(remaining.account).toMatchObject({ status: 'revoked', isDefault: false, metadata: { inbox_id: target.inboxId, revokedReason: 'inbox removed' } });
    expect(remaining.credentials).toEqual([]);
    expect(remaining.installs).toEqual([]);
    expect(remaining.bindings).toEqual([]);
    expect(await state(other)).toEqual({ ...otherBefore, account: { ...otherBefore.account, isDefault: true } });
  } else await assertUnchanged();
  expect(providerCalls).toBe(attempts);

  if (removed && nextRule) await db.insert(connectorProjectPolicies).values(nextRule).onConflictDoNothing();
  // Both operations run in the same project cell; reset this pair before the next contract.
  for (const inbox of [first, second]) {
    await releaseEmailInbox(cell.projectId, inbox.inboxId);
    await db.delete(connectorConnections).where(eq(connectorConnections.connectionId, inbox.connectionId));
  }

  if (legacy && cell.caller === 'named-agent' && cell.role === 'manager' && cell.policy === 'allow') {
    const otherMember = crypto.randomUUID();
    await db.execute(sql`insert into auth.users (id, email) values (${otherMember}::uuid, ${`${otherMember}@example.test`})`);
    await insertIntoView(db, accountMembers, { accountId: cell.accountId, userId: otherMember, accountRole: 'member' });
    // The global default belongs to this agent but is hidden from the caller.
    // The visible default answers as a different agent and must stay unchanged.
    const hidden = await seedInbox('hidden-agent@example.test', otherMember, 'fixture-agent');
    const visible = await seedInbox('visible-agent@example.test', cell.userId);
    const hiddenBefore = await state(hidden);
    const visibleBefore = await state(visible);
    const body = { sender_policy: { mode: 'restricted', allowed_emails: ['allowed@example.test'] } };
    try {
      for (const operation of ['channels.email.installation.update', 'channels.email.disconnect']) {
        const input = operation.endsWith('update') ? { body } : {};
        const direct = await fetch(new URL(`/v1/workspaces/${cell.projectId}/channels/email/installation`, server.url), {
          method: operation.endsWith('update') ? 'PATCH' : 'DELETE',
          headers: { authorization: `Bearer ${cell.token}`, 'content-type': 'application/json' },
          ...(operation.endsWith('update') ? { body: JSON.stringify(body) } : {}),
        });
        expect(await state(hidden)).toEqual(hiddenBefore);
        expect(await state(visible)).toEqual(visibleBefore);
        expect(direct.status).toBe(403);
        expect(await direct.json()).toMatchObject({ code: 'agent_boundary' });
        const connector = await cell.request('connectors.call', { body: {
          connector: 'kortix', action: operation, args: { workspaceId: cell.projectId, ...input },
        } });
        expect(await state(hidden)).toEqual(hiddenBefore);
        expect(await state(visible)).toEqual(visibleBefore);
        expect(connector.status).toBe(403);
        await connector.body?.cancel();
      }
      // A caller-visible inbox of this agent passes both adapters.
      await db.update(connectorConnections).set({ metadata: { ...visibleBefore.account.metadata, agent_name: 'fixture-agent' } })
        .where(eq(connectorConnections.connectionId, visible.connectionId));
      const ownUpdate = await cell.request('channels.email.installation.update', { body });
      expect(ownUpdate.status).toBe(200);
      expect(await ownUpdate.json()).toMatchObject({ connection_id: visible.connectionId, senderPolicy: { mode: 'restricted' } });
      const ownDisconnect = await cell.request('connectors.call', { body: {
        connector: 'kortix', action: 'channels.email.disconnect', args: { workspaceId: cell.projectId },
      } });
      expect(ownDisconnect.status).toBe(200);
      await ownDisconnect.body?.cancel();
      expect(await state(visible)).toMatchObject({ account: { status: 'revoked', isDefault: false }, credentials: [], installs: [], bindings: [] });
      expect(await state(hidden)).toEqual(hiddenBefore);
      expect(providerCalls).toBe(attempts);
    } finally {
      for (const inbox of [hidden, visible]) {
        await releaseEmailInbox(cell.projectId, inbox.inboxId);
        await db.delete(connectorConnections).where(eq(connectorConnections.connectionId, inbox.connectionId));
      }
      await db.execute(sql`delete from auth.users where id = ${otherMember}::uuid`);
    }
  }

  if (legacy && cell.caller === 'person' && cell.role === 'manager' && cell.policy === 'allow') {
    const otherMember = crypto.randomUUID();
    await db.execute(sql`insert into auth.users (id, email) values (${otherMember}::uuid, ${`${otherMember}@example.test`})`);
    await insertIntoView(db, accountMembers, { accountId: cell.accountId, userId: otherMember, accountRole: 'member' });
    const hidden = await seedInbox('private-first@example.test', otherMember);
    const visible = await seedInbox('private-second@example.test', otherMember);
    const hiddenBefore = await state(hidden);
    const visibleBefore = await state(visible);
    const installation = new URL(`/v1/workspaces/${cell.projectId}/channels/email/installation`, server.url);
    const headers = { authorization: `Bearer ${cell.token}`, 'content-type': 'application/json' };
    const patch = { sender_policy: { mode: 'restricted', allowed_emails: ['allowed@example.test'] } };
    try {
      const named = await cell.request('channels.email.inboxes.delete', { params: { connectionId: hidden.connectionId } });
      expect(named.status).toBe(404);
      await named.body?.cancel();
      const disconnect = await fetch(installation, { method: 'DELETE', headers });
      expect(disconnect.status).toBe(200);
      expect(await disconnect.json()).toEqual({ status: 'disconnected' });
      expect(await state(hidden)).toEqual(hiddenBefore);
      expect(await state(visible)).toEqual(visibleBefore);
      const update = await fetch(installation, { method: 'PATCH', headers, body: JSON.stringify(patch) });
      expect(update.status).toBe(404);
      await update.body?.cancel();

      // The older private inbox stays hidden; the caller can still manage their own.
      await db.update(connectorConnections).set({ ownerId: cell.userId, isDefault: true })
        .where(eq(connectorConnections.connectionId, visible.connectionId));
      const ownUpdate = await fetch(installation, { method: 'PATCH', headers, body: JSON.stringify(patch) });
      expect(ownUpdate.status).toBe(200);
      expect(await ownUpdate.json()).toMatchObject({ connection_id: visible.connectionId, senderPolicy: { mode: 'restricted', allowedEmails: ['allowed@example.test'] } });
      const ownDisconnect = await fetch(installation, { method: 'DELETE', headers });
      expect(ownDisconnect.status).toBe(200);
      expect(await ownDisconnect.json()).toEqual({ status: 'disconnected' });
      expect(await state(visible)).toMatchObject({ account: { status: 'revoked', isDefault: false }, credentials: [], installs: [], bindings: [] });
      expect(await state(hidden)).toEqual(hiddenBefore);
      expect(providerCalls).toBe(attempts);
    } finally {
      for (const inbox of [hidden, visible]) {
        await releaseEmailInbox(cell.projectId, inbox.inboxId);
        await db.delete(connectorConnections).where(eq(connectorConnections.connectionId, inbox.connectionId));
      }
      await db.execute(sql`delete from auth.users where id = ${otherMember}::uuid`);
    }
  }
}

registerAuthorizationMatrix('channels-email-removal', {
  'channels.email.disconnect': cell => verifyRemoval(cell, true),
  'channels.email.inboxes.delete': cell => verifyRemoval(cell, false),
}, { repoUrl: upstream.repoUrl, metadata: { experimental: { email_channel: true } } });
