/**
 * session-tree — the pure rules of the server-nested session list (KRTX-639).
 *
 * The API nests sessions (`parent=root` lists top-level rows with a
 * `child_count`; `parent=<id>` lists one row's children) and attributes them
 * (`initiator`: who started the run). The drawer and the Sessions page render
 * that answer as is. No client-side grouping by `spawned_by_session`.
 *
 * Pure data and pure functions only: `bun test` cannot load native modules.
 */
import { sessionParentId } from '@kortix/sdk';
import { classifySessionStarter, isSlackSession } from '@kortix/shared/session/session-starter';

import type { ProjectSession } from '@/lib/projects/projects-client';

/** The Sessions page's starter filter, in chip order. */
export type SessionScope = 'all' | 'mine' | 'shared' | 'automated';

export const SESSION_SCOPES: readonly { value: SessionScope; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'mine', label: 'Mine' },
  { value: 'shared', label: 'Shared' },
  { value: 'automated', label: 'Automated' },
];

export type SessionStartedBy = 'me' | 'others' | 'automated' | 'humans';

/** The `started_by` query param a scope maps to. All = every session, whoever
 *  or whatever started it: the drawer leaves Slack sessions out, so this list
 *  and its search are the way to them (KRTX-5918). */
export function startedByForScope(scope: SessionScope): SessionStartedBy | undefined {
  if (scope === 'mine') return 'me';
  if (scope === 'shared') return 'others';
  if (scope === 'automated') return 'automated';
  return undefined;
}

/** The viewer's own pinned or archived sessions (KRTX-2418): `pinned=only` / `archived=only`. */
export type SessionListView = 'pinned' | 'archived';

/** A list filter as the hooks take it: `parent`, `startedBy`, `q`, `view`. */
export interface SessionListFilter {
  parent?: 'root' | string;
  startedBy?: SessionStartedBy;
  q?: string;
  /** Only the viewer's pinned or archived sessions. Absent: the list, which leaves out the archived ones. */
  view?: SessionListView;
}

/**
 * The filter in its cache-key form: only set fields, `q` trimmed. An empty
 * object is the legacy flat list, so its key equals the pre-KRTX-639 key.
 */
export function normalizeSessionListFilter(filter: SessionListFilter | undefined): SessionListFilter {
  const out: SessionListFilter = {};
  if (filter?.parent) out.parent = filter.parent;
  if (filter?.startedBy) out.startedBy = filter.startedBy;
  const q = filter?.q?.trim();
  if (q) out.q = q.slice(0, 200);
  if (filter?.view) out.view = filter.view;
  return out;
}

/**
 * The rows a pinned or archived view shows: those that carry the view's
 * stamp. A server without the feature ignores `pinned=only` and answers the
 * whole list, whose rows carry neither field: the view stays empty.
 */
export function sessionsInView(rows: readonly ProjectSession[], view: SessionListView): ProjectSession[] {
  return rows.filter((row) => (view === 'pinned' ? row.pinned_at : row.archived_at));
}

/**
 * The Sessions page's list query. The list: top-level sessions. Archived on:
 * every session the viewer archived, a sub-agent session too. An archived
 * child leaves its parent's children, so this view is the way back to it.
 */
export function sessionsPageFilter(input: { scope: SessionScope; archived: boolean; q?: string }): SessionListFilter {
  const startedBy = startedByForScope(input.scope);
  return input.archived ? { view: 'archived', startedBy, q: input.q } : { parent: 'root', startedBy, q: input.q };
}

/** The rows the Sessions page lists from its query (`sessionsPageFilter`). */
export function sessionsPageRows(rows: readonly ProjectSession[], archived: boolean): ProjectSession[] {
  return archived ? sessionsInView(rows, 'archived') : rootRowsOnly(rows);
}

/** The server rejects a `q` over 200 characters and an empty one: send neither.
 *  A null (a native input's clear on some runtimes hands null through) reads as empty. */
export function searchQueryParam(text: string | null | undefined): string | undefined {
  const q = typeof text === 'string' ? text.trim() : '';
  return q ? q.slice(0, 200) : undefined;
}

/**
 * Top-level rows only. The server already returns roots for `parent=root`;
 * this drops any row that names a parent, so an orphan child never renders at
 * top level (a stale cache from before the filter, a server regression).
 */
export function rootRowsOnly(rows: readonly ProjectSession[]): ProjectSession[] {
  return rows.filter((row) => sessionParentId(row) === null);
}

/**
 * The top-level rows a drawer section lists: Slack-started sessions stay out
 * (KRTX-5918). Pinned does not use this: a pin is the viewer's own choice.
 */
export function drawerRootRows(rows: readonly ProjectSession[]): ProjectSession[] {
  return rootRowsOnly(rows).filter((row) => !isSlackSession(row));
}

/**
 * One row per `session_id`, the first kept, order unchanged. Lists built from
 * several queries (the drawer's Sessions, Shared and Automated) can hold one
 * session twice: each query refreshes on its own schedule, and a session
 * whose starter changed sits in a stale page and a fresh one at once. Two rows
 * with one key make React drop or duplicate rows.
 */
export function uniqueSessions(rows: readonly ProjectSession[]): ProjectSession[] {
  const seen = new Set<string>();
  return rows.filter((row) => {
    if (seen.has(row.session_id)) return false;
    seen.add(row.session_id);
    return true;
  });
}

/** Visible children of a root row: `child_count`, 0 when absent. */
export function childCountOf(session: ProjectSession): number {
  const count = session.child_count;
  return typeof count === 'number' && Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
}

/**
 * Whether a parent row shows its children. The user's explicit choice wins.
 * Otherwise: open when it is the active session's parent, or when a search
 * matched it through a child (`search_match: 'child'`).
 */
export function isParentExpanded(input: {
  explicit: boolean | undefined;
  isActiveParent: boolean;
  searchMatch: ProjectSession['search_match'];
}): boolean {
  if (input.explicit !== undefined) return input.explicit;
  return input.isActiveParent || input.searchMatch === 'child';
}

export type StarterIcon = 'clock' | 'webhook' | 'lightning' | 'slack' | 'envelope' | 'chat' | 'key' | null;

export interface SessionStarter {
  type: NonNullable<ProjectSession['initiator']>['type'];
  /** What the row shows: "You", a member name, a trigger slug, a channel, an API key name, "Kortix". */
  label: string;
  /** A glyph for an automated starter; a member shows its name only. */
  icon: StarterIcon;
}

const CHANNEL_ICONS: Record<string, StarterIcon> = {
  slack: 'slack',
  email: 'envelope',
  teams: 'chat',
  telegram: 'chat',
  discord: 'chat',
};

/**
 * Who started the run, from `initiator`. The classification is shared
 * (`@kortix/shared/session/session-starter`); this host keeps its icon table
 * and wording. `null` initiator counts as a member (the backfill could not
 * classify it). "You" only when the member is the viewer; an unnamed member
 * of another account shows "Member".
 */
export function sessionStarter(session: ProjectSession, viewerId: string | null | undefined): SessionStarter {
  const core = classifySessionStarter(session, viewerId);
  if (core.type === 'member') {
    return { type: 'member', label: core.isViewer ? 'You' : core.label?.trim() || 'Member', icon: null };
  }
  const label = core.label?.trim() || core.id || 'Kortix';
  switch (core.type) {
    case 'trigger': {
      const source = typeof session.metadata?.source === 'string' ? session.metadata.source : '';
      const icon: StarterIcon = source.includes('cron') ? 'clock' : source.includes('webhook') ? 'webhook' : 'lightning';
      return { type: 'trigger', label, icon };
    }
    case 'channel':
      return { type: 'channel', label, icon: CHANNEL_ICONS[core.id ?? ''] ?? 'chat' };
    case 'api':
      return { type: 'api', label, icon: 'key' };
    default:
      return { type: 'system', label, icon: null };
  }
}

// ── Drawer list ─────────────────────────────────────────────────────────────

export type DrawerSectionId = 'pinned' | 'sessions' | 'shared' | 'automated';

/** One drawer section as `buildDrawerItems` takes it. */
export interface DrawerSectionInput {
  id: DrawerSectionId;
  title: string;
  /** Rows already loaded for this section, in server order: top-level rows, every pinned row in Pinned. */
  rows: readonly ProjectSession[];
  /** Rows show only while open. */
  open: boolean;
  /** The section has another page ("Show more"). */
  hasMore: boolean;
  /** Its loaded pages held Slack sessions, which `rows` leaves out. */
  hidSlack?: boolean;
}

export type DrawerItem =
  | { kind: 'header'; section: DrawerSectionId; title: string; open: boolean }
  | { kind: 'root'; section: DrawerSectionId; session: ProjectSession }
  /** The children block of an expanded parent: it loads its own pages. */
  | { kind: 'children'; section: DrawerSectionId; session: ProjectSession }
  | { kind: 'more'; section: DrawerSectionId };

/**
 * The drawer's one flat list: per section a header, then its root rows, each
 * expanded parent followed by its children block. Outside Pinned a child never
 * appears as a root row (`rootRowsOnly`), so no child renders without its
 * parent; Pinned lists every session the viewer pinned, a sub-agent session
 * too (KRTX-2418). A session in two sections' caches renders once, in the
 * first (`uniqueSessions`), also while that section is collapsed: a pinned
 * session never repeats under Sessions.
 */
export function buildDrawerItems(
  sections: readonly DrawerSectionInput[],
  isExpanded: (session: ProjectSession) => boolean,
): DrawerItem[] {
  const items: DrawerItem[] = [];
  const shown = new Set<string>();
  for (const section of sections) {
    const rows = (section.id === 'pinned' ? section.rows : rootRowsOnly(section.rows)).filter((session) => {
      if (shown.has(session.session_id)) return false;
      shown.add(session.session_id);
      return true;
    });
    // No bare header, and no "Show more", over a section with no row: a next
    // page alone does not show a section (the hook reads past empty pages).
    // Except past hidden Slack sessions: "Show more" is the way to older rows.
    if (rows.length === 0 && !(section.hidSlack && section.hasMore)) continue;
    items.push({ kind: 'header', section: section.id, title: section.title, open: section.open });
    if (!section.open) continue;
    for (const session of rows) {
      items.push({ kind: 'root', section: section.id, session });
      if (childCountOf(session) > 0 && isExpanded(session)) {
        items.push({ kind: 'children', section: section.id, session });
      }
    }
    if (section.hasMore && section.id !== 'sessions') items.push({ kind: 'more', section: section.id });
  }
  return items;
}
