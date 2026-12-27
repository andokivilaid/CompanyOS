/**
 * The `managed_pi` provider: a session's runtime is a Platinum Managed PI
 * session (feature flag `managed_pi`), not a sandbox running kortixd.
 *
 * create() makes, for this Kortix session:
 *   1. a Platinum secret holding the session's gateway credential (the egress
 *      proxy adds it to the model calls; the box never sees it);
 *   2. a Platinum agent whose model is the Kortix LLM gateway (OpenAI
 *      compatible), with that secret as its `model_secret`;
 *   3. a Platinum session of that agent. Its id is this provider's external id.
 *
 * Every daemon call (`/kortix/health`, `/kortix/runtime/*`) resolves through
 * resolveIngress() to the adapter in this API (apps/api/src/managed-pi/),
 * which answers the daemon contract from the Managed PI session. Callers keep
 * their code: the proxy, the prompt delivery, the event relay and the
 * transcript reads see a daemon.
 *
 * Platinum stops an idle session's sandbox and wakes it on the next message,
 * so start() and renewLifecycle() have nothing to do.
 */
import { config } from '../../../config';
import { forgetSession } from '../../../managed-pi/session';
import { logger } from '../../../lib/logger';
import { platformDefaultModelId } from '../../../llm-gateway/models/served-managed-models';
import { and, eq } from 'drizzle-orm';
import { sessionSandboxes } from '@kortix/db';
import { db } from '../../../shared/db';
import { serviceKeyForExternalId } from '../../service-key';
import type {
  CreateSandboxOpts,
  ProvisionResult,
  ProvisioningStatus,
  ProvisioningTraits,
  ResolvedEndpoint,
  ResolvedSandboxIngress,
  SandboxIngressRequest,
  SandboxIngressRoute,
  SandboxProvider,
  SandboxStatus,
} from '../contract';
import { ManagedPiHttpError, managedPiJson, type ManagedPiAgent, type ManagedPiSession } from './client';

/** The path prefix the adapter answers under (app.ts mounts it). */
export const MANAGED_PI_INGRESS_PREFIX = '/internal/managed-pi';

/** The adapter's origin: this API, on its own port. Every replica serves it. */
export function managedPiIngressUrl(externalId: string): string {
  return `http://127.0.0.1:${config.PORT}${MANAGED_PI_INGRESS_PREFIX}/${encodeURIComponent(externalId)}`;
}

/** MANAGED_PI_MODEL as a Platinum model, or null for the Kortix gateway. */
function ownModel(): { provider: string; id: string } | null {
  const raw = (config.MANAGED_PI_MODEL ?? '').trim();
  const slash = raw.indexOf('/');
  return slash > 0 && slash < raw.length - 1 ? { provider: raw.slice(0, slash), id: raw.slice(slash + 1) } : null;
}

/** Platinum names: lower case, digits and dashes. */
const platinumName = (sandboxId: string) => `kortix-${sandboxId.toLowerCase().replace(/[^a-z0-9-]/g, '-')}`.slice(0, 100);

/** What the session's agent says to the model: Kortix's own system prompt comes in stage 2. */
const STAGE1_SYSTEM =
  'You are a Kortix agent running in a Linux sandbox. Work in /workspace. Use your tools to act; answer concisely.';

export class ManagedPiProvider implements SandboxProvider {
  readonly name = 'managed_pi' as const;
  readonly provisioning: ProvisioningTraits = {
    async: false,
    stages: [{ id: 'creating', progress: 50, message: 'Starting the managed agent...' }],
  };
  // The ingress is this API itself; nothing to cache.
  readonly ingressCacheTtlMs = 0;

  async create(opts: CreateSandboxOpts): Promise<ProvisionResult> {
    const env = opts.envVars ?? {};
    const token = env.KORTIX_TOKEN;
    const gateway = env.KORTIX_LLM_BASE_URL;
    if (!token || !gateway) throw new Error('[managed_pi] create() needs KORTIX_TOKEN and KORTIX_LLM_BASE_URL');
    const own = ownModel();
    if (!own && !gateway.startsWith('https://')) {
      throw new Error(`[managed_pi] the model gateway must be https for a Platinum agent (got ${new URL(gateway).origin})`);
    }
    const name = platinumName(opts.sandboxId ?? opts.name);
    const secretName = `${name}-gateway`;
    // What this create made so far, undone in reverse when a later step fails.
    const made: { secretId?: string; agentId?: string; sessionId?: string } = {};
    try {
      if (!own) {
        // The session's gateway credential, spent only on the gateway's host, in
        // the Authorization header. A retried create replaces the one it left.
        await this.deleteSecretByName(secretName);
        const secret = await managedPiJson<{ id: string }>('/v1/secrets', {
          method: 'POST',
          body: JSON.stringify({ name: secretName, value: `Bearer ${token}`, allow: [new URL(gateway).hostname], headers: ['authorization'] }),
        });
        made.secretId = secret.id;
      }
      const agent = await managedPiJson<ManagedPiAgent>('/v1/agents', {
        method: 'POST',
        body: JSON.stringify({
          name,
          metadata: { kortix_sandbox_id: opts.sandboxId ?? '', kortix_account_id: opts.accountId },
          ...(own
            ? { model: own }
            : {
                model: { provider: 'kortix', id: platformDefaultModelId(), api: 'openai-completions', base_url: gateway.replace(/\/+$/, '') },
                model_secret: secretName,
              }),
          system: STAGE1_SYSTEM,
        }),
      });
      made.agentId = agent.id;
      const session = await managedPiJson<ManagedPiSession>('/v1/sessions', {
        method: 'POST',
        body: JSON.stringify({
          agent: { type: 'agent', id: agent.id, version: agent.version },
          title: opts.name,
          metadata: { kortix_sandbox_id: opts.sandboxId ?? '', ...(made.secretId ? { kortix_agent_secret: made.secretId } : {}) },
        }),
      });
      made.sessionId = session.id;
      logger.info('[managed_pi] session created', { sandboxId: opts.sandboxId, externalId: session.id, agentId: agent.id });
      return {
        externalId: session.id,
        baseUrl: managedPiIngressUrl(session.id),
        // Stored on the session_sandboxes row (activation keeps the result's
        // metadata): remove() deletes from these ids even when Platinum no
        // longer answers for the session.
        metadata: { managedPi: { agentId: agent.id, agentVersion: agent.version, secretId: made.secretId ?? null } },
      };
    } catch (err) {
      await undoCreate(made, opts.sandboxId);
      throw err;
    }
  }

  async ensureAppRuntimeStarted(): Promise<void> {
    // No App supervisor: a Managed PI session hosts no Kortix App.
  }

  async start(externalId: string): Promise<void> {
    // The wake (resume-stopped-sandbox.ts) waits for getStatus() to say running.
    // Platinum would wake a stopped session only on its next message, so start
    // it now: a restart builds its sandbox again on the same volumes (history
    // kept). A session that is not stopped is left alone.
    const id = encodeURIComponent(externalId);
    const s = await managedPiJson<ManagedPiSession>(`/v1/sessions/${id}`);
    if (s.worker_status !== 'stopped') return;
    await managedPiJson(`/v1/sessions/${id}/restart`, { method: 'POST', body: '{}' });
  }

  async renewLifecycle(): Promise<void> {
    // Platinum owns the idle stop of a Managed PI sandbox.
  }

  async stop(externalId: string): Promise<void> {
    try {
      await managedPiJson(`/v1/sessions/${encodeURIComponent(externalId)}/stop`, { method: 'POST' });
    } catch (err) {
      if (err instanceof ManagedPiHttpError && err.status === 404) return;
      throw err;
    }
  }

  async remove(externalId: string): Promise<void> {
    // The ids create() stored on the row first: they hold even when Platinum
    // has lost the session or does not answer for it.
    const stored = await storedManagedPiIds(externalId).catch(() => ({}) as StoredIds);
    let session: (ManagedPiSession & { metadata?: Record<string, string> }) | null = null;
    session = await managedPiJson<ManagedPiSession & { metadata?: Record<string, string> }>(`/v1/sessions/${encodeURIComponent(externalId)}`).catch(() => null);
    let sessionError: unknown = null;
    try {
      await managedPiJson(`/v1/sessions/${encodeURIComponent(externalId)}`, { method: 'DELETE' });
    } catch (err) {
      if (!(err instanceof ManagedPiHttpError && err.status === 404)) sessionError = err;
    }
    // The session's own agent and gateway secret go with it.
    const agentId = stored.agentId ?? session?.agent?.id ?? null;
    if (agentId) {
      await managedPiJson(`/v1/agents/${encodeURIComponent(agentId)}/archive`, { method: 'POST' }).catch((err) => {
        if (!(err instanceof ManagedPiHttpError && err.status === 404)) logger.warn('[managed_pi] could not archive the session agent', { externalId, error: String(err) });
      });
    }
    const secretId = stored.secretId ?? session?.metadata?.kortix_agent_secret ?? null;
    if (secretId) {
      await managedPiJson(`/v1/secrets/${encodeURIComponent(secretId)}`, { method: 'DELETE' }).catch((err) => {
        if (!(err instanceof ManagedPiHttpError && err.status === 404)) logger.warn('[managed_pi] could not delete the session gateway secret', { externalId, error: String(err) });
      });
    }
    // The session itself was not removed: the caller's removal lane retries.
    if (sessionError) throw sessionError;
    forgetSession(externalId);
  }

  async getStatus(externalId: string): Promise<SandboxStatus> {
    try {
      const s = await managedPiJson<ManagedPiSession>(`/v1/sessions/${encodeURIComponent(externalId)}`);
      return managedPiStatus(s.worker_status);
    } catch (err) {
      if (err instanceof ManagedPiHttpError && err.status === 404) return 'removed';
      return 'unknown';
    }
  }

  async resolveEndpoint(externalId: string): Promise<ResolvedEndpoint> {
    const ingress = await this.resolveIngress(externalId, { port: 8000, transport: 'http' });
    const headers: Record<string, string> = { ...ingress.headers, 'Content-Type': 'application/json' };
    // The adapter checks the session's service key, as kortixd does.
    const serviceKey = await serviceKeyForExternalId(externalId).catch(() => undefined);
    if (serviceKey) headers.Authorization = `Bearer ${serviceKey}`;
    return { url: ingress.url, headers };
  }

  routeIngress(request: SandboxIngressRequest): SandboxIngressRoute {
    return { effectivePort: request.port };
  }

  async resolveIngress(externalId: string, request: SandboxIngressRequest): Promise<ResolvedSandboxIngress> {
    // Only the daemon port exists, so the proxy's daemon-port checks apply to every
    // request. The caller adds the session's service key (Authorization), which the
    // adapter checks.
    if (request.port !== 8000) throw new Error(`[managed_pi] a Managed PI session serves only port 8000 (asked ${request.port})`);
    return { url: managedPiIngressUrl(externalId), headers: {}, effectivePort: request.port };
  }

  async ensureRunning(): Promise<void> {
    // A message wakes the session; nothing to start ahead of it.
  }

  async getProvisioningStatus(): Promise<ProvisioningStatus | null> {
    return null;
  }

  /** A retried create replaces the secret it made before. Pages through every secret of the org. */
  private async deleteSecretByName(name: string): Promise<void> {
    let cursor: string | null = null;
    for (let page = 0; page < 1_000; page++) {
      const q = new URLSearchParams({ limit: '200', ...(cursor ? { cursor } : {}) });
      const list: { items?: Array<{ id: string; name: string }>; cursor?: string | null } = await managedPiJson(`/v1/secrets?${q}`);
      const hit = list.items?.find((s) => s.name === name);
      if (hit) {
        await managedPiJson(`/v1/secrets/${encodeURIComponent(hit.id)}`, { method: 'DELETE' });
        return;
      }
      cursor = list.cursor ?? null;
      if (!cursor) return;
    }
  }
}

type StoredIds = { agentId?: string; secretId?: string };

/** The agent and secret ids create() stored on the session_sandboxes row (`metadata.managedPi`). */
async function storedManagedPiIds(externalId: string): Promise<StoredIds> {
  const [row] = await db
    .select({ metadata: sessionSandboxes.metadata })
    .from(sessionSandboxes)
    .where(and(eq(sessionSandboxes.externalId, externalId), eq(sessionSandboxes.provider, 'managed_pi')))
    .limit(1);
  const m = (row?.metadata as { managedPi?: { agentId?: unknown; secretId?: unknown } } | null)?.managedPi;
  return {
    ...(typeof m?.agentId === 'string' ? { agentId: m.agentId } : {}),
    ...(typeof m?.secretId === 'string' ? { secretId: m.secretId } : {}),
  };
}

/** A failed create removes what it made, newest first: session, agent, secret. Best effort, logged. */
async function undoCreate(made: { secretId?: string; agentId?: string; sessionId?: string }, sandboxId: string | undefined): Promise<void> {
  const steps: Array<[string, () => Promise<unknown>]> = [];
  if (made.sessionId) steps.push(['session', () => managedPiJson(`/v1/sessions/${encodeURIComponent(made.sessionId!)}`, { method: 'DELETE' })]);
  if (made.agentId) steps.push(['agent', () => managedPiJson(`/v1/agents/${encodeURIComponent(made.agentId!)}/archive`, { method: 'POST' })]);
  if (made.secretId) steps.push(['secret', () => managedPiJson(`/v1/secrets/${encodeURIComponent(made.secretId!)}`, { method: 'DELETE' })]);
  for (const [what, run] of steps) {
    await run().catch((err) => logger.warn('[managed_pi] could not undo a failed create', { sandboxId, what, error: String(err) }));
  }
}

/** Platinum's `worker_status` in Kortix's status words. Uncertainty is `unknown`, never a kill. */
export function managedPiStatus(workerStatus: string): SandboxStatus {
  switch (workerStatus) {
    case 'ready':
    case 'starting':
    case 'provisioning':
      return 'running';
    case 'stopped':
      return 'stopped';
    case 'deleting':
    case 'deleted':
      return 'removed';
    case 'failed':
      return 'terminal';
    default:
      return 'unknown';
  }
}
