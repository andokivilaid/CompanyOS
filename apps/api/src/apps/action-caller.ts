/**
 * Who called an App connector's action, told to the App.
 *
 * An agent runs an App's action through the connector gateway, which POSTs
 * straight to the App's machine (`callAppTarget`), past the App gate. That
 * request carried no identity, so an App could not tell whose work it was
 * doing. This module signs the same viewer header the gate adds to a proxied
 * request (`x-kortix-app-viewer`, ./viewer.ts): the person the agent acts
 * for, the agent beside them (./caller-identity.ts), and for the run of a
 * held call, the approval that let it through.
 *
 * The gateway already decided the call: the agent's connector rules (Allow,
 * Ask, Block, with `write` and `destructive` actions asking by default) and
 * the account's credential. This only names the caller. An App whose viewer is
 * `off` gets nothing, as on the proxy.
 */
import { accountTokens, apps } from '@kortix/db';
import { and, eq, isNull } from 'drizzle-orm';
import { logger } from '../lib/logger';
import { db } from '../shared/db';
import { resolveAppCaller, type AppCallerCredential } from './caller-identity';
import { APP_VIEWER_HEADER, appViewerSecret, encodeAppViewerContext, normalizeViewerTokenScope, resolveAppViewerIdentity, type AppViewerApproval } from './viewer';

export interface AppActionCaller {
  projectId: string;
  /** The App's slug. */
  app: string;
  /** The gateway principal's user: a person, a launcher, or a service account. */
  userId: string;
  /** The account token the caller presented, when it used one. */
  tokenId?: string | null;
  /** Set on the run of an approved held call. */
  approval?: AppViewerApproval | null;
}

/** The credential facts of the call: the token row when there is one, else the person. */
async function callerCredential(caller: AppActionCaller): Promise<AppCallerCredential> {
  if (!caller.tokenId) return { userId: caller.userId };
  const [row] = await db
    .select({
      userId: accountTokens.userId,
      serviceAccountId: accountTokens.serviceAccountId,
      sessionId: accountTokens.sessionId,
      onBehalfOfUserId: accountTokens.onBehalfOfUserId,
    })
    .from(accountTokens)
    .where(eq(accountTokens.tokenId, caller.tokenId))
    .limit(1);
  // No `account_tokens` row: a direct service-account bearer, whose id is the acting id.
  if (!row) return { userId: caller.userId, serviceAccount: true };
  return row;
}

/** The headers that name the caller to the App, or none. Never throws: a call is not refused for want of a name. */
export async function appActionCallerHeaders(caller: AppActionCaller): Promise<Record<string, string>> {
  try {
    const [app] = await db
      .select({
        appId: apps.appId,
        accountId: apps.accountId,
        projectId: apps.projectId,
        accessMode: apps.accessMode,
        createdBy: apps.createdBy,
        viewerTokenScope: apps.viewerTokenScope,
      })
      .from(apps)
      .where(and(eq(apps.projectId, caller.projectId), eq(apps.slug, caller.app), isNull(apps.deletedAt)))
      .limit(1);
    if (!app || normalizeViewerTokenScope(app.viewerTokenScope) === 'off') return {};
    const credential = await callerCredential(caller);
    if (credential.serviceAccount) return {};
    const named = await resolveAppCaller(app, credential);
    const identity = named.personUserId
      ? await resolveAppViewerIdentity(named.personUserId, app.accountId)
      : { email: null, name: null, picture: null, groupIds: [], groups: [], role: null };
    return {
      [APP_VIEWER_HEADER]: encodeAppViewerContext(
        {
          appId: app.appId,
          userId: named.subjectUserId,
          email: identity.email,
          name: identity.name ?? null,
          picture: identity.picture ?? null,
          groupIds: identity.groupIds,
          groups: identity.groups ?? [],
          role: identity.role ?? null,
          projectId: app.projectId,
          accountId: app.accountId,
          accessMode: app.accessMode,
          agent: named.agent,
          approval: caller.approval ?? null,
        },
        appViewerSecret(app.appId),
      ),
    };
  } catch (error) {
    logger.warn('[apps] could not name the caller of an App action', { app: caller.app, error: String(error) });
    return {};
  }
}
