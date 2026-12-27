/** LLM provider OAuth sign-in (ChatGPT via Codex and OpenCode Zen and Go via the OpenCode Console by device flow; a Google AI Ultra plan by a pasted redirect): start, poll or complete, status, disconnect. */
import { parseSharingIntent } from '../../connectors/share';
import { createHash, randomUUID } from 'node:crypto';
import { PROJECT_ACTIONS } from '../../iam';
import { auth, errors, json, lenientBody } from '../../openapi';
import { recordAuditEvent, runAuditedTransaction } from '../../shared/audit';
import { db } from '../../shared/db';
import { accountMemberRow } from '../../iam/membership-read';
import { pollCodexDeviceAuth, startCodexDeviceAuth } from '../codex-device-auth';
import {
  OPENCODE_CONSOLE_PROVIDERS,
  parseOpencodeLogin,
  pollOpencodeDeviceAuth,
  startOpencodeDeviceAuth,
} from '../../llm-gateway/credentials/opencode-console';
import { DeviceAuthUnavailableError } from '../../llm-gateway/credentials/codex-core';
import {
  completeGooglePlanSignIn,
  googlePlanClient,
  parseGooglePlanLogin,
  startGooglePlanSignIn,
} from '../../llm-gateway/credentials/google-plan';
import { requireFeatureFlag } from '../../feature-flags/http-gate';
import { resolveCatalogUpstream } from '../../llm-gateway/models/provider-registry';
import { requestPersonalOwner } from '../lib/personal-resources';
import {
  decryptProjectSecret,
  encryptProjectSecret,
  resolveProjectSecretForConsumer,
} from '../secrets';
import { propagateProjectSecretsToActiveSandboxes } from '../lib/sandbox-env-sync';
import { isGatewayManagedEnv } from '../../llm-gateway/sandbox-credentials';
import { createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { accountSecretGrants } from '@kortix/db';
import { reconnectProviderAccount, writeProviderAccount } from '../../secrets/provider-accounts';
import { deleteNamedCopiesOfLegacySecrets } from '../../secrets/llm-credential-ledger';
import { projectSecrets } from '@kortix/db';
import { and, eq, isNull, or, sql } from 'drizzle-orm';
import {
  loadProjectForUser,
  assertProjectCapability,
  projectCapabilityAllowed,
} from '../lib/access';
import { projectsApp } from '../lib/app';
import { parseOAuthStartRequest } from '../lib/provider-oauth-request';
import {
  CODEX_AUTH_JSON_SECRET_NAME,
  loadSecretViewsForUser,
  normalizeString,
} from '../lib/serializers';
import { readJsonObject } from '../../shared/http-body';
import { rethrowDatabaseError } from '../../shared/database-errors';
import { capturePersonEvent } from './product-events';
import { workspaceIdParam } from '../../shared/route-params';

// ─── Provider OAuth device flow (poll-based) ───────────────────────────────
//
// Connect a subscription-backed LLM provider (a ChatGPT Plus/Pro account via
// the OpenAI Codex device grant, or an OpenCode Console account for OpenCode
// Zen and Go) and save the resulting login as the provider's project secret. Only the LLM gateway can decrypt this
// value. The sandbox receives neither the token nor an opaque handle.
//
// Two quick, NON-streaming calls so they survive any edge (a long-lived
// streaming response gets reset by Cloudflare) and any replica:
//   POST …/oauth/:provider/start → kicks the device flow in a DETACHED
//        background task on this replica, returns the device challenge.
//   POST …/oauth/:provider/poll  → ANY replica reads the shared DB flow row;
//        once the user finishes authorizing, writes the secret and returns it.
// The in-flight flow lives in `kortix.oauth_provider_flows` (not replica
// memory), so start and poll need not hit the same pod. The detached task
// isn't tied to a client connection, so nothing the edge does can kill it.

// Kortix provider id → how its device flow runs and where the login is saved.
// `resourceProviderId` tags a named (pooled)
// connection. `secretName` is read lazily: the OpenCode names come from the
// runtime catalog (a Console login is stored as the provider's own key secret,
// see llm-gateway/credentials/opencode-console.ts).
type SignInResult = { status: 'failed'; error: string } | { status: 'authorized'; authJson: string };

interface OAuthProvider {
  label: string;
  secretName: string;
  resourceProviderId: string;
  start: () => Promise<{ verificationUrl: string; userCode: string | null; handle: string; intervalMs: number }>;
  /** A device flow: ask the provider whether the member approved yet. */
  poll?: (handle: string, userCode: string) => Promise<{ status: 'pending' } | SignInResult>;
  /** A redirect flow: exchange the address the member pasted after approving. */
  complete?: (handle: string, callback: string) => Promise<SignInResult>;
  /** Whether a stored value is this login (an OpenCode or Google key secret may hold a plain API key). */
  isLogin: (value: string) => boolean;
}

function oauthProvider(provider: string): OAuthProvider | null {
  if (provider === 'openai') {
    return {
      label: 'ChatGPT', secretName: CODEX_AUTH_JSON_SECRET_NAME, resourceProviderId: 'codex',
      start: async () => {
        const c = await startCodexDeviceAuth();
        return { verificationUrl: c.verificationUrl, userCode: c.userCode, handle: c.deviceAuthId, intervalMs: c.intervalMs };
      },
      poll: (handle, userCode) => pollCodexDeviceAuth({ deviceAuthId: handle, userCode }),
      isLogin: () => true,
    };
  }
  if (provider === 'google') {
    // A Google AI Ultra plan login, stored as the Gemini key secret. Off until
    // this deployment has its Google OAuth client.
    const client = googlePlanClient();
    const secretName = client ? resolveCatalogUpstream(provider)?.envVar : null;
    if (!client || !secretName) return null;
    return {
      label: 'Google AI Ultra', secretName, resourceProviderId: provider,
      start: async () => {
        const started = startGooglePlanSignIn(client);
        return { verificationUrl: started.authorizeUrl, userCode: null, handle: started.handle, intervalMs: 0 };
      },
      complete: (handle, callback) => completeGooglePlanSignIn(client, handle, callback),
      isLogin: (value) => parseGooglePlanLogin(value) !== null,
    };
  }
  const secretName = OPENCODE_CONSOLE_PROVIDERS[provider] ? resolveCatalogUpstream(provider)?.envVar : null;
  if (!secretName) return null;
  return {
    label: 'OpenCode', secretName, resourceProviderId: provider,
    start: async () => {
      const c = await startOpencodeDeviceAuth();
      return { verificationUrl: c.verificationUrl, userCode: c.userCode, handle: c.deviceCode, intervalMs: c.intervalMs };
    },
    poll: (handle) => pollOpencodeDeviceAuth(handle),
    isLogin: (value) => parseOpencodeLogin(value) !== null,
  };
}

// How long the encrypted flow handle stays valid (OpenAI expires the device
// code on its side too; this just bounds the opaque handle clients hold).
const DEVICE_AUTH_TTL_MS = 15 * 60 * 1000;
// Floor for the client poll cadence (OpenAI returns its own suggested interval).
const OAUTH_POLL_INTERVAL_MS = 3000;

/** A stable named-account id for one device flow (its device code), as a UUID. */
function flowSecretId(deviceCode: string): string {
  const hex = createHash('sha256').update(`provider-oauth-flow:${deviceCode}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** A named connection only its owner can use: private, or restricted to the owner
 * alone. Anything wider shares a credential, which is a project secret write. */
function sharingIsOwnerOnly(sharing: ReturnType<typeof parseSharingIntent> | undefined, ownerId: string): boolean {
  if (sharing?.mode === 'private') return true;
  return sharing?.mode === 'members' && !sharing.groupIds?.length &&
    (sharing.memberIds ?? []).every((memberId) => memberId === ownerId);
}

const accountKind = (cfg: OAuthProvider) => ({ providerId: cfg.resourceProviderId, name: cfg.secretName, label: cfg.label });

// Best-effort token expiry (ms remaining) from a stored auth.json, for display.
function authExpiresInMs(authJson: string): number | null {
  try {
    const parsed = JSON.parse(authJson);
    // An OpenCode Console login is flat: { type, access, expires, ... }.
    if (typeof parsed?.expires === 'number') return Math.max(0, parsed.expires - Date.now());
    // opencode auth.json is keyed by provider: { openai: { expires, ... } }.
    for (const entry of Object.values(parsed ?? {})) {
      const expires = (entry as { expires?: unknown })?.expires;
      if (typeof expires === 'number' && Number.isFinite(expires)) {
        return Math.max(0, expires - Date.now());
      }
    }
  } catch {
    // not parseable / no expiry — treat as unknown
  }
  return null;
}

type LoadedProject = NonNullable<Awaited<ReturnType<typeof loadProjectForUser>>>;

/** A sealed sign-in flow: `d` the provider handle, `u` the device user code (null for a redirect flow). */
interface FlowState {
  p?: string; d: string; u?: string | null; s?: unknown; uid?: string; e?: number; i?: number; l?: string; rid?: string; rc?: number;
}

/** The 403 when a flagged sign-in is off for this project, else null. */
function flagOff(c: Context, loaded: LoadedProject, provider: string) {
  return provider === 'google' ? requireFeatureFlag(c, loaded.row.metadata, 'google_ai_ultra') : null;
}

/**
 * Opens the flow handle `start` sealed. Only the member who started it may
 * continue it, only for the provider it was started for (handles sealed
 * before `p` existed are ChatGPT), and only before it expires.
 */
async function openFlow(
  loaded: LoadedProject, projectId: string, provider: string, flowId: string,
): Promise<FlowState | { status: 'expired' } | { status: 'failed'; error: string }> {
  // The key is project-scoped, so a handle from another project — or a
  // tampered one — simply won't decrypt → expired.
  let state: Partial<FlowState>;
  try {
    state = JSON.parse(decryptProjectSecret(projectId, flowId));
  } catch {
    return { status: 'expired' };
  }
  if (
    !state.d || (state.p ?? 'openai') !== provider ||
    state.uid !== loaded.userId ||
    typeof state.e !== 'number' || Date.now() > state.e
  ) {
    return { status: 'expired' };
  }
  if ((state.l || state.rc) && state.rid) {
    const [member] = await accountMemberRow(loaded.row.accountId, loaded.userId);
    if (!member) return { status: 'failed', error: 'Account membership is required' };
  }
  return { ...state, d: state.d };
}

/** Persists an authorized sign-in as the flow asked: reconnect, a new named account, or the legacy unnamed login. Returns the response body. */
async function saveSignIn(
  c: Context, loaded: LoadedProject, projectId: string, provider: string, cfg: OAuthProvider, state: FlowState, authJson: string,
) {
  if (state.rc && state.rid) {
    const reconnected = await reconnectProviderAccount({
      secretId: state.rid, accountId: loaded.row.accountId, userId: loaded.userId,
      projectId, value: authJson, kind: accountKind(cfg),
    });
    if (!reconnected) {
      return { status: 'failed', error: `This ${cfg.label} account is no longer available. Add it again.` };
    }
    capturePersonEvent(c, loaded, projectId, 'provider_configured', { provider: String(provider), method: 'oauth' });
    return { status: 'success', credential: {
      provider_id: cfg.resourceProviderId, secret_id: reconnected.secretId, label: reconnected.label,
      expires_in_ms: authExpiresInMs(authJson), updated_at: new Date().toISOString(),
    } };
  }

  // The sealed resource id makes a completed device flow idempotent. A new
  // device flow gets a new resource; it never overwrites another user's login.
  if (state.l && state.rid) {
    const secretId = await writeProviderAccount({
      secretId: state.rid, accountId: loaded.row.accountId, userId: loaded.userId,
      label: state.l, value: authJson, projectId, kind: accountKind(cfg),
      sharing: state.s ? (parseSharingIntent(state.s, loaded.userId) ?? undefined) : undefined,
    });
    capturePersonEvent(c, loaded, projectId, 'provider_configured', { provider: String(provider), method: 'oauth' });
    return { status: 'success', credential: {
      provider_id: cfg.resourceProviderId, secret_id: secretId, label: state.l,
      expires_in_ms: authExpiresInMs(authJson), updated_at: new Date().toISOString(),
    } };
  }

  // No label sent (an older client): the login is still a named account,
  // the one store of provider credentials (secrets/llm-credential-move.ts),
  // with the product's name as its label. `sharing` keeps its old meaning:
  // none or `project` is the whole workspace, `private` only the caller.
  const sharing = state.s ? (parseSharingIntent(state.s, loaded.userId) ?? undefined) : undefined;
  await writeProviderAccount({
    // One id per device flow, so a repeated completion writes one row.
    secretId: flowSecretId(state.d), accountId: loaded.row.accountId, userId: loaded.userId,
    label: cfg.label, value: authJson, projectId, kind: accountKind(cfg), sharing,
  });

  capturePersonEvent(c, loaded, projectId, 'provider_configured', { provider: String(provider), method: 'oauth' });
  return {
    status: 'success',
    credential: {
      provider_id: provider,
      expires_in_ms: authExpiresInMs(authJson),
      updated_at: new Date().toISOString(),
    },
  };
}

export function registerProviderOauthRoutes(): void {
  // ─── POST /v1/projects/:projectId/oauth/:provider/start ────────────────────
  // Kick the device flow in a detached background task; return the challenge.
  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/oauth/{provider}/start',
      operationId: 'oauth.provider_logins.start',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_SECRET_WRITE,
      'x-kortix-exposure': 'human',
      tags: ['secrets'],
      summary: 'Start an LLM provider OAuth login',
      ...auth,
        request: {
          params: z.object({ workspaceId: z.string(), provider: z.string() }),
          body: { content: { 'application/json': { schema: lenientBody({
              resource_label: z.string().optional().openapi({ description: 'Label of the connection.' }),
              resource_id: z.string().optional().openapi({ description: 'Existing connection to re-authorize.' }),
              sharing: z.record(z.string(), z.any()).optional().openapi({ description: 'Who can use the connection.' }),
            }) } } },
        },
      responses: {
          200: json(z.any(), 'Device challenge'),
          ...errors(400, 401, 403, 404, 502, 503),
      },
    }),
    async (c) => {
    const projectId = workspaceIdParam(c);
    const provider = c.req.param('provider');
    const body = await readJsonObject(c);
    const loaded = await loadProjectForUser(c, projectId, 'read');
    if (!loaded) return c.json({ error: 'Not found' }, 404);
    const off = flagOff(c, loaded, provider);
    if (off) return off;

    const cfg = oauthProvider(provider);
    if (!cfg) {
      return c.json({ error: `OAuth device flow is not available for "${provider}"` }, 400);
    }

    const parsed = await parseOAuthStartRequest(c, body, cfg, loaded, projectId);
    if ('response' in parsed) return parsed.response;
    const { resourceLabel, resourceId, sharing } = parsed.request;
    // A shared credential is a project SECRET WRITE (the device flow persists it
    // via writeOAuthLoginSecret on poll). Gate on the leaf so a custom role can
    // withhold it and the agent-grant fold applies — closing the gap where the
    // flow wrote a shared credential behind only loadProjectForUser('read'). A
    // private (owner-only) credential is the member's own, so read still suffices.
    // A named account restricted to its owner alone is owner-only too, however
    // the client spells it; so is reconnecting your own account. The legacy
    // unnamed login treats `members` as shared, so this applies to named ones only.
    // The poll step is reachable only with the project-key-encrypted flow handle
    // minted here, so gating start transitively protects the write on poll.
    const ownerOnly = resourceId !== null ||
      (resourceLabel !== null && sharingIsOwnerOnly(sharing, loaded.userId));
    if (sharing?.mode !== 'private' && !ownerOnly) {
      await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_SECRET_WRITE);
    }

    // Request a device code straight from the provider — a couple HTTPS calls, no
    // subprocess, no server-side flow record. Everything `poll` needs is sealed
    // into the opaque `flow_id` (encrypted with the project key), so any replica
    // can serve any poll and there's nothing to leak or OOM.
    let challenge;
    try {
      challenge = await cfg.start();
    } catch (err) {
      rethrowDatabaseError(err);
      // The provider's outage: a typed 503 the SDK shows and does not report.
      if (err instanceof DeviceAuthUnavailableError) {
        c.header('Retry-After', '30');
        return c.json({ error: err.message, code: 'provider_auth_unavailable' }, 503);
      }
      return c.json({
        error: err instanceof Error ? err.message : `Failed to start ${cfg.label} authorization`,
      }, 502);
    }

    const expiresAt = Date.now() + DEVICE_AUTH_TTL_MS;
    const flowId = encryptProjectSecret(
      projectId,
      JSON.stringify({
        p: provider,
        d: challenge.handle,
        u: challenge.userCode,
        s: sharing ?? null,
        uid: loaded.userId,
        ...(resourceLabel === null ? {} : { l: resourceLabel, rid: randomUUID() }),
        ...(resourceId === null ? {} : { rid: resourceId, rc: 1 }),
        e: expiresAt,
        i: Math.max(challenge.intervalMs, OAUTH_POLL_INTERVAL_MS),
      }),
    );

    return c.json({
      flow_id: flowId,
      verification_url: challenge.verificationUrl,
      user_code: challenge.userCode,
      expires_at: expiresAt,
      interval_ms: Math.max(challenge.intervalMs, OAUTH_POLL_INTERVAL_MS),
    });
  },
  );

  // ─── POST /v1/projects/:projectId/oauth/:provider/poll ─────────────────────
  // Any replica: read the shared flow row; on success persist the secret.
  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/oauth/{provider}/poll',
      operationId: 'oauth.provider_logins.poll',
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'human',
      tags: ['secrets'],
      summary: 'Poll an LLM provider OAuth login',
      ...auth,
        request: {
          params: z.object({ workspaceId: z.string(), provider: z.string() }),
          body: { content: { 'application/json': { schema: lenientBody({
              flow_id: z.string().openapi({ description: 'Flow id returned by start.' }),
            }) } } },
        },
      responses: {
          200: json(z.any(), 'Poll result'),
          ...errors(400, 401, 404),
      },
    }),
    async (c) => {
    const projectId = workspaceIdParam(c);
    const provider = c.req.param('provider');
    const body = await readJsonObject(c);
    const loaded = await loadProjectForUser(c, projectId, 'read');
    if (!loaded) return c.json({ error: 'Not found' }, 404);

    const flowId = normalizeString(body.flow_id);
    if (!flowId) return c.json({ error: 'flow_id is required' }, 400);
    const cfg = oauthProvider(provider);
    if (!cfg?.poll) return c.json({ error: `OAuth device flow is not available for "${provider}"` }, 400);
    const state = await openFlow(loaded, projectId, provider, flowId);
    if ('status' in state) return c.json(state);
    if (!state.u) return c.json({ status: 'expired' });

    const result = await cfg.poll(state.d, state.u);
    if (result.status === 'pending') {
      // Never ask a client to poll faster than the provider's own interval: the
      // CLI adopts next_poll_ms, and 3 s against OpenCode's 5 s broke dev sign-in.
      return c.json({ status: 'pending', next_poll_ms: Math.max(state.i ?? 0, OAUTH_POLL_INTERVAL_MS) });
    }
    if (result.status === 'failed') {
      return c.json({ status: 'failed', error: result.error });
    }
    return c.json(await saveSignIn(c, loaded, projectId, provider, cfg, state, result.authJson));
  },
  );

  // ─── POST /v1/projects/:projectId/oauth/:provider/complete ─────────────────
  // A redirect sign-in (Google AI Ultra): the member pastes the address the
  // provider sent the browser to after approving. Any replica; persists the
  // secret on success. A failure stores nothing.
  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/oauth/{provider}/complete',
      operationId: 'oauth.provider_logins.complete',
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'human',
      tags: ['secrets'],
      summary: 'Complete an LLM provider OAuth login with the pasted redirect',
      ...auth,
        request: {
          params: z.object({ workspaceId: z.string(), provider: z.string() }),
          body: { content: { 'application/json': { schema: lenientBody({
              flow_id: z.string().openapi({ description: 'Flow id returned by start.' }),
              callback_url: z.string().openapi({ description: 'The address the provider opened after the approval.' }),
            }) } } },
        },
      responses: {
          200: json(z.any(), 'Sign-in result'),
          ...errors(400, 401, 403, 404),
      },
    }),
    async (c) => {
    const projectId = workspaceIdParam(c);
    const provider = c.req.param('provider');
    const body = await readJsonObject(c);
    const loaded = await loadProjectForUser(c, projectId, 'read');
    if (!loaded) return c.json({ error: 'Not found' }, 404);
    const off = flagOff(c, loaded, provider);
    if (off) return off;

    const flowId = normalizeString(body.flow_id);
    if (!flowId) return c.json({ error: 'flow_id is required' }, 400);
    const callback = normalizeString(body.callback_url);
    if (!callback) return c.json({ error: 'callback_url is required' }, 400);
    const cfg = oauthProvider(provider);
    if (!cfg?.complete) return c.json({ error: `OAuth redirect sign-in is not available for "${provider}"` }, 400);
    const state = await openFlow(loaded, projectId, provider, flowId);
    if ('status' in state) return c.json(state);

    const result = await cfg.complete(state.d, callback);
    if (result.status === 'failed') return c.json({ status: 'failed', error: result.error });
    return c.json(await saveSignIn(c, loaded, projectId, provider, cfg, state, result.authJson));
  },
  );

  // ─── GET /v1/projects/:projectId/oauth ─────────────────────────────────────
  // List configured OAuth credentials (derived from the saved project secrets).
  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/oauth',
      operationId: 'oauth.provider_logins.list',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_CONNECTOR_READ,
      'x-kortix-exposure': 'agent',
      tags: ['secrets'],
      summary: 'List connected LLM provider logins',
      ...auth,
        request: { params: z.object({ workspaceId: z.string() }) },
      responses: {
          200: json(z.any(), 'Configured OAuth credentials'),
          ...errors(401, 404),
      },
    }),
    async (c) => {
    const projectId = workspaceIdParam(c);
    const loaded = await loadProjectForUser(c, projectId, 'read');
    if (!loaded) return c.json({ error: 'Not found' }, 404);
    await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_CONNECTOR_READ);

    const items: Array<{ provider_id: string; expires_in_ms: number | null; updated_at: string }> = [];
    for (const providerId of ['openai', ...Object.keys(OPENCODE_CONSOLE_PROVIDERS)]) {
      const cfg = oauthProvider(providerId);
      if (!cfg) continue;
      const credential = await resolveProjectSecretForConsumer({
        projectId,
        accountId: loaded.row.accountId,
        actorUserId: loaded.userId,
        principalUserId: await requestPersonalOwner(c, loaded),
        name: cfg.secretName,
        consumer: 'llm_gateway',
      });
      // An OpenCode key secret holding a plain API key is not a login.
      if (!credential || !cfg.isLogin(credential.value)) continue;
      items.push({
        provider_id: providerId,
        expires_in_ms: authExpiresInMs(credential.value),
        updated_at: credential.updatedAt.toISOString(),
      });
    }

    return c.json({ items });
  },
  );

  // ─── DELETE /v1/projects/:projectId/oauth/:provider ────────────────────────
  // Remove an OAuth credential (deletes the backing secret).
  // The login can be a per-user PRIVATE row (`owner_user_id` set) or the shared
  // project row. The delete covers exactly the rows `loadSecretViewsForUser`
  // shows the caller: the caller's own private rows, plus the shared row when
  // the caller may manage shared secrets. Another member's private login is
  // never touched.
  projectsApp.openapi(
    createRoute({
      method: 'delete',
      path: '/{workspaceId}/oauth/{provider}',
      operationId: 'oauth.provider_logins.delete',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_CONNECTOR_WRITE,
      'x-kortix-exposure': 'agent',
      tags: ['secrets'],
      summary: 'Disconnect an LLM provider login',
      ...auth,
        request: { params: z.object({ workspaceId: z.string(), provider: z.string() }) },
      responses: {
          200: json(z.any(), 'OK'),
          ...errors(401, 403, 404),
      },
    }),
    async (c) => {
    const projectId = workspaceIdParam(c);
    const provider = c.req.param('provider');
    const loaded = await loadProjectForUser(c, projectId, 'read');
    if (!loaded) return c.json({ error: 'Not found' }, 404);
    await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_CONNECTOR_WRITE);

    const cfg = oauthProvider(provider);
    if (!cfg) return c.json({ error: 'Not found' }, 404);

    // Same test the GET secrets route uses for `can_manage_shared`.
    const canManageShared = await projectCapabilityAllowed(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_SECRET_WRITE);
    const ownPrivate = eq(projectSecrets.ownerUserId, loaded.userId);

    await runAuditedTransaction(
      async (tx) => {
        const removed = await tx
          .delete(projectSecrets)
          .where(
            and(
              eq(projectSecrets.projectId, projectId),
              eq(projectSecrets.name, cfg.secretName),
              canManageShared ? or(ownPrivate, isNull(projectSecrets.ownerUserId)) : ownPrivate,
            ),
          )
          .returning({ secretId: projectSecrets.secretId });
        // A login the backfill moved lives on as a named account: disconnect
        // that copy too, or the old client's disconnect changes nothing.
        await deleteNamedCopiesOfLegacySecrets(tx, loaded.row.accountId, removed.map((row) => row.secretId));
      },
      () => ({
        accountId: loaded.row.accountId,
        projectId,
        actorUserId: loaded.userId,
        actorType: 'human',
        source: 'api',
        action: 'secret.oauth.disconnected',
        resourceType: 'project_secret',
        metadata: {
          identifier: cfg.secretName,
          consumer: 'llm_gateway',
          scope: canManageShared ? 'own_private_and_shared' : 'own_private',
        },
      }),
    );
    void propagateProjectSecretsToActiveSandboxes(projectId, { refreshModels: isGatewayManagedEnv(cfg.secretName) });

    return c.json({ ok: true });
  },
  );
}
