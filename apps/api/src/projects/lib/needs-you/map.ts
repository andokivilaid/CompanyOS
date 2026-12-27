/**
 * Needs you: the pure half. Text limits, the start of the caller's day, the
 * item ids and links, and the assembly of one response from the store reads.
 * Wire contract: @kortix/api-contract needs-you.ts.
 */
import { NEEDS_YOU_LIMITS, type NeedsYouItem, type NeedsYouResponse, type NeedsYouSource } from '@kortix/api-contract';
import { NO_ATTRIBUTION, type Attribution } from './attribution';

/**
 * An item before attribution: what one store read gives. `answer_session_id`
 * (not on the wire) is the session whose control answers a session ask: the
 * surface of a question, permission or access ask, the calling session of a
 * connector approval. Absent: the item keeps its link.
 */
export type SourceItem = Omit<NeedsYouItem, 'agent_name' | 'bot_id'> & { answer_session_id?: string };

/** One line of plain text: whitespace runs fold into one space, then cut at `max` characters with an ellipsis. Null when empty. */
export function plainText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const text = value.replace(/\s+/g, ' ').trim();
  if (!text) return null;
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join('').trimEnd()}…`;
}

export const itemTitle = (value: unknown, fallback: string): string =>
  plainText(value, NEEDS_YOU_LIMITS.title_chars) ?? plainText(fallback, NEEDS_YOU_LIMITS.title_chars) ?? '';
export const itemDetail = (value: unknown): string | null => plainText(value, NEEDS_YOU_LIMITS.detail_chars);

const inWords = (value: string): string => {
  const words = value.replace(/[._-]+/g, ' ').trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
};

/** `gmail-x0dpb9.send_email` → "Approve: Send email (Gmail)". The random tail of a connector's slug is no part of its name. */
export function approvalTitle(actionPath: string): string {
  const dot = actionPath.indexOf('.');
  const action = inWords(actionPath.slice(dot + 1));
  const connector = dot > 0 ? inWords(actionPath.slice(0, dot).replace(/-(?=[a-z]*\d)[a-z0-9]{6}$/, '')) : '';
  return itemTitle(action ? `Approve: ${action}${connector ? ` (${connector})` : ''}` : '', 'Approve a connector call');
}

/** A timestamp as ISO 8601 UTC. Postgres text timestamps (`2026-12-09 10:00:00.1+00`) and Dates both read; anything else stays as given. */
export function isoOf(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  const parsed = new Date(String(value));
  return Number.isNaN(parsed.getTime()) ? String(value) : parsed.toISOString();
}

/** True when `tz` is an IANA time zone this runtime knows. */
export function isTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Milliseconds `tz` is ahead of UTC at `at`. */
function zoneOffsetMs(at: number, tz: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(at));
  const n = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const asUtc = Date.UTC(n('year'), n('month') - 1, n('day'), n('hour'), n('minute'), n('second'));
  return asUtc - (at - (at % 1000));
}

/**
 * 00:00 of `now`'s calendar day in `tz` (UTC when null), as an instant. The
 * offset is read twice, so a DST change between UTC midnight and local
 * midnight lands on the right hour.
 */
export function startOfDay(now: Date, tz: string | null): Date {
  if (!tz || tz === 'UTC') return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const local = new Date(now.getTime() + zoneOffsetMs(now.getTime(), tz));
  const midnightAsUtc = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
  const first = zoneOffsetMs(midnightAsUtc, tz);
  const second = zoneOffsetMs(midnightAsUtc - first, tz);
  return new Date(midnightAsUtc - second);
}

/** Links relative to the workspace, as the web app routes them. */
export const NEEDS_YOU_HREF = {
  session: (sessionId: string) => `/sessions/${encodeURIComponent(sessionId)}`,
  review: (inboxId: string) => `/review?id=${encodeURIComponent(inboxId)}`,
  goal: (goalId: string) => `/goals/${encodeURIComponent(goalId)}`,
  bot: (slug: string) => `/bot/${encodeURIComponent(slug)}`,
  accessRequest: (requestId: string) => `/review?id=${encodeURIComponent(`request:${requestId}`)}`,
  join: (requestId: string) => `/review?id=${encodeURIComponent(`join:${requestId}`)}`,
} as const;

export const NEEDS_YOU_ID = {
  ask: (kind: 'question' | 'permission' | 'access' | 'grant', rowId: string) => `ask:${kind}:${rowId}`,
  join: (requestId: string) => `join:${requestId}`,
  review: (reviewItemId: string) => `review:${reviewItemId}`,
  cr: (crId: string) => `cr:${crId}`,
  call: (executionId: string) => `call:${executionId}`,
  goal: (goalId: string) => `goal:${goalId}`,
} as const;

type PageKey = Pick<SourceItem, 'created_at' | 'id'>;

/** The key includes the id so simultaneous asks sort deterministically. */
export function decodeNeedsYouCursor(cursor: string): PageKey | null {
  if (!cursor || cursor.length > 2048) return null;
  try {
    const key: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString());
    if (!Array.isArray(key) || key.length !== 2) return null;
    const [created_at, id] = key;
    if (typeof created_at !== 'string' || new Date(created_at).toISOString() !== created_at || typeof id !== 'string' || !id) return null;
    return { created_at, id };
  } catch {
    return null;
  }
}

const newestFirst = (key: 'created_at' | 'resolved_at') => (a: PageKey & { resolved_at?: string | null }, b: PageKey & { resolved_at?: string | null }) => {
  const x = a[key] ?? '';
  const y = b[key] ?? '';
  return x < y ? 1 : x > y ? -1 : a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
};

/**
 * Keep the first item of each id: a connector call that both `/asks` and Review
 * list. The ask knows where it shows, the Review copy knows the risk.
 */
function unique(items: readonly SourceItem[]): SourceItem[] {
  const byId = new Map<string, SourceItem>();
  for (const item of items) {
    const kept = byId.get(item.id);
    if (!kept) byId.set(item.id, item);
    else if (!kept.risk && item.risk) byId.set(item.id, { ...kept, risk: item.risk });
  }
  return [...byId.values()];
}

/**
 * One response from the store reads: attributed, deduplicated by id, newest
 * first, capped at `NEEDS_YOU_LIMITS`. `by_bot` counts every open item of a
 * Bot, before the `bot` filter and the cap, so a sidebar can show each Bot's
 * count from one read. `bot` keeps one Bot's items in `items` and `resolved_today`.
 * A session ask that the caller's current DM session or thread worker answers links to the
 * Bot (`/bot/<slug>`). Every other item keeps its store's link: an ask of an
 * earlier DM generation, of a task or of another person's chat opens the
 * session that owns it. `botLinks` false (the Bots UI is off): no item links to a
 * Bot. `session` keeps what one session or its spawned sessions raised, or what
 * it shows for another; like `bot`, it narrows the counts. `failed` names the stores that did not read.
 */
export function assembleNeedsYou(input: {
  open: readonly SourceItem[];
  resolved: readonly SourceItem[];
  attribution: ReadonlyMap<string, Attribution>;
  bot: string | null;
  session?: { id: string; raisedBy: ReadonlySet<string> } | null;
  botLinks?: boolean;
  failed?: readonly NeedsYouSource[];
  after?: PageKey | null;
}): NeedsYouResponse {
  const attributed = (item: SourceItem): NeedsYouItem => {
    const who = (item.session_id ? input.attribution.get(item.session_id) : undefined) ?? NO_ATTRIBUTION;
    const { answer_session_id: answerSession, ...wire } = item;
    const inDm = input.botLinks !== false && who.chatBot && who.chatSession && answerSession === who.chatSession;
    return { ...wire, surface_session_id: item.surface_session_id ?? item.session_id, href: inDm ? NEEDS_YOU_HREF.bot(who.chatBot!) : item.href, agent_name: who.agentName, bot_id: who.botId };
  };
  const open = unique(input.open).sort(newestFirst('created_at')).map(attributed);
  const resolved = unique(input.resolved).sort(newestFirst('resolved_at')).map(attributed);
  const byBot: Record<string, number> = {};
  for (const item of open) if (item.bot_id) byBot[item.bot_id] = (byBot[item.bot_id] ?? 0) + 1;
  const { session } = input;
  const inSession = (item: NeedsYouItem) =>
    !session || (!!item.session_id && (item.session_id === session.id || session.raisedBy.has(item.session_id))) || item.surface_session_id === session.id;
  const keep = (item: NeedsYouItem) => (input.bot === null || item.bot_id === input.bot) && inSession(item);
  const matching = open.filter(keep);
  const after = input.after;
  const compare = newestFirst('created_at');
  const remaining = after ? matching.filter(item => compare(item, after) > 0) : matching;
  const items = remaining.slice(0, NEEDS_YOU_LIMITS.items_max);
  const last = items.at(-1);
  return {
    items,
    total: matching.length,
    review_total: matching.filter(item => item.kind !== 'goal' && item.kind !== 'task_ready').length,
    oldest_open_at: matching.at(-1)?.created_at ?? null,
    next_cursor: last && remaining.length > items.length
      ? Buffer.from(JSON.stringify([last.created_at, last.id])).toString('base64url')
      : null,
    resolved_today: resolved.filter(keep).slice(0, NEEDS_YOU_LIMITS.resolved_max),
    by_bot: byBot,
    failed_sources: [...new Set(input.failed ?? [])],
  };
}

/** Every session id the items name, for one attribution read. */
export function sessionIdsOf(...lists: ReadonlyArray<readonly SourceItem[]>): string[] {
  const ids = new Set<string>();
  for (const list of lists) for (const item of list) if (item.session_id) ids.add(item.session_id);
  return [...ids];
}

