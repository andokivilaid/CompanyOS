// A subscription login stored in place of a provider's API key: an OpenCode
// Console login (opencode-console.ts) or a Google AI Ultra plan login
// (google-plan.ts). The gateway refreshes it before it expires, once per
// secret at a time, writes the refreshed login back where it was read, and
// audits every refresh. A refusal that only a new sign-in fixes marks the
// named account for reconnection.

import { createHash } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { accountSecretResources, projectSecrets } from '@kortix/db';
import { db } from '../../shared/db';
import { decryptProjectSecret, encryptProjectSecret } from '../../projects/secrets/envelope';
import { decryptAccountSecret } from '../../secrets/account-resource';
import { recordAuditEvent } from '../../shared/audit';
import { writeRotatedAccountLogin } from './rotating-login-write';
import { legacySecretNotMoved } from '../../secrets/llm-credential-ledger';

export type FetchImpl = (input: string, init?: RequestInit) => Promise<Response>;
export const defaultFetch: FetchImpl = (input, init) => fetch(input, init);

export interface StoredLogin {
  access: string;
  refresh: string;
  /** Epoch ms when `access` expires. */
  expires: number;
}

/** What one provider refresh call returned. */
export type LoginRefresh<L> =
  | { ok: true; status: number; next: L }
  | { ok: false; status: number; code?: string; permanent: boolean };

/** One kind of stored login: how to read it and how its provider refreshes it. */
export interface StoredLoginKind<L extends StoredLogin> {
  /** `metadata.login` of the refresh audit events. */
  audit: string;
  /** Whether a named account of this provider may hold this login. */
  isProvider: (providerId: string) => boolean;
  /** Refresh once `expires` is this close. */
  refreshWindowMs: number;
  parse: (value: string) => L | null;
  refresh: (login: L, fetchImpl: FetchImpl) => Promise<LoginRefresh<L>>;
  /** The error a failed refresh throws. Never carries a token. */
  failure: (code: string | undefined, status: number) => Error;
}

export interface StoredLoginRow {
  storage: 'project' | 'account_resource';
  accountId: string;
  projectId: string;
  secretId: string;
  value: string;
  sessionId?: string | null;
  actorUserId: string;
}

async function refreshAndPersist<L extends StoredLogin>(
  kind: StoredLoginKind<L>, row: StoredLoginRow, current: L, fetchImpl: FetchImpl,
): Promise<L> {
  const result = await kind.refresh(current, fetchImpl);
  if (!result.ok) {
    if (result.permanent && row.storage === 'account_resource') {
      await db.update(accountSecretResources)
        .set({ needsReauthAt: sql`coalesce(${accountSecretResources.needsReauthAt}, now())` })
        .where(and(eq(accountSecretResources.accountId, row.accountId), eq(accountSecretResources.secretId, row.secretId)))
        .catch(() => undefined);
    }
    await recordRefreshAudit(kind, row, 'failure', result.status, result.code);
    throw kind.failure(result.code, result.status);
  }
  const value = JSON.stringify(result.next);
  // A provider may rotate the refresh token, so the refreshed login can be the
  // only one that works. It lands on the row by secret_id, sealed for the
  // account that holds it now (a move may have re-sealed it meanwhile), unless
  // the row no longer carries the refresh token used here (a reconnect, a
  // split placeholder).
  if (row.storage === 'account_resource') {
    await writeRotatedAccountLogin({
      secretId: row.secretId,
      usedRefresh: current.refresh,
      refreshOf: (stored) => kind.parse(stored)?.refresh,
      value,
    });
  } else {
    await db.update(projectSecrets)
      .set({ valueEnc: encryptProjectSecret(row.projectId, value), updatedAt: new Date() })
      .where(eq(projectSecrets.secretId, row.secretId));
  }
  await recordRefreshAudit(kind, row, 'success', result.status);
  return result.next;
}

async function recordRefreshAudit<L extends StoredLogin>(
  kind: StoredLoginKind<L>, row: StoredLoginRow, outcome: 'success' | 'failure', status: number, code?: string,
) {
  await recordAuditEvent({
    accountId: row.accountId,
    projectId: row.projectId,
    sessionId: row.sessionId ?? null,
    actorUserId: row.actorUserId,
    actorType: row.sessionId ? 'agent' : 'human',
    source: 'llm_gateway',
    ...(outcome === 'failure' ? { outcome: 'failure' as const } : {}),
    action: outcome === 'success' ? 'secret.consumer.refreshed' : 'secret.consumer.refresh_failed',
    resourceType: row.storage === 'account_resource' ? 'account_secret_resource' : 'project_secret',
    resourceId: row.secretId,
    metadata: { consumer: 'llm_gateway', login: kind.audit, upstream_status: status, ...(code ? { error_code: code } : {}) },
  });
}

/**
 * The refresher of one kind of stored login. Concurrent requests for one
 * secret share one provider refresh on this replica: a second refresh would
 * spend a rotated refresh token. Another replica that races it loses on the
 * write (`writeRotatedAccountLogin` keeps the login whose refresh token it read).
 */
export function storedLoginRefresher<L extends StoredLogin>(kind: StoredLoginKind<L>) {
  const inflight = new Map<string, Promise<L>>();

  function refreshOnce(row: StoredLoginRow, current: L, fetchImpl: FetchImpl): Promise<L> {
    const pending = inflight.get(row.secretId) ?? refreshAndPersist(kind, row, current, fetchImpl)
      .finally(() => inflight.delete(row.secretId));
    inflight.set(row.secretId, pending);
    return pending;
  }

  return {
    /**
     * The login to send now: refreshed once it expires within the kind's
     * window. A failed refresh keeps serving a token that has not expired yet.
     */
    async resolve(row: StoredLoginRow, fetchImpl: FetchImpl = defaultFetch): Promise<L | null> {
      const login = kind.parse(row.value);
      if (!login) return null;
      if (login.expires - Date.now() > kind.refreshWindowMs) return login;
      try {
        return await refreshOnce(row, login, fetchImpl);
      } catch (err) {
        if (login.expires > Date.now()) return login;
        throw err;
      }
    },

    /**
     * After the provider refused `failedKeySha256` (401): the stored login when
     * another request already replaced it, else one forced refresh. Null when
     * the row is not this kind of login or the refresh fails.
     */
    async refreshRefused(
      input: { accountId: string; projectId: string; secretId: string; userId: string; sessionId: string | null; failedKeySha256: string },
      fetchImpl: FetchImpl = defaultFetch,
    ): Promise<L | null> {
      const row = await loadLoginRow(kind, input);
      const login = row && kind.parse(row.value);
      if (!row || !login) return null;
      if (sha256(login.access) !== input.failedKeySha256) return login;
      return refreshOnce(row, login, fetchImpl).catch(() => null);
    },
  };
}

async function loadLoginRow<L extends StoredLogin>(
  kind: StoredLoginKind<L>,
  input: { accountId: string; projectId: string; secretId: string; userId: string; sessionId: string | null },
): Promise<StoredLoginRow | null> {
  const base = { accountId: input.accountId, projectId: input.projectId, secretId: input.secretId, actorUserId: input.userId, sessionId: input.sessionId };
  const [resource] = await db.select({ valueEnc: accountSecretResources.valueEnc, providerId: accountSecretResources.providerId, needsReauthAt: accountSecretResources.needsReauthAt })
    .from(accountSecretResources)
    .where(and(eq(accountSecretResources.accountId, input.accountId), eq(accountSecretResources.secretId, input.secretId))).limit(1);
  if (resource) {
    if (!resource.providerId || !kind.isProvider(resource.providerId) || resource.needsReauthAt) return null;
    try {
      return { ...base, storage: 'account_resource', value: decryptAccountSecret(input.accountId, resource.valueEnc) };
    } catch {
      return null;
    }
  }
  const [secret] = await db.select({ valueEnc: projectSecrets.valueEnc })
    .from(projectSecrets)
    // A legacy login that moved to the named store is refreshed only there:
    // refreshing both copies would revoke one copy's rotated refresh token.
    .where(and(
      eq(projectSecrets.projectId, input.projectId), eq(projectSecrets.secretId, input.secretId),
      eq(projectSecrets.consumer, 'llm_gateway'), legacySecretNotMoved(projectSecrets.secretId),
    )).limit(1);
  if (!secret) return null;
  try {
    return { ...base, storage: 'project', value: decryptProjectSecret(input.projectId, secret.valueEnc) };
  } catch {
    return null;
  }
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
