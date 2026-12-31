'use client';

import {
  type InboxFilters,
  type InboxGrouping,
  type inboxFilterOptions,
  type InboxOrder,
  INBOX_GROUPINGS,
  INBOX_ORDERS,
  INBOX_STATUSES,
  INBOX_TYPES,
  inboxFilterCount,
} from '@kortix/shared/notification-inbox';
import {
  ArrowsDownUpIcon,
  BriefcaseIcon,
  CheckSquareIcon,
  CircleDashedIcon,
  EnvelopeOpenIcon,
  EnvelopeSimpleIcon,
  EnvelopeSimpleOpenIcon,
  GitPullRequestIcon,
  HeartbeatIcon,
  QuestionIcon,
  RowsIcon,
  ShareIcon,
  ShieldWarningIcon,
  SquaresFourIcon,
  TrayIcon,
  WarningIcon,
} from '@phosphor-icons/react';
import type { ReactNode } from 'react';

import { useTranslations } from '../../i18n';
import { EntityAvatar } from '../../primitives/entity-avatar';
import { type FilterFacet, FilterMenu, type FilterOption } from '../../primitives/filter-menu';

const STATUS_ICON = { needs_you: <TrayIcon />, updates: <CheckSquareIcon /> };
const STATE_ICON = { unread: <EnvelopeSimpleIcon />, read: <EnvelopeSimpleOpenIcon /> };
const TYPE_ICON = {
  question: <QuestionIcon />,
  permission: <ShieldWarningIcon />,
  review: <GitPullRequestIcon />,
  finished: <CheckSquareIcon />,
  failed: <WarningIcon />,
  shared: <ShareIcon />,
  recovered: <HeartbeatIcon />,
};

/** The Inbox's one menu: what to keep, since when, and how to sort and group it. */
export function InboxFilterMenu({ options, filters, order, group, onFilters, onOrder, onGroup, onClear }: {
  /** What the loaded rows hold, before any filter. */
  options: ReturnType<typeof inboxFilterOptions>;
  filters: InboxFilters;
  order: InboxOrder;
  group: InboxGrouping;
  onFilters: (next: Partial<InboxFilters>) => void;
  onOrder: (next: InboxOrder) => void;
  onGroup: (next: InboxGrouping) => void;
  onClear: () => void;
}) {
  const t = useTranslations('notifications.inbox.filter');
  const active = inboxFilterCount(filters);

  /** A choice nothing has is hidden, unless it is on. */
  const facet = <V extends string>(
    key: 'status' | 'types' | 'state',
    icon: ReactNode,
    values: readonly V[],
    counts: ReadonlyMap<V, number>,
    icons: Record<V, ReactNode>,
  ): FilterFacet => {
    const chosen = filters[key] as readonly string[];
    return {
      key,
      label: t(key),
      icon,
      value: chosen,
      options: values.flatMap((value) => {
        const count = counts.get(value) ?? 0;
        return count || chosen.includes(value) ? [{ value, label: t(`${key}Option.${value}` as never), icon: icons[value], count }] : [];
      }),
      onChange: (next) => onFilters({ [key]: next }),
    };
  };
  const workspaces: FilterOption[] = [...options.projects]
    .map(([value, { name, count }]) => ({ value, label: name, icon: <EntityAvatar label={name} size="xs" />, count }))
    .sort((a, b) => a.label.localeCompare(b.label));

  return (
    <FilterMenu
      testId="inbox-filter"
      label={t('title')}
      activeLabel={t('active', { count: active })}
      active={active > 0}
      onClear={onClear}
      facets={[
        facet('status', <CircleDashedIcon />, INBOX_STATUSES, options.status, STATUS_ICON),
        facet('types', <SquaresFourIcon />, INBOX_TYPES, options.types, TYPE_ICON),
        facet('state', <EnvelopeOpenIcon />, ['unread', 'read'] as const, options.state, STATE_ICON),
        {
          key: 'projects',
          label: t('projects'),
          icon: <BriefcaseIcon />,
          options: workspaces,
          value: filters.projects,
          onChange: (projects: string[]) => onFilters({ projects }),
        },
        // One choice narrows nothing: the row shows only while it is on.
      ].filter((one) => one.options.length > 1 || one.value.length > 0)}
      since={{ value: filters.since, onChange: (since) => onFilters({ since }) }}
      view={[
        {
          key: 'sort',
          label: t('sort'),
          icon: <ArrowsDownUpIcon />,
          single: true,
          value: [order],
          options: INBOX_ORDERS.map((value) => ({ value, label: t(`sortOption.${value}`) })),
          onChange: ([next]) => next && onOrder(next as InboxOrder),
        },
        {
          key: 'group',
          label: t('group'),
          icon: <RowsIcon />,
          single: true,
          value: [group],
          options: INBOX_GROUPINGS.map((value) => ({ value, label: t(`groupOption.${value}`) })),
          onChange: ([next]) => next && onGroup(next as InboxGrouping),
        },
      ]}
    />
  );
}
