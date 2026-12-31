/**
 * The Inbox's one filter, sort and group menu as data, so the iOS system menu
 * and the sheet (Android, and an iOS binary without the menu) offer the same
 * rows. What a filter keeps is `@kortix/shared/notification-inbox`, web's rules.
 *
 * Pure: no React, React Native, or expo imports (unit-tested under bun test).
 */
import {
  INBOX_GROUPINGS,
  INBOX_ORDERS,
  INBOX_STATUSES,
  INBOX_TYPES,
  NO_INBOX_FILTERS,
  type InboxFilters,
  type InboxGrouping,
  type inboxFilterOptions,
  type InboxOrder,
  type InboxReadState,
  type InboxStatus,
  type InboxType,
} from '@kortix/shared/notification-inbox';
import { SINCE_PRESETS, type Since } from '@kortix/shared/since';

export interface InboxView {
  filters: InboxFilters;
  order: InboxOrder;
  group: InboxGrouping;
}

export const DEFAULT_INBOX_VIEW: InboxView = { filters: NO_INBOX_FILTERS, order: 'newest', group: 'status' };

export const STATUS_LABEL: Record<InboxStatus, string> = { needs_you: 'Needs you', updates: 'Updates' };
const TYPE_LABEL: Record<InboxType, string> = {
  question: 'Question',
  permission: 'Permission',
  review: 'Waiting for review',
  finished: 'Finished',
  failed: 'Failed',
  shared: 'Shared with you',
  recovered: 'Recovered',
};
const STATE_LABEL: Record<InboxReadState, string> = { unread: 'Unread', read: 'Read' };
const SINCE_LABEL: Record<(typeof SINCE_PRESETS)[number], string> = {
  today: 'Today',
  yesterday: 'Yesterday',
  week: 'Last week',
  month: 'Last month',
  older: 'Older',
};
const ORDER_LABEL: Record<InboxOrder, string> = { newest: 'Newest first', oldest: 'Oldest first', unread: 'Unread first' };
const GROUP_LABEL: Record<InboxGrouping, string> = { status: 'Status', workspace: 'Workspace', none: 'None' };

export type InboxFacetKey = 'status' | 'types' | 'state' | 'projects' | 'since' | 'sort' | 'group';

export interface InboxChoice {
  value: string;
  label: string;
  /** Loaded items the choice holds. */
  count?: number;
  checked: boolean;
}

export interface InboxFacet {
  key: InboxFacetKey;
  title: string;
  /** What is picked, for the row's trailing value; null while nothing is. */
  summary: string | null;
  choices: InboxChoice[];
}

const day = (date: Date) => date.toLocaleDateString(undefined, { day: 'numeric', month: 'short' });

export function sinceLabel(since: Since): string {
  if (since.preset !== 'custom') return SINCE_LABEL[since.preset];
  if (!since.from) return 'Custom';
  return since.to && since.to.getTime() !== since.from.getTime() ? `${day(since.from)} – ${day(since.to)}` : day(since.from);
}

/** The menu's rows. A filter with one choice narrows nothing, so it shows only while it is on. */
export function inboxFacets(view: InboxView, options: ReturnType<typeof inboxFilterOptions>): InboxFacet[] {
  const { filters } = view;
  const many = <V extends string>(
    key: 'status' | 'types' | 'state' | 'projects',
    title: string,
    values: readonly V[],
    label: (value: V) => string,
    count: (value: V) => number,
  ): InboxFacet[] => {
    const picked = filters[key] as readonly string[];
    const choices = values
      .map((value) => ({ value, label: label(value), count: count(value), checked: picked.includes(value) }))
      .filter((choice) => choice.count > 0 || choice.checked);
    if (choices.length < 2 && picked.length === 0) return [];
    const on = choices.filter((choice) => choice.checked);
    return [{ key, title, choices, summary: on.length > 1 ? String(on.length) : (on[0]?.label ?? null) }];
  };
  const projects = new Map([...options.projects].map(([id, project]) => [id, project]));
  // A picked workspace whose rows are gone keeps its row: it can be unpicked.
  for (const id of filters.projects) if (!projects.has(id)) projects.set(id, { name: 'Workspace', count: 0 });

  return [
    ...many('status', 'Status', INBOX_STATUSES, (value) => STATUS_LABEL[value], (value) => options.status.get(value) ?? 0),
    ...many('types', 'Type', INBOX_TYPES, (value) => TYPE_LABEL[value], (value) => options.types.get(value) ?? 0),
    ...many('state', 'Read state', ['unread', 'read'] as const, (value) => STATE_LABEL[value], (value) => options.state.get(value) ?? 0),
    ...many(
      'projects',
      'Workspace',
      [...projects.keys()].sort((a, b) => projects.get(a)!.name.localeCompare(projects.get(b)!.name)),
      (id) => projects.get(id)!.name,
      (id) => projects.get(id)!.count,
    ),
    {
      key: 'since',
      title: 'Since',
      summary: filters.since ? sinceLabel(filters.since) : null,
      choices: [
        ...SINCE_PRESETS.map((value) => ({ value, label: SINCE_LABEL[value], checked: filters.since?.preset === value })),
        // Opens the calendar: `pickInboxChoice` leaves the view as it is.
        { value: 'custom', label: 'Custom…', checked: filters.since?.preset === 'custom' },
      ],
    },
    {
      key: 'sort',
      title: 'Sort by',
      summary: ORDER_LABEL[view.order],
      choices: INBOX_ORDERS.map((value) => ({ value, label: ORDER_LABEL[value], checked: view.order === value })),
    },
    {
      key: 'group',
      title: 'Group by',
      summary: GROUP_LABEL[view.group],
      choices: INBOX_GROUPINGS.map((value) => ({ value, label: GROUP_LABEL[value], checked: view.group === value })),
    },
  ];
}

/** Whether a facet narrows the list; sort and group only arrange it. */
export const facetNarrows = (key: InboxFacetKey) => key !== 'sort' && key !== 'group';

/** The view after a tap on a choice. A filter toggles; a sort or a group replaces. */
export function pickInboxChoice(view: InboxView, key: InboxFacetKey, value: string): InboxView {
  switch (key) {
    case 'sort':
      return { ...view, order: value as InboxOrder };
    case 'group':
      return { ...view, group: value as InboxGrouping };
    case 'since': {
      if (value === 'custom') return view;
      const since = view.filters.since?.preset === value ? null : { preset: value as Since['preset'] };
      return { ...view, filters: { ...view.filters, since } };
    }
    default: {
      const picked = view.filters[key] as string[];
      const next = picked.includes(value) ? picked.filter((one) => one !== value) : [...picked, value];
      return { ...view, filters: { ...view.filters, [key]: next } };
    }
  }
}
