/**
 * The Inbox list, apart from its look: one item per session, what waits on the
 * person, and the filter, sort and groups. The web app and the mobile app read
 * the same rules, so the two lists never disagree.
 */
import type { NotificationKindName } from './notification-kinds';
import { inSince, pastSince, type Since } from './since';

/** The fields of an `InboxNotification` these rules read. */
export interface InboxRowLike {
  id: string;
  kind: string;
  project_id: string | null;
  project_name: string | null;
  session_id: string | null;
  trigger_slug: string | null;
  read: boolean;
  /** A question or permission a person already closed. */
  resolved?: boolean;
  created_at: string;
}

/** One line of the Inbox: a session or a trigger with every update about it, or a single alert. */
export interface InboxItem<R extends InboxRowLike = InboxRowLike> {
  key: string;
  /** The row the line shows: the newest ask that is still open, else the newest update. */
  lead: R;
  /** Every loaded row about it, newest first, `lead` included. */
  rows: R[];
  status: InboxStatus;
  unread: boolean;
}

export const INBOX_STATUSES = ['needs_you', 'updates'] as const;
export type InboxStatus = (typeof INBOX_STATUSES)[number];

export const INBOX_TYPES = ['question', 'permission', 'review', 'finished', 'failed', 'shared', 'recovered'] as const;
export type InboxType = (typeof INBOX_TYPES)[number];

const TYPE_OF: Record<NotificationKindName, InboxType> = {
  question: 'question',
  permission: 'permission',
  review_waiting: 'review',
  turn_done: 'finished',
  turn_error: 'failed',
  automation_failed: 'failed',
  capture_device_down: 'failed',
  channel_failed: 'failed',
  shared: 'shared',
  automation_recovered: 'recovered',
  capture_device_recovered: 'recovered',
  channel_recovered: 'recovered',
};

/** The type a row filters under; null for a kind this client does not know. */
export const inboxTypeOf = (kind: string): InboxType | null => TYPE_OF[kind as NotificationKindName] ?? null;

const WAITING: ReadonlySet<InboxType> = new Set(['question', 'permission', 'review', 'failed']);

/** Whether a row waits on the person: an open ask, changes to review, or a failure to look at. */
export function waitsOnPerson(row: InboxRowLike): boolean {
  const type = inboxTypeOf(row.kind);
  return !!type && WAITING.has(type) && row.resolved !== true;
}

/** What a row is about. A trigger slug is unique per project only. */
const subjectOf = (row: InboxRowLike): string =>
  row.session_id
    ? `session:${row.session_id}`
    : row.trigger_slug
      ? `trigger:${row.project_id}:${row.trigger_slug}`
      : `row:${row.id}`;

/**
 * One item per session or trigger, in the order of `rows` (newest first). An ask or a
 * failure its subject moved past (a newer update that is not itself waiting)
 * no longer waits, except an ask nobody answered: it stays open on the server.
 */
export function inboxItems<R extends InboxRowLike>(rows: readonly R[]): InboxItem<R>[] {
  const bySubject = new Map<string, R[]>();
  for (const row of rows) {
    const key = subjectOf(row);
    const held = bySubject.get(key);
    if (held) held.push(row);
    else bySubject.set(key, [row]);
  }
  return [...bySubject].map(([key, held]) => {
    const open = held.find((row, index) => waitsOnPerson(row) && (index === 0 || row.kind === 'question' || row.kind === 'permission'));
    return {
      key,
      lead: open ?? held[0]!,
      rows: held,
      status: open ? 'needs_you' : 'updates',
      unread: held.some((row) => !row.read),
    };
  });
}

/** Whether an unread item waits on the person: the bell's yellow. */
export const inboxNeedsYou = (rows: readonly InboxRowLike[]): boolean =>
  inboxItems(rows).some((item) => item.unread && item.status === 'needs_you');

export type InboxReadState = 'unread' | 'read';

/** An empty list narrows nothing. */
export interface InboxFilters {
  status: InboxStatus[];
  types: InboxType[];
  state: InboxReadState[];
  projects: string[];
  since: Since | null;
}

export const NO_INBOX_FILTERS: InboxFilters = { status: [], types: [], state: [], projects: [], since: null };

export const inboxFilterCount = (f: InboxFilters): number =>
  [f.status, f.types, f.state, f.projects].filter((value) => value.length > 0).length + (f.since ? 1 : 0);

export function matchesInboxFilters(item: InboxItem, f: InboxFilters, now = new Date()): boolean {
  const type = inboxTypeOf(item.lead.kind);
  return (
    (f.status.length === 0 || f.status.includes(item.status)) &&
    (f.types.length === 0 || (!!type && f.types.includes(type))) &&
    (f.state.length === 0 || f.state.includes(item.unread ? 'unread' : 'read')) &&
    (f.projects.length === 0 || (!!item.lead.project_id && f.projects.includes(item.lead.project_id))) &&
    inSince(item.lead.created_at, f.since, now)
  );
}

export const INBOX_ORDERS = ['newest', 'oldest', 'unread'] as const;
export type InboxOrder = (typeof INBOX_ORDERS)[number];

export function sortInboxItems<R extends InboxRowLike>(items: readonly InboxItem<R>[], order: InboxOrder): InboxItem<R>[] {
  const time = (item: InboxItem<R>) => Date.parse(item.lead.created_at) || 0;
  return [...items].sort((a, b) =>
    order === 'oldest'
      ? time(a) - time(b)
      : (order === 'unread' ? Number(b.unread) - Number(a.unread) : 0) || time(b) - time(a),
  );
}

export const INBOX_GROUPINGS = ['status', 'workspace', 'none'] as const;
export type InboxGrouping = (typeof INBOX_GROUPINGS)[number];

export interface InboxGroup<R extends InboxRowLike = InboxRowLike> {
  /** `needs_you`, `updates`, a project id, or '' for no group. */
  key: string;
  /** The workspace name of a workspace group. */
  name: string | null;
  items: InboxItem<R>[];
}

/** The groups in display order: Needs you first; workspaces in the order of their first item. */
export function groupInboxItems<R extends InboxRowLike>(items: readonly InboxItem<R>[], grouping: InboxGrouping): InboxGroup<R>[] {
  const groups = new Map<string, InboxGroup<R>>();
  for (const item of items) {
    const key = grouping === 'status' ? item.status : grouping === 'workspace' ? (item.lead.project_id ?? '') : '';
    const group = groups.get(key) ?? { key, name: grouping === 'workspace' ? item.lead.project_name : null, items: [] };
    group.items.push(item);
    groups.set(key, group);
  }
  const list = [...groups.values()];
  return grouping === 'status' ? list.sort((a, b) => INBOX_STATUSES.indexOf(a.key as InboxStatus) - INBOX_STATUSES.indexOf(b.key as InboxStatus)) : list;
}

/** What each filter choice holds, so a menu shows counts and hides a choice nothing has. */
export function inboxFilterOptions(items: readonly InboxItem[]) {
  const status = new Map<InboxStatus, number>();
  const types = new Map<InboxType, number>();
  const state = new Map<InboxReadState, number>();
  const projects = new Map<string, { name: string; count: number }>();
  const add = <K,>(map: Map<K, number>, key: K) => map.set(key, (map.get(key) ?? 0) + 1);
  for (const item of items) {
    add(status, item.status);
    add(state, item.unread ? 'unread' : 'read');
    const type = inboxTypeOf(item.lead.kind);
    if (type) add(types, type);
    const { project_id: id, project_name: name } = item.lead;
    if (id) projects.set(id, { name: name ?? '', count: (projects.get(id)?.count ?? 0) + 1 });
  }
  return { status, types, state, projects };
}

/** Matches a filtered list shows before it waits for the person to ask for older ones. */
const ENOUGH_MATCHES = 30;

/**
 * Whether the list must read an older page before it can be trusted. The API
 * pages newest first and knows no filter, so a filter over the first page
 * alone would hide matches, and Oldest first would start in the middle.
 */
export function needsOlderInboxPage(input: {
  /** The oldest loaded row. */
  oldest: InboxRowLike | undefined;
  matches: number;
  filters: InboxFilters;
  order: InboxOrder;
  now?: Date;
}): boolean {
  const { oldest, matches, filters, order, now } = input;
  if (!oldest || pastSince(oldest.created_at, filters.since, now)) return false;
  if (order === 'oldest') return true;
  return inboxFilterCount(filters) > 0 && matches < ENOUGH_MATCHES;
}

/** Older pages one filter reads by itself; past them the person asks with Show older. */
export const MAX_AUTO_INBOX_PAGES = 10;

/** Every loaded row, newest first: the live page over the older ones, each id once. */
export function mergeInboxRows<R extends { id: string }>(live: readonly R[] | undefined, older: readonly { notifications: readonly R[] }[] | undefined): R[] {
  const byId = new Map<string, R>();
  for (const row of [...(live ?? []), ...(older ?? []).flatMap((page) => page.notifications)]) {
    if (!byId.has(row.id)) byId.set(row.id, row);
  }
  return [...byId.values()];
}
