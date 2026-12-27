import type { ApiReviewFile, ApiReviewItem, NeedsYouItem, ReviewItemRisk, ReviewItemStatus } from '@kortix/sdk';
import { reviewSegmentForStatus } from '@kortix/sdk';
import { create } from 'zustand';

import { ALL_DATES, withinReviewDates, type ReviewDates } from '../review/review-order';
import type { PanelScope } from './agent-panel-context';

export const REVIEW_KINDS = ['output', 'change', 'approval', 'question', 'access', 'goal', 'task'] as const;
export type PanelReviewKind = (typeof REVIEW_KINDS)[number];
/** What a person filters by. `approved` holds merged changes and finished work too; `dismissed` holds what expired. */
export const REVIEW_STATUSES = ['needs_you', 'waiting', 'approved', 'rejected', 'dismissed'] as const;
export type PanelReviewStatus = (typeof REVIEW_STATUSES)[number];
export const REVIEW_SORTS = ['created', 'updated', 'files'] as const;
export type ReviewSort = (typeof REVIEW_SORTS)[number];
export type ReviewDirection = 'asc' | 'desc';
export const REVIEW_GROUPS = ['needs_you', 'waiting', 'done'] as const;
export type PanelReviewGroup = (typeof REVIEW_GROUPS)[number];

/** One line of the Review section: a review of any kind, or an ask that waits on the person. */
export interface PanelReviewRow {
  /** The id Review uses (`<uuid>`, `cr:<id>`, `call:<id>`), else the needs-you id. */
  id: string;
  kind: PanelReviewKind;
  title: string;
  status: ReviewItemStatus;
  createdAt: string;
  updatedAt: string;
  risk: ReviewItemRisk | null;
  /** A change's number. */
  number: number | null;
  /** How many files it holds; null when nothing says so. */
  files: number | null;
  /** An output's main file: its icon says what it is. */
  file?: ApiReviewFile;
  sessionTitle: string | null;
  /** The person put it off for later; `until` null: no end. */
  snooze?: { until: string | null } | null;
  /** The ask behind it, when it waits on this person. */
  ask: NeedsYouItem | null;
}

/** How a person looks at the Review section, beside its search and its scope. An empty list narrows nothing. */
export interface ReviewPanelView {
  kinds: readonly PanelReviewKind[];
  statuses: readonly PanelReviewStatus[];
  /** The picked Agents, when they are neither "this Agent" nor "all Agents" (`agentName`s). */
  agents: readonly string[];
  dates: ReviewDates;
  sort: ReviewSort;
  direction: ReviewDirection;
}

const START: ReviewPanelView = { kinds: [], statuses: [], agents: [], dates: ALL_DATES, sort: 'created', direction: 'desc' };
const NO_FILTER = { kinds: START.kinds, statuses: START.statuses, agents: START.agents, dates: START.dates };

const useViews = create<{ views: Readonly<Record<string, ReviewPanelView>> }>(() => ({ views: {} }));

/** Kept while the page is open, per Agent page, so another tab and back changes nothing. */
export function useReviewPanelView(key: string) {
  const view = useViews((state) => state.views[key]) ?? START;
  const set = (next: Partial<ReviewPanelView>) => useViews.setState((state) => ({ views: { ...state.views, [key]: { ...(state.views[key] ?? START), ...next } } }));
  return { ...view, set, clear: () => set(NO_FILTER) };
}

/** The Agents whose reviews are listed; empty: every Agent's (pure). */
export const listedAgents = (scope: PanelScope, picked: readonly string[], own: string): readonly string[] =>
  picked.length > 0 ? picked : scope === 'agent' ? [own] : [];

/** One Agent checked or unchecked, in the terms of the scope toggle: only this one, or none, is one of its two choices (pure). */
export function toggleAgent(listed: readonly string[], name: string, own: string): { scope: PanelScope; agents: readonly string[] } {
  const next = listed.includes(name) ? listed.filter((kept) => kept !== name) : [...listed, name];
  if (next.length === 0) return { scope: 'all', agents: [] };
  if (next.length === 1 && next[0] === own) return { scope: 'agent', agents: [] };
  return { scope: 'all', agents: next };
}

const ITEM_KIND: Record<ApiReviewItem['kind'], PanelReviewKind> = { change: 'change', approval: 'approval', output: 'output', decision: 'question', batch: 'output' };

const count = (value: unknown) => (typeof value === 'number' ? value : null);

function itemRow(item: ApiReviewItem, ask: NeedsYouItem | null): PanelReviewRow {
  return {
    id: item.review_item_id,
    kind: ITEM_KIND[item.kind],
    title: item.title,
    status: item.status,
    snooze: item.snooze,
    createdAt: item.created_at,
    updatedAt: item.updated_at,
    risk: item.risk,
    number: count(item.detail?.number),
    files: item.metadata?.work?.files.length ?? count(item.detail?.files_changed),
    file: item.metadata?.work?.files[0],
    sessionTitle: item.origin_session_title ?? null,
    ask,
  };
}

function askKind(ask: NeedsYouItem): PanelReviewKind {
  switch (ask.kind) {
    case 'permission':
    case 'approval':
      return 'approval';
    case 'access':
    case 'grant':
    case 'join':
      return 'access';
    case 'review':
      return ask.review_kind === 'decision' ? 'question' : 'output';
    case 'change_request':
      return 'change';
    case 'task_ready':
      return 'task';
    default:
      return ask.kind;
  }
}

/** The Review id a needs-you item opens (`/review?id=<id>`), or null when it is answered elsewhere. */
const reviewIdOf = (ask: NeedsYouItem) => (ask.href.startsWith('/review?') ? new URLSearchParams(ask.href.slice('/review?'.length)).get('id') : null);

/**
 * Every row, each thing once: what waits on the person (`asks`), then the reviews. An ask with a review takes its facts (pure).
 * `asksOnly`: the person decides nothing but `asks`, so any other open review waits on someone else.
 */
export function reviewRows(items: readonly ApiReviewItem[], asks: readonly NeedsYouItem[], asksOnly = false): PanelReviewRow[] {
  const byId = new Map(items.map((item) => [item.review_item_id, item]));
  const rows = new Map<string, PanelReviewRow>();
  for (const ask of asks) {
    const id = reviewIdOf(ask) ?? ask.id;
    const item = byId.get(id);
    rows.set(
      id,
      item
        ? { ...itemRow(item, ask), status: 'needs_you' }
        : { id, kind: askKind(ask), title: ask.title, status: 'needs_you', createdAt: ask.created_at, updatedAt: ask.created_at, risk: ask.risk ?? null, number: null, files: null, sessionTitle: null, ask },
    );
  }
  for (const item of byId.values()) {
    if (rows.has(item.review_item_id)) continue;
    const row = itemRow(item, null);
    rows.set(item.review_item_id, asksOnly && row.status === 'needs_you' ? { ...row, status: 'waiting' } : row);
  }
  return [...rows.values()];
}

export function rowStatus({ status }: Pick<PanelReviewRow, 'status'>): PanelReviewStatus {
  if (status === 'needs_you' || status === 'rejected') return status;
  if (status === 'waiting' || status === 'changes_requested') return 'waiting';
  return status === 'dismissed' || status === 'expired' ? 'dismissed' : 'approved';
}

export const rowGroup = (row: Pick<PanelReviewRow, 'status'>): PanelReviewGroup => {
  const status = rowStatus(row);
  return status === 'needs_you' || status === 'waiting' ? status : reviewSegmentForStatus(row.status);
};

/** The rows in the picked order (pure). A row with no file count is last either way. */
export function reviewOrder(rows: readonly PanelReviewRow[], sort: ReviewSort = 'created', direction: ReviewDirection = 'desc'): PanelReviewRow[] {
  const sign = direction === 'desc' ? 1 : -1;
  const created = (a: PanelReviewRow, b: PanelReviewRow) => sign * (Date.parse(b.createdAt) - Date.parse(a.createdAt));
  return [...rows].sort((a, b) => {
    if (sort === 'updated') return sign * (Date.parse(b.updatedAt) - Date.parse(a.updatedAt)) || created(a, b);
    if (sort === 'files') {
      if (a.files === null || b.files === null) return Number(a.files === null) - Number(b.files === null) || created(a, b);
      return sign * (b.files - a.files) || created(a, b);
    }
    return created(a, b);
  });
}

/** True when a row passes the search, the types, the statuses and the dates (pure). */
export function reviewMatches(row: PanelReviewRow, needle: string, { kinds, statuses, dates }: Pick<ReviewPanelView, 'kinds' | 'statuses' | 'dates'>): boolean {
  return (
    (kinds.length === 0 || kinds.includes(row.kind)) &&
    (statuses.length === 0 || statuses.includes(rowStatus(row))) &&
    withinReviewDates(row.createdAt, dates) &&
    (row.title.toLowerCase().includes(needle) || (row.number !== null && `#${row.number}`.includes(needle)))
  );
}
