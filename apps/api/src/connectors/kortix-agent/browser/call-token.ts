/**
 * The Bearer the gateway sends to the in-process Kortix Web Accounts server
 * for one call (like the phone connector's action token): it names the
 * workspace, the connector, the account the gateway resolved for this caller,
 * the calling Kortix session and the person. The server reads the account and
 * the caller only from it, never from the arguments, so a connector a user
 * points at this origin reaches nothing, and the lease holder is the session
 * that called. Signed with a key derived from API_KEY_SECRET; good for ten
 * minutes.
 */
import { signChannelState, verifyChannelState } from '../../../channels/core/signed-state';
import { isUuid } from '../../../shared/validate';

const TOKEN_TTL_MS = 10 * 60 * 1000;

export interface BrowserCallClaims {
  projectId: string;
  connectorId: string;
  /** The account the gateway resolved; null for `create_account`, which acts on no account yet. */
  connectionId: string | null;
  sessionId: string | null;
  userId: string | null;
  /** The call was made while a platform operator acts as the customer: the tools that write refuse it. */
  actingAs?: boolean;
}

export function mintBrowserCallToken(claims: BrowserCallClaims): string {
  return signChannelState(
    'browser-account-call',
    { p: claims.projectId, k: claims.connectorId, c: claims.connectionId, s: claims.sessionId, u: claims.userId, ...(claims.actingAs ? { a: 1 } : {}) },
    TOKEN_TTL_MS,
  );
}

/** The claims of a valid token, or null for anything else (forged, expired, another purpose). */
export function readBrowserCallToken(token: string): BrowserCallClaims | null {
  const claims = verifyChannelState('browser-account-call', token);
  if (!claims) return null;
  const { p, k, c, s, u, a } = claims as Record<string, unknown>;
  if (typeof p !== 'string' || !isUuid(p) || typeof k !== 'string' || !isUuid(k) || (c !== null && (typeof c !== 'string' || !isUuid(c)))) return null;
  return {
    projectId: p,
    connectorId: k,
    connectionId: typeof c === 'string' ? c : null,
    sessionId: typeof s === 'string' && s ? s : null,
    userId: typeof u === 'string' && u ? u : null,
    actingAs: a === 1,
  };
}
