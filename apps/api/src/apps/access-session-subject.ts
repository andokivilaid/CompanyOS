/**
 * Who an App access link (`POST .../apps/:appId/access-session`) names, and
 * whether that caller may open the App.
 *
 * The link names the caller the App would be told about (./caller-identity.ts):
 * a person names themselves; My Kortix names its person while that person
 * drives it; an agent names itself (its service account). The decision is
 * made for that same caller: an agent opens a gated App by its own access,
 * exactly as the gate judges its bearer (`agentLinkMayOpen`), never by the
 * access of the person it acts for. An agent's link carries its session
 * token, so the gate judges the agent again on every request.
 */
import type { Context } from 'hono';
import { actingTokenId, type Actor } from '../iam/actor';
import { requestAccessFields } from '../iam/request-access';
import { actorOf } from '../middleware/actor';
import { getRequestOnBehalfOf } from '../middleware/on-behalf-of';
import type { AppEnv } from '../types';
import { appAccessibleToUser } from './access';
import { callerCredentialOf, resolveAppCaller } from './caller-identity';
import { agentLinkMayOpen, type AppAccessRow } from './public-proxy-access';

export type AccessSessionSubject = { subjectUserId: string | null; actingTokenId?: string } | Response;

export async function accessSessionSubject(
  c: Context<AppEnv>,
  row: AppAccessRow & { slug: string },
  loaded: { userId: string; actor?: Actor | null },
): Promise<AccessSessionSubject> {
  const gated = row.accessMode !== 'public' && row.accessMode !== 'password';
  const actor = loaded.actor ?? (await actorOf(c, row.accountId));
  const caller = await resolveAppCaller(row, await callerCredentialOf(actor, getRequestOnBehalfOf(c)));
  // A person, or a bot (a direct service-account bearer): its own credential decides.
  if (!caller.agent || actor.credential.kind === 'service_account') {
    if (gated && !(await appAccessibleToUser(row, loaded.userId))) {
      const ask = requestAccessFields('app', row.slug);
      return c.json({ error: 'App access denied', code: 'app_access_denied', message: `You cannot open this App. A workspace admin or the App's managers can add you. Ask for it: ${ask.ask}`, ...ask }, 403);
    }
    return { subjectUserId: loaded.userId };
  }
  // My Kortix for its person, who `resolveAppCaller` found may open it.
  if (caller.personUserId) return { subjectUserId: caller.personUserId };
  const tokenId = actingTokenId(actor);
  if (caller.agent && tokenId && caller.agent.serviceAccountId) {
    if (gated && !(await agentLinkMayOpen(row, tokenId))) {
      return c.json(
        {
          error: `This agent has no access to the App ${row.slug}. Ask for it: ${requestAccessFields('app', row.slug).ask}`,
          code: 'agent_app_not_granted',
          ...requestAccessFields('app', row.slug),
        },
        403,
      );
    }
    return { subjectUserId: caller.agent.serviceAccountId, actingTokenId: tokenId };
  }
  // My Kortix with nobody driving it, and no service account to name: no one to sign for.
  if (gated) return c.json({ error: 'App access denied', code: 'app_access_denied' }, 403);
  return { subjectUserId: null };
}
