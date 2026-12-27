import { stripChatMentionMarkup } from '@kortix/shared';
import type { ProjectSession } from '@kortix/sdk';

/**
 * A session's name and its latest activity: what the sidebar list, the Sessions
 * page and a session link in Markdown all read. Below `session/` because
 * `markdown/` reads it too.
 */

/** Epoch ms from an ISO string or an epoch-ms number, or null. `metadata` is
 *  jsonb, so its values arrive as `unknown` and must be proven, not asserted. */
function activityMs(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || !value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** When the API last accepted a prompt for this session.
 *
 * Stamped server-side in the preview proxy the moment a prompt is admitted
 * (`apps/api/src/projects/session-activity.ts`), so it needs no sandbox
 * round-trip and cannot silently go missing the way the snapshot below can. */
export function promptActivityMs(session: ProjectSession): number | null {
  return activityMs((session.metadata as Record<string, unknown> | null)?.last_activity_at);
}

/** Newest conversation update in the runtime's scoped session snapshot, or null
 *  when the session carries no usable snapshot. */
function conversationActivityMs(session: ProjectSession): number | null {
  let latest: number | null = null;
  for (const runtimeSession of session.runtime_sessions ?? []) {
    const parsed = activityMs(runtimeSession.updated_at);
    if (parsed === null) continue;
    latest = latest === null ? parsed : Math.max(latest, parsed);
  }
  return latest;
}

/** The latest real activity for a session, newest evidence first.
 *
 * Two independent signals mean "someone used this session", and the newer one
 * wins because each can lead the other: the prompt stamp lands before the turn
 * runs, and the conversation snapshot keeps advancing while the agent replies.
 *
 *   1. `metadata.last_activity_at` — the API's prompt stamp.
 *   2. `runtime_sessions[].updated_at` — the runtime's conversation snapshot.
 *      Real activity, but a LAGGING cache: it is written only by a deferred,
 *      best-effort sandbox read (`opencode-session-snapshot.ts`), so a session
 *      whose sandbox was unreachable at that moment has no snapshot at all.
 *   3. `updated_at` — row bookkeeping, and only reached when neither signal
 *      above exists.
 *   4. `created_at` — last resort.
 *
 * Step 3 is the fix for the reported bug and it is deliberately a FALLBACK, not
 * a peer. Bookkeeping writes (runtime stop/resume, title sync, branch
 * telemetry, mapping repairs) advance `updated_at` without a turn, so it must
 * never outrank a session that has real activity data. But for a session with
 * NO activity data, `updated_at` is an upper bound on when it was last touched
 * while `created_at` is provably not activity at all — which is what pinned a
 * session that is used every day to the "Older" section of its creation date.
 * On local data 164 of 181 sessions were in exactly that state. Step 3 retires
 * itself: any such session gets an exact stamp on its next prompt. */
export function sessionLastActivityAt(session: ProjectSession): string {
  const prompt = promptActivityMs(session);
  const conversation = conversationActivityMs(session);
  if (prompt !== null || conversation !== null) {
    return new Date(Math.max(prompt ?? -Infinity, conversation ?? -Infinity)).toISOString();
  }
  return session.updated_at || session.created_at;
}

/** What a row shows before the server has written any name for the session. */
export const UNTITLED_SESSION_LABEL = 'New session';

/**
 * The session's real name, or null while the server has not written one.
 *
 * The single resolver behind BOTH `getSessionDisplayTitle` (what the row
 * renders) and `sessionTitleHasLanded` (whether to keep polling for it). They
 * must not be two implementations: a predicate that reported "titled" while the
 * row still showed the placeholder would stop the poll with the UI wrong, which
 * is the failure mode being fixed here rather than a new one to introduce.
 *
 * Precedence: user rename (`custom_name`) → server name → legacy
 * `metadata.session_name`.
 */
export function resolveSessionTitle(session: ProjectSession): string | null {
  const legacyMetadataName =
    typeof session.metadata?.session_name === 'string'
      ? (session.metadata.session_name as string)
      : null;
  // Teams wraps a channel @-mention of the bot in `<at>…</at>`; sessions titled
  // from such a message before the API stripped it still carry the tag.
  return (
    stripChatMentionMarkup(session.custom_name ?? '') ||
    stripChatMentionMarkup(session.name ?? '') ||
    stripChatMentionMarkup(legacyMetadataName ?? '') ||
    null
  );
}

/**
 * Display title for a session row. Precedence: user rename (custom_name) →
 * server name → legacy metadata.session_name → the untitled placeholder.
 */
export function getSessionDisplayTitle(session: ProjectSession): string {
  // Untitled (the real title lands seconds after the first prompt): a humane
  // static label beats a raw branch-hash slice in the sidebar.
  return resolveSessionTitle(session) ?? UNTITLED_SESSION_LABEL;
}
