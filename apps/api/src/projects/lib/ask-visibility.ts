/**
 * Who may see and decide an ask: a person who may open the session that asked,
 * or the session a person sees it in (`surface_session_id`, the root of a
 * hidden worker).
 *
 * The decision rule (`mayDecideAsk`: a project manager or the session's
 * launcher) never looked at the session's visibility. A manager could list and
 * answer an ask of another member's PRIVATE session, which the manager can
 * neither open nor reach: the answer was recorded and its delivery then
 * refused at the proxy gate ("Not authorized to access this session"), so the
 * agent never heard it. A private session is owner-only, as on every other
 * surface (`loadVisibleSession`, the proxy gate): with the account's "admins
 * can open every session" policy on, an admin sees it and its asks, and the
 * delivery passes the gate for the same reason.
 */
import { loadVisibleSession, loadVisibleSessionsForList, sessionIsTombstoned } from './session-visibility';

type VisibleSessionRequest = Parameters<typeof loadVisibleSession>[0];

/** The caller's credential, as every visibility read takes it. */
export interface AskVisibilityCaller {
  callerSessionId: string | null;
  boundCredentialSessionId: string | null;
}

/** The refusal an answer surface sends when the caller may not open the ask's session. */
export const ASK_SESSION_NOT_VISIBLE = {
  error: 'This ask belongs to a private session you cannot open. Only the person who started it can answer it.',
  code: 'ASK_SESSION_NOT_VISIBLE',
} as const;

/** May the caller open the session that asked, or the one the ask shows in? */
export async function askSessionVisible(
  loaded: VisibleSessionRequest,
  ask: { sessionId: string; surfaceSessionId: string | null },
  caller: AskVisibilityCaller,
): Promise<boolean> {
  for (const id of new Set([ask.surfaceSessionId ?? ask.sessionId, ask.sessionId])) {
    const visible = await loadVisibleSession(loaded, id, caller.callerSessionId, caller.boundCredentialSessionId);
    if (visible && !sessionIsTombstoned(visible.row)) return true;
  }
  return false;
}

/** The sessions of `ids` the caller may open, in one batched read (the asks list). */
export async function visibleAskSessionIds(
  loaded: VisibleSessionRequest,
  ids: readonly string[],
  caller: AskVisibilityCaller,
): Promise<Set<string>> {
  const visible = await loadVisibleSessionsForList(loaded, ids, caller.callerSessionId, caller.boundCredentialSessionId);
  return new Set([...visible].filter(([, access]) => !sessionIsTombstoned(access.row)).map(([id]) => id));
}
