import { signChannelState, verifyChannelState } from '../channels/core/signed-state';
import { config } from '../config';

/**
 * Every connector OAuth sign-in starts in a browser that the signed-in person
 * controls, on the web app's `/connector-sign-in` page.
 *
 * A start request does not create the authorization session. It answers a
 * launch URL that carries a signed ticket: which connection, which scopes,
 * which return pages, who asked. The page calls the launch route as the
 * signed-in person. That route creates the session, sets the browser-binding
 * cookie in that browser, and answers the provider URL.
 *
 * So the CLI, an agent's connect link, the mobile app and the desktop app all
 * end in a browser that holds the binding. The ticket alone grants nothing: the
 * launch route accepts the person who asked, or a person who may manage the
 * connection, and a forwarded link fails for anyone else.
 */

/** The same lifetime the authorization request itself had (10 minutes). */
export const SIGN_IN_TICKET_TTL_MS = 10 * 60_000;

export interface ConnectorSignInTicket {
  projectId: string;
  connectionId: string;
  /** The user whose request minted the ticket. */
  requestedBy: string;
  scopes?: string[];
  successRedirectUri?: string;
  errorRedirectUri?: string;
}

/** The web page that launches the sign-in, and when its ticket expires. */
export function connectorSignInLaunchUrl(ticket: ConnectorSignInTicket): { url: string; expiresAt: number } {
  const expiresAt = Date.now() + SIGN_IN_TICKET_TTL_MS;
  const signed = signChannelState(
    'connector-sign-in',
    {
      w: ticket.projectId,
      c: ticket.connectionId,
      u: ticket.requestedBy,
      ...(ticket.scopes?.length ? { sc: ticket.scopes } : {}),
      ...(ticket.successRedirectUri ? { ok: ticket.successRedirectUri } : {}),
      ...(ticket.errorRedirectUri ? { er: ticket.errorRedirectUri } : {}),
    },
    SIGN_IN_TICKET_TTL_MS,
  );
  const url = new URL(`${config.FRONTEND_URL.replace(/\/+$/, '')}/connector-sign-in`);
  url.searchParams.set('workspace', ticket.projectId);
  url.searchParams.set('connection', ticket.connectionId);
  url.searchParams.set('ticket', signed);
  return { url: url.href, expiresAt };
}

/** The ticket for this connection, or null when it is forged, expired, or names another one. */
export function readConnectorSignInTicket(
  signed: string,
  target: { projectId: string; connectionId: string },
): ConnectorSignInTicket | null {
  const payload = verifyChannelState('connector-sign-in', signed);
  if (!payload) return null;
  if (payload.w !== target.projectId || payload.c !== target.connectionId) return null;
  if (typeof payload.u !== 'string' || !payload.u) return null;
  const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined);
  const scopes = Array.isArray(payload.sc) ? payload.sc.filter((s): s is string => typeof s === 'string') : undefined;
  return {
    projectId: target.projectId,
    connectionId: target.connectionId,
    requestedBy: payload.u,
    ...(scopes?.length ? { scopes } : {}),
    ...(text(payload.ok) ? { successRedirectUri: text(payload.ok) } : {}),
    ...(text(payload.er) ? { errorRedirectUri: text(payload.er) } : {}),
  };
}
