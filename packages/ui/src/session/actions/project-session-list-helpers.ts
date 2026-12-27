import { promptActivityMs, resolveSessionTitle, sessionLastActivityAt } from '../../internal/lib/session-summary';
import { type ChangeRequest, type ProjectSession, type ProjectSessionStatus } from '@kortix/sdk';

export { getSessionDisplayTitle, sessionLastActivityAt, UNTITLED_SESSION_LABEL } from '../../internal/lib/session-summary';

/**
 * Pure helpers extracted from `project-session-list.tsx` so every decision the
 * sidebar session list makes is unit-testable without mounting react-query or
 * the row components. Five decisions live here:
 *
 * - when to keep polling (`shouldPollProjectSessions`);
 * - what "last activity" means and how to sort by it
 *   (`sessionLastActivityAt`, `sortSessionsByLastActivity`) — the same value
 *   the sidebar's date sections bucket on, see `session-grouping.ts`;
 * - what a row is titled, and how its timestamp is abbreviated
 *   (`getSessionDisplayTitle`, `shortRelative`);
 * - which of loading/error/empty/no-matches/content renders
 *   (`resolveSessionListViewState`, also read by the Sessions page).
 *
 * Display status itself is NOT decided here — `sessionDisplayStatus` in
 * `packages/ui/src/session/actions/session-label` owns that mapping, and this file reads it.
 */

export const LIVE_SESSION_STATUSES: ProjectSessionStatus[] = [
  'queued',
  'branching',
  'provisioning',
];

/**
 * Index every change-request state by the session that created it.
 *
 * New records use `origin_session_id`. Older records can lack that field, so a
 * unique `head_ref` → `branch_name` match restores the association. Ambiguous
 * branches stay unassigned instead of showing a change request on the wrong
 * session.
 */
export function groupChangeRequestsBySession(
  changeRequests: readonly ChangeRequest[],
  sessions: readonly ProjectSession[],
): Map<string, ChangeRequest[]> {
  const sessionIds = new Set(sessions.map((session) => session.session_id));
  const sessionIdsByBranch = new Map<string, string[]>();

  for (const session of sessions) {
    const branch = session.branch_name?.trim();
    if (!branch) continue;
    const matches = sessionIdsByBranch.get(branch) ?? [];
    matches.push(session.session_id);
    sessionIdsByBranch.set(branch, matches);
  }

  const grouped = new Map<string, ChangeRequest[]>();
  for (const changeRequest of changeRequests) {
    let sessionId: string | undefined;
    if (changeRequest.origin_session_id && sessionIds.has(changeRequest.origin_session_id)) {
      sessionId = changeRequest.origin_session_id;
    } else if (!changeRequest.origin_session_id) {
      const branchMatches = sessionIdsByBranch.get(changeRequest.head_ref) ?? [];
      if (branchMatches.length === 1) sessionId = branchMatches[0];
    }

    if (!sessionId) continue;
    const requests = grouped.get(sessionId) ?? [];
    requests.push(changeRequest);
    grouped.set(sessionId, requests);
  }

  for (const requests of grouped.values()) {
    requests.sort((left, right) => {
      const createdDifference = Date.parse(right.created_at) - Date.parse(left.created_at);
      return createdDifference || right.number - left.number;
    });
  }

  return grouped;
}

/** Whether the session list should keep polling — true while any session is
 *  still mid-provisioning (queued/branching/provisioning). */
export function shouldPollProjectSessions(sessions: ProjectSession[] | undefined): boolean {
  return (sessions ?? []).some((session) => LIVE_SESSION_STATUSES.includes(session.status));
}

/** Fast poll: a provisioning session changes status within seconds. */
const PROVISIONING_POLL_MS = 5_000;
/**
 * Poll while a session has no name yet. Matched to the title generator's own
 * budget: `DEFAULT_GENERATION_TIMEOUT_MS` is 15s for at most two bounded gateway
 * calls, so a 3s poll converges the three surfaces within one tick of the write
 * instead of leaving them to disagree for up to a minute.
 */
const PENDING_TITLE_POLL_MS = 3_000;
/** Slow poll: fast enough that the relative-time column and the date sections
 *  follow the conversation you are having, slow enough to be one cheap request
 *  a minute. */
const OPEN_SESSION_POLL_MS = 60_000;
/**
 * Poll while a row works and no stream speaks for it: a session the person is
 * not in (a workflow runner, a colleague, a second chat). On /drive a runner
 * row said "Working" for 3+ minutes after the run ended (audit finding 04).
 * Bounded by the condition: the moment no such row works, this stops.
 */
export const BACKGROUND_WORK_POLL_MS = 10_000;

/**
 * Does a listed session work where no stream reaches it? `working.state` is
 * the server's verdict; the open session's stream patches its own row
 * (`patchCachedSessionWorking`), so it does not count. A row without
 * `working` (an older API) adds no poll.
 */
export function sessionsWorkingInBackground(
  sessions: readonly ProjectSession[] | undefined,
  openSessionId: string | null | undefined,
): boolean {
  return (sessions ?? []).some(
    (session) => session.working?.state === 'working' && session.session_id !== openSessionId,
  );
}

/**
 * How often the sidebar refetches the session list, or false for not at all.
 *
 * Provisioning wins, as it always has. Beyond that the list refetches ONLY
 * while a session is open, because that is the only time this list goes stale
 * on its own: every prompt advances the open session's last activity server
 * side, which is what moves its row between the Today / Yesterday / This week
 * sections. Without this the row keeps yesterday's section until the page is
 * reloaded, no matter how long you work in it. A project page with no session
 * open generates no activity, so it polls nothing.
 */
export function projectSessionsRefetchInterval(params: {
  sessions: ProjectSession[] | undefined;
  hasOpenSession: boolean;
  /** The open session's id: its own stream keeps its row live, so its work adds no poll. */
  openSessionId?: string | null;
  /** Injected so the title window below is asserted rather than raced. */
  now?: number;
}): number | false {
  if (shouldPollProjectSessions(params.sessions)) return PROVISIONING_POLL_MS;
  // A title the server has not written yet. This is the ONLY case where the
  // client knows something is coming and has no way to be told it arrived —
  // see `sessionTitleHasLanded`. It outranks the open-session interval because
  // that one is 60s, four times the title generator's own 15s timeout: the
  // header sat on "New session" for most of a minute after the name existed.
  //
  // Bounded twice, because either bound alone leaks. By the CONDITION: the
  // moment every session has a name this falls through to the intervals below,
  // so a settled project page polls nothing. And by AGE
  // (`TITLE_WAIT_WINDOW_MS`): a session that is never prompted is never named,
  // and without the window one abandoned row would poll at 3s forever.
  if (hasSessionAwaitingTitle(params.sessions, params.now ?? Date.now())) {
    return PENDING_TITLE_POLL_MS;
  }
  if (sessionsWorkingInBackground(params.sessions, params.openSessionId)) return BACKGROUND_WORK_POLL_MS;
  return params.hasOpenSession ? OPEN_SESSION_POLL_MS : false;
}

/** Newest-first sort by `sessionLastActivityAt`. */
export function sortSessionsByLastActivity(sessions: ProjectSession[]): ProjectSession[] {
  return sessions.slice().sort((a, b) => {
    const parsedA = new Date(sessionLastActivityAt(a)).getTime();
    const parsedB = new Date(sessionLastActivityAt(b)).getTime();
    const aTime = Number.isFinite(parsedA) ? parsedA : 0;
    const bTime = Number.isFinite(parsedB) ? parsedB : 0;
    return bTime - aTime;
  });
}

/**
 * Has the server-generated title arrived for this session yet?
 *
 * `generateSessionTitleFromFirstPrompt` (apps/api) writes `metadata.name`
 * fire-and-forget, 3–15s after the first prompt, and emits nothing — no SSE
 * event, no invalidation. The browser's live event stream comes from opencode
 * INSIDE the sandbox, so the API has no channel on which to announce it. This
 * predicate is therefore the only signal a client has, and it is what bounds
 * the fast poll in `projectSessionsRefetchInterval`.
 */
export function sessionTitleHasLanded(session: ProjectSession): boolean {
  return resolveSessionTitle(session) !== null;
}

/**
 * How long after creation a missing title is still worth waiting for.
 *
 * A session is named off its FIRST PROMPT. Create one and never prompt it and
 * no name is ever written — so "untitled" on its own is not evidence that
 * anything is coming, and treating it as such would put a project page holding
 * one abandoned session into a permanent 3s poll.
 *
 * 2 minutes is deliberately loose against the generator's 15s budget: it has to
 * cover the create → first-prompt gap for a user who types slowly, and the cost
 * of being generous is a few extra requests on a page that was just opened.
 */
const TITLE_WAIT_WINDOW_MS = 2 * 60_000;

/**
 * Is this session still plausibly waiting for a title the server will write?
 *
 * Fails CLOSED on an unknown age: an unparseable or missing `created_at` cannot
 * be proven young, and guessing wrong in that direction is the unbounded poll
 * this window exists to prevent.
 *
 * The window opens from the LATER of creation and last activity: a session
 * created empty gets its title from its first prompt, which stamps
 * `metadata.last_activity_at` and can come long after the create.
 */
export function isAwaitingTitle(session: ProjectSession, now: number): boolean {
  if (sessionTitleHasLanded(session)) return false;
  const createdAt = Date.parse((session as { created_at?: string | null }).created_at ?? '');
  if (!Number.isFinite(createdAt)) return false;
  const windowStart = Math.max(createdAt, promptActivityMs(session) ?? createdAt);
  return now - windowStart <= TITLE_WAIT_WINDOW_MS;
}

/** Is any session in the list still waiting for its title? */
export function hasSessionAwaitingTitle(
  sessions: ProjectSession[] | undefined,
  now: number,
): boolean {
  return (sessions ?? []).some((session) => isAwaitingTitle(session, now));
}

const ageFormats = new Map<string, Intl.NumberFormat>();
/** `short`, not `narrow`: Japanese and Serbian write minutes and months alike in `narrow`. */
function getAgeFormat(locale: string, unit: string): Intl.NumberFormat {
  const key = `${locale} ${unit}`;
  let format = ageFormats.get(key);
  if (!format) {
    format = new Intl.NumberFormat(locale, { style: 'unit', unit, unitDisplay: 'short' });
    ageFormats.set(key, format);
  }
  return format;
}

const justNow = (locale: string) =>
  new Intl.RelativeTimeFormat(locale, { numeric: 'auto' }).format(0, 'second');

/** Compresses date-fns' `formatDistanceToNowStrict` output ("5 minutes") down
 *  to the sidebar's fixed-width form ("5m") so the relative-time column never
 *  reflows the row. "0 seconds" and "less than a minute" both collapse to
 *  "now". Any `locale` but English reads the same age from Intl ("5 Min.").
 *  Unrecognized input (a future date-fns phrasing change) is passed through
 *  unchanged rather than dropped. */
export function shortRelative(input: string, locale = 'en'): string {
  if (input === 'less than a minute') return justNow(locale);
  const match = input.match(/^(\d+)\s+(second|minute|hour|day|month|year)s?$/);
  if (!match) return input;
  if (match[1] === '0' && match[2] === 'second') return justNow(locale);
  const [, n, unit] = match;
  if (!locale.startsWith('en')) return getAgeFormat(locale, unit).format(Number(n));
  const suffix =
    unit === 'second'
      ? 's'
      : unit === 'minute'
        ? 'm'
        : unit === 'hour'
          ? 'h'
          : unit === 'day'
            ? 'd'
            : unit === 'month'
              ? 'mo'
              : 'y';
  return `${n}${suffix}`;
}

/** Which of a session list's mutually-exclusive render states applies (the
 *  sidebar and the Sessions page).
 *
 *  Data wins. A failed refetch or "Load more" keeps the rows it had (TanStack
 *  v5 keeps `data` and sets `status: 'error'`), so an error decides the view
 *  only while there is nothing to show. Without data and without an error the
 *  list is still loading: a first load that is paused offline, or not enabled
 *  yet, is not "no sessions". With data, "no sessions at all" wins over
 *  "sessions exist but none match the active filter". */
export type SessionListViewState = 'loading' | 'error' | 'empty' | 'no-matches' | 'more' | 'content';

/** KRTX-1727: the server drops rows the viewer may not see after a bounded
 *  scan, so zero rows with a cursor left is not an empty list. While the list
 *  reads past empty pages on its own (`scanning`) it is loading; after that,
 *  `more` offers Load more instead of "No sessions yet". */
export function resolveSessionListViewState(params: {
  hasData: boolean;
  isError: boolean;
  totalCount: number;
  visibleCount: number;
  /** The server already applied a filter (labels): zero rows is "no matches". */
  serverFiltered?: boolean;
  /** A list reads past empty pages on its own (`useProjectSessions().isScanning`). */
  scanning?: boolean;
  /** A list has a next page (`hasNextPage`). */
  hasMore?: boolean;
}): SessionListViewState {
  if (!params.hasData) return params.isError ? 'error' : 'loading';
  if (params.totalCount === 0 && params.scanning) return 'loading';
  if (params.totalCount === 0 && params.hasMore) return 'more';
  if (params.totalCount === 0) return params.serverFiltered ? 'no-matches' : 'empty';
  if (params.visibleCount === 0) return 'no-matches';
  return 'content';
}

export type StarterSection = 'shared' | 'automated';

/**
 * Which sidebar section a session's RUN lives in, from its `initiator`: another
 * member's run is Shared, an automated run (trigger, channel, API, platform) is
 * Automated, and the viewer's own run (or an unclassified row) is neither.
 */
export function starterSectionOf(
  session: Pick<ProjectSession, 'initiator' | 'is_owner'>,
  viewerId: string | null,
): StarterSection | null {
  const initiator = session.initiator;
  if (!initiator) return session.is_owner === false ? 'shared' : null;
  if (initiator.type !== 'member') return 'automated';
  return initiator.id && viewerId && initiator.id !== viewerId ? 'shared' : null;
}
