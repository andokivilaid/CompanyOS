'use client';

import {
  ArrowsDownUpIcon, ChatCircleDotsIcon, ChatsIcon, CheckCircleIcon, CheckSquareIcon, CircleDashedIcon,
  FileCodeIcon, FileDocIcon, FileIcon, FilePdfIcon, FileTextIcon, FilmStripIcon, GearIcon, GitMergeIcon,
  GitPullRequestIcon, GlobeIcon, HourglassIcon, ImageIcon, LightningIcon, PresentationChartIcon, RobotIcon,
  RowsIcon, ShieldCheckIcon, SquaresFourIcon, TableIcon, TrayIcon, UserIcon, WarningIcon,
} from '@phosphor-icons/react';
import { agentDisplayName } from '@kortix/shared';
import { useMemo } from 'react';
import { RiskGlyph } from '../../files/project/components/risk-badge';
import { useTranslations } from '../../i18n';
import { useAccountMembers } from '../../internal/account-hub/use-account-members';
import { AgentMark } from '../../internal/components/agent-mark';
import { useBillingAccountId } from '../../internal/stores/billing-account-context';
import { Avatar, AvatarFallback, AvatarImage } from '../../primitives/avatar';
import { type FilterFacet, FilterMenu, type FilterOption } from '../../primitives/filter-menu';
import { useUiViewerId } from '../../providers/ui-provider';
import { outputKind } from './output-shape';
import { REVIEW_ORDERS, type ReviewOrder } from './review-order';
import { filterCount, type filterOptions, NO_FILTERS, REVIEW_TYPES, type ReviewFilters, type ReviewGrouping, type ReviewType } from './review-rows';
import type { ReviewItem, ReviewSegment } from './types';

export type ReviewRiskFacet = 'high' | 'medium' | 'low' | 'none';
export type ReviewStateFacet = 'conflict' | 'ready' | 'nothing';
export type ReviewOutputFacet =
  | 'pdf'
  | 'doc'
  | 'sheet'
  | 'slides'
  | 'web'
  | 'image'
  | 'video'
  | 'code'
  | 'config'
  | 'other';

/** Review's filter: each facet narrows the list; an empty facet narrows nothing. */
export interface ReviewFacets {
  risk: ReviewRiskFacet[];
  state: ReviewStateFacet[];
  output: ReviewOutputFacet[];
}

export const NO_FACETS: ReviewFacets = { risk: [], state: [], output: [] };

const RISKS: ReviewRiskFacet[] = ['high', 'medium', 'low', 'none'];
const STATES: ReviewStateFacet[] = ['conflict', 'ready', 'nothing'];
const OUTPUTS: ReviewOutputFacet[] = ['pdf', 'doc', 'sheet', 'slides', 'web', 'image', 'video', 'code', 'config', 'other'];

/** The merge state of a change the server rated; null for anything else. */
function stateOf(item: ReviewItem): ReviewStateFacet | null {
  if (item.kind !== 'change') return null;
  const blocked = item.detail.blocked?.code;
  if (blocked === 'conflict') return 'conflict';
  if (blocked === 'nothing_to_merge') return 'nothing';
  return item.detail.ready ? 'ready' : null;
}

function outputsOf(item: ReviewItem): ReviewOutputFacet[] {
  if (item.kind === 'change') return item.detail.fileKinds ?? [];
  if (item.kind !== 'output') return [];
  return (item.detail.work?.files ?? item.detail.files ?? []).map(({ path }) => {
    if (/\.pdf$/i.test(path)) return 'pdf';
    if (/\.(pptx?|odp)$/i.test(path)) return 'slides';
    if (/\.(xlsx?|ods|csv)$/i.test(path)) return 'sheet';
    const kind = outputKind(path);
    return kind === 'document' ? 'doc' : kind === 'page' ? 'web' : kind;
  });
}

/** True when the item passes every facet that has a value. */
export function matchesFacets(item: ReviewItem, f: ReviewFacets): boolean {
  if (f.risk.length > 0 && !f.risk.includes(item.risk as ReviewRiskFacet)) return false;
  if (f.state.length > 0) {
    const state = stateOf(item);
    if (!state || !f.state.includes(state)) return false;
  }
  if (f.output.length > 0 && !outputsOf(item).some((k) => f.output.includes(k))) return false;
  return true;
}

const facetIcons = {
  ready: CheckCircleIcon, conflict: WarningIcon, nothing: CircleDashedIcon,
  pdf: FilePdfIcon, doc: FileDocIcon, sheet: TableIcon, slides: PresentationChartIcon,
  web: GlobeIcon, image: ImageIcon, video: FilmStripIcon, code: FileCodeIcon,
  config: GearIcon, other: FileIcon,
};

function FacetIcon({ value }: { value: ReviewRiskFacet | ReviewOutputFacet | ReviewStateFacet }) {
  if (value === 'high' || value === 'medium' || value === 'low' || value === 'none') {
    return <RiskGlyph level={value} className={value === 'high' ? 'text-kortix-red size-4' : 'size-4'} />;
  }
  const Icon = facetIcons[value];
  return <Icon />;
}

const TYPE_ICONS = {
  output: FileTextIcon, change: GitPullRequestIcon, quick: LightningIcon, approval: ShieldCheckIcon,
  question: ChatCircleDotsIcon, finished: CheckSquareIcon,
} satisfies Record<ReviewType, unknown>;

const VIEW_ICONS = { needs_you: TrayIcon, waiting: HourglassIcon, done: CheckCircleIcon };

type Narrowing = Omit<ReviewFilters, 'query'>;

/** The Review list's filter: what kind of thing, from which agent or person, and since when. */
export function ReviewFilterMenu({ items, filters, onChange, options, typeLabels, view, order, setOrder, group, setGroup, onOpen, onClose }: {
  /** The view's items before the risk, state and file filters. */
  items: ReviewItem[];
  filters: Narrowing;
  onChange: (next: Narrowing) => void;
  options: ReturnType<typeof filterOptions>;
  typeLabels: Record<ReviewType, string>;
  /** Needs you, Waiting or Done, where no switcher beside the menu says it. */
  view?: { value: ReviewSegment; counts: Partial<Record<ReviewSegment, number>>; onChange: (next: ReviewSegment) => void };
  order: ReviewOrder;
  setOrder: (value: ReviewOrder) => void;
  group: ReviewGrouping;
  setGroup: (value: ReviewGrouping) => void;
  /** The menu opened: the page reads more of the list, so the choices are whole. */
  onOpen?: () => void;
  /** The menu closed: the page may now open the first match. */
  onClose?: () => void;
}) {
  const t = useTranslations('hardcodedUi.reviewPage.filter');
  const tPage = useTranslations('hardcodedUi.reviewPage');
  const tWork = useTranslations('hardcodedUi.reviewWork');
  const viewer = useUiViewerId();
  const { emailByUserId, avatarByUserId } = useAccountMembers(useBillingAccountId());
  const { facets } = filters;
  const active = filterCount(filters);

  // How many items each risk, state and file type holds, in one pass.
  const counts = useMemo(() => {
    const tally = new Map<string, number>();
    const add = (key: string) => tally.set(key, (tally.get(key) ?? 0) + 1);
    for (const item of items) {
      add(`risk:${item.risk}`);
      const state = stateOf(item);
      if (state) add(`state:${state}`);
      for (const output of new Set(outputsOf(item))) add(`output:${output}`);
    }
    return tally;
  }, [items]);

  /** A filter with one choice narrows nothing: it shows only while it is on. */
  const useful = (facet: FilterFacet, from = 2) => facet.options.length >= from || facet.value.length > 0;
  const listFacet = (
    key: 'types' | 'agents' | 'people' | 'sessions',
    icon: FilterFacet['icon'],
    label: string,
    choices: FilterOption[],
  ): FilterFacet => ({
    key: { types: 'type', agents: 'agent', people: 'person', sessions: 'session' }[key],
    label,
    icon,
    options: choices,
    value: filters[key],
    onChange: (next) => onChange({ ...filters, [key]: next }),
  });
  const itemFacet = <K extends keyof ReviewFacets>(key: K, icon: FilterFacet['icon'], label: string, values: readonly ReviewFacets[K][number][]): FilterFacet => {
    const chosen = facets[key] as readonly string[];
    return {
      key,
      label,
      icon,
      // A choice that would keep nothing is hidden, unless it is on.
      options: values.flatMap((value) => {
        const count = counts.get(`${key}:${value}`) ?? 0;
        return count || chosen.includes(value) ? [{ value, label: t(`${key}.${value}` as never), icon: <FacetIcon value={value} />, count }] : [];
      }),
      value: chosen,
      onChange: (next) => onChange({ ...filters, facets: { ...facets, [key]: next } }),
    };
  };
  /** The choices the rows hold, plus any that is on, so it can be undone. */
  const kept = (held: Iterable<string>, on: readonly string[]) => [...new Set([...held, ...on])];
  const byLabel = (a: FilterOption, b: FilterOption) => a.label.localeCompare(b.label);

  const agents = kept(options.agents.keys(), filters.agents)
    .map((slug) => ({ value: slug, label: agentDisplayName(slug), icon: <AgentMark slug={slug} hint={false} />, count: options.agents.get(slug) ?? 0 }))
    .sort(byLabel);
  const people = kept(options.people.keys(), filters.people)
    .map((id) => {
      const label = id === viewer ? tWork('you') : (emailByUserId.get(id)?.split('@')[0] ?? t('someone'));
      const photo = avatarByUserId.get(id);
      return {
        value: id,
        label,
        icon: (
          <Avatar className="size-5">
            {photo ? <AvatarImage src={photo} alt="" /> : null}
            <AvatarFallback className="text-xs">{label.slice(0, 1).toUpperCase()}</AvatarFallback>
          </Avatar>
        ),
        count: options.people.get(id) ?? 0,
      };
    })
    .sort(byLabel);
  const sessions = kept(options.sessions.keys(), filters.sessions)
    .map((id) => ({ value: id, label: options.sessions.get(id)?.title ?? tPage('untitledSession'), count: options.sessions.get(id)?.count ?? 0 }))
    .sort(byLabel);

  const status: FilterFacet[] = view
    ? [{
        key: 'status',
        label: t('status'),
        icon: <CircleDashedIcon />,
        single: true,
        value: [view.value],
        // An empty view is not offered. Needs you, the home view, and the open one stay.
        options: (['needs_you', 'waiting', 'done'] as const).flatMap((value) => {
          const Icon = VIEW_ICONS[value];
          const count = view.counts[value];
          return value === 'needs_you' || value === view.value || count === undefined || count > 0
            ? [{ value, label: tPage(`view.${value}`), icon: <Icon />, count }]
            : [];
        }),
        onChange: ([next]) => next && view.onChange(next as ReviewSegment),
      }]
    : [];

  return (
    <FilterMenu
      testId="review-filter"
      align="start"
      label={t('title')}
      activeLabel={t('active', { count: active })}
      active={active > 0}
      onOpen={onOpen}
      onClose={onClose}
      onClear={() => onChange(NO_FILTERS)}
      facets={[
        ...status,
        ...[
          listFacet('types', <SquaresFourIcon />, t('type'), REVIEW_TYPES.flatMap((type) => {
            const Icon = TYPE_ICONS[type];
            const count = options.types.get(type) ?? 0;
            return count || filters.types.includes(type) ? [{ value: type, label: typeLabels[type], icon: <Icon />, count }] : [];
          })),
          listFacet('agents', <RobotIcon />, t('agent'), agents),
          listFacet('people', <UserIcon />, t('person'), people),
          listFacet('sessions', <ChatsIcon />, t('session'), sessions),
        ].filter((facet) => useful(facet)),
        ...[
          itemFacet('output', <FileTextIcon />, t('fileType'), OUTPUTS),
          itemFacet('risk', <WarningIcon />, t('risk.title'), RISKS),
          itemFacet('state', <GitMergeIcon />, t('state.title'), STATES),
        ].filter((facet) => useful(facet)),
      ]}
      since={{ value: filters.since, onChange: (since) => onChange({ ...filters, since }) }}
      view={[
        {
          key: 'sort', label: t('sort'), icon: <ArrowsDownUpIcon />, single: true, value: [order],
          options: REVIEW_ORDERS.map((value) => ({ value, label: t(value) })),
          onChange: ([next]) => next && setOrder(next as ReviewOrder),
        },
        {
          key: 'group', label: t('group'), icon: <RowsIcon />, single: true, value: [group],
          options: [{ value: 'none', label: t('noGroup') }, { value: 'agent', label: t('agent') }, { value: 'session', label: t('session') }],
          onChange: ([next]) => next && setGroup(next as ReviewGrouping),
        },
      ]}
    />
  );
}
