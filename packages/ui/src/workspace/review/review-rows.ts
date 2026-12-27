/**
 * The Review list is one list: reviews, the asks agents wait on and the access
 * requests no session carries, in one row shape. Pure, so the order, the
 * filters and the groups are tested without the page.
 */

import type { SessionAsk } from '@kortix/sdk';
import { type ReviewFacets, matchesFacets } from './review-filter-menu';
import { inSince, type Since } from '../../primitives/filter-menu-since';
import type { ReviewOrder } from './review-order';
import { isSuggestionItem } from './map';
import { matchesQuery } from './review-reducer';
import type { ReviewItem, ReviewKind, ReviewRisk } from './types';

/** An access request no session carries, already in words. */
export interface ReviewRequest {
  /** `request:<request id>`: its row id and its `?id=`. */
  id: string;
  title: string;
  agent: string | null;
  askedAt: string;
}

/** What a row asks of the person. `quick`: a change with little or no risk. */
export const REVIEW_TYPES = ['output', 'change', 'quick', 'approval', 'question', 'finished'] as const;
export type ReviewType = (typeof REVIEW_TYPES)[number];

const TYPE_OF: Record<Exclude<ReviewKind, 'change'>, ReviewType> = {
  output: 'output',
  approval: 'approval',
  decision: 'question',
  batch: 'finished',
};

export function rowType(row: Pick<ReviewRow, 'kind' | 'risk'>): ReviewType {
  if (row.kind !== 'change') return TYPE_OF[row.kind];
  return row.risk === 'low' || row.risk === 'none' ? 'quick' : 'change';
}

export interface ReviewRow {
  id: string;
  title: string;
  at: string;
  kind: ReviewKind;
  /** Null: nothing rated it. */
  risk: ReviewRisk | null;
  /** The agent's name. Null: no agent asked, or the server does not say. */
  agent: string | null;
  /** The user id of the person whose work it is. Null: nobody, or the server does not say. */
  person: string | null;
  sessionId: string | null;
  sessionTitle: string | null;
  item?: ReviewItem;
  ask?: SessionAsk;
  request?: ReviewRequest;
}

type SessionLabel = (sessionId: string) => string | undefined;

/** What the SDK writes when a row names no agent. */
const UNKNOWN_AGENT = 'Agent';

export function itemRow(item: ReviewItem, labelFor: SessionLabel): ReviewRow {
  return {
    id: item.id,
    title: item.title,
    at: item.createdAt,
    kind: item.kind,
    risk: item.risk ?? null,
    // A person's suggestion has no agent behind it.
    agent: item.agent === UNKNOWN_AGENT || isSuggestionItem(item) ? null : item.agent,
    person: item.createdBy ?? null,
    sessionId: item.sessionId ?? null,
    sessionTitle: (item.sessionId && labelFor(item.sessionId)) || null,
    item,
  };
}

/** A question is answered; every other ask is allowed or denied. */
export function askRow(ask: SessionAsk, labelFor: SessionLabel): ReviewRow {
  const sessionId = ask.surface_session_id || ask.session_id || null;
  return {
    id: ask.id,
    title: ask.title,
    at: ask.asked_at,
    kind: ask.kind === 'question' ? 'decision' : 'approval',
    risk: null,
    agent: ask.agent_name ?? null,
    person: null,
    sessionId,
    sessionTitle: ask.session_title ?? (sessionId ? (labelFor(sessionId) ?? null) : null),
    ask,
  };
}

export function requestRow(request: ReviewRequest): ReviewRow {
  return {
    id: request.id,
    title: request.title,
    at: request.askedAt,
    kind: 'approval',
    risk: null,
    agent: request.agent,
    person: null,
    sessionId: null,
    sessionTitle: null,
    request,
  };
}

/** What narrows the list. An empty list narrows nothing; values inside one widen it. */
export interface ReviewFilters {
  query: string;
  types: readonly ReviewType[];
  agents: readonly string[];
  people: readonly string[];
  sessions: readonly string[];
  since: Since | null;
  facets: ReviewFacets;
}

export const NO_FILTERS: Omit<ReviewFilters, 'query'> = {
  types: [],
  agents: [],
  people: [],
  sessions: [],
  since: null,
  facets: { risk: [], state: [], output: [] },
};

const facetsOn = (f: ReviewFacets) => f.risk.length + f.state.length + f.output.length > 0;

/** How many filters narrow the list, the search aside. */
export function filterCount(f: Omit<ReviewFilters, 'query'>): number {
  return (
    f.facets.risk.length +
    f.facets.state.length +
    f.facets.output.length +
    f.types.length +
    f.agents.length +
    f.people.length +
    f.sessions.length +
    Number(!!f.since)
  );
}

const holds = <T extends string>(list: readonly T[], value: T | null) => !list.length || (value !== null && list.includes(value));

/** Every filter but the facets: the filter menu counts its facet rows over these. */
export function matchesScope(row: ReviewRow, f: ReviewFilters): boolean {
  if (!holds(f.types, rowType(row)) || !holds(f.agents, row.agent) || !holds(f.people, row.person) || !holds(f.sessions, row.sessionId)) return false;
  if (!inSince(row.at, f.since)) return false;
  const q = f.query.trim().toLowerCase();
  if (!q) return true;
  if (`${row.title} ${row.agent ?? ''} ${row.sessionTitle ?? ''}`.toLowerCase().includes(q)) return true;
  return !!row.item && matchesQuery(row.item, q);
}

/** Risk, state and output describe a review: with one of them on, an ask does not match. */
export function matchesRow(row: ReviewRow, f: ReviewFilters): boolean {
  if (!matchesScope(row, f)) return false;
  return !facetsOn(f.facets) || (!!row.item && matchesFacets(row.item, f.facets));
}

const RISK_RANK: Record<ReviewRisk, number> = { none: 0, low: 1, medium: 2, high: 3 };

export function orderRows(rows: readonly ReviewRow[], order: ReviewOrder): ReviewRow[] {
  const time = (row: ReviewRow) => Date.parse(row.at) || 0;
  return [...rows].sort((a, b) => {
    if (order === 'highest' || order === 'lowest') {
      const risk = RISK_RANK[b.risk ?? 'none'] - RISK_RANK[a.risk ?? 'none'];
      if (risk) return order === 'highest' ? risk : -risk;
    }
    const newer = time(b) - time(a);
    return (order === 'oldest' ? -newer : newer) || a.id.localeCompare(b.id);
  });
}

export type ReviewGrouping = 'none' | 'agent' | 'session';

export interface ReviewRowGroup {
  /** The agent's name or the session id. Null: the rows with neither. */
  key: string | null;
  /** The session's title. Null when it has none, or when the group is an agent. */
  title: string | null;
  rows: ReviewRow[];
}

/** Rows in the order given, gathered under their agent or session. The rows with none come last. */
export function groupRows(rows: readonly ReviewRow[], by: Exclude<ReviewGrouping, 'none'>): ReviewRowGroup[] {
  const groups = new Map<string | null, ReviewRowGroup>();
  for (const row of rows) {
    const key = by === 'agent' ? row.agent : row.sessionId;
    let group = groups.get(key);
    if (!group) {
      group = { key, title: null, rows: [] };
      groups.set(key, group);
    }
    if (by === 'session') group.title ??= row.sessionTitle;
    group.rows.push(row);
  }
  return [...groups.values()].sort((a, b) => Number(a.key === null) - Number(b.key === null));
}

/** The types, agents, people and sessions the rows hold, for the filter menu, each with its number of rows. */
export function filterOptions(rows: readonly ReviewRow[]): {
  types: Map<ReviewType, number>;
  agents: Map<string, number>;
  people: Map<string, number>;
  sessions: Map<string, { title: string | null; count: number }>;
} {
  const types = new Map<ReviewType, number>();
  const agents = new Map<string, number>();
  const people = new Map<string, number>();
  const sessions = new Map<string, { title: string | null; count: number }>();
  const add = <K>(map: Map<K, number>, key: K | null) => {
    if (key !== null) map.set(key, (map.get(key) ?? 0) + 1);
  };
  for (const row of rows) {
    add(types, rowType(row));
    add(agents, row.agent);
    add(people, row.person);
    if (!row.sessionId) continue;
    const known = sessions.get(row.sessionId);
    sessions.set(row.sessionId, { title: known?.title ?? row.sessionTitle, count: (known?.count ?? 0) + 1 });
  }
  return { types, agents, people, sessions };
}

const DAY_MS = 86_400_000;

/** The open changes opened more than `days` ago, oldest first. */
export function changesOlderThan(rows: readonly ReviewRow[], days: number, now = Date.now()): ReviewRow[] {
  return orderRows(
    rows.filter((row) => row.kind === 'change' && row.item?.status === 'needs_you' && Date.parse(row.at) < now - days * DAY_MS),
    'oldest',
  );
}
