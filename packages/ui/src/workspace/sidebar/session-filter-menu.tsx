'use client';

import { canonicalAgentName } from '@kortix/shared';
import type { SessionsTab } from '../sessions/sessions-url-state';
import { uiRoutes } from '../../lib/routes';
import { resolveSectionLabels } from './session-section-labels';

import { useTranslations } from '../../i18n';
import { useState, type ComponentType } from 'react';
import { InputGroupSearch, InputGroupSearchIcon, InputGroupSearchInput } from '../../primitives/input-group';
import { UiLink as Link } from '../../providers/ui-provider';

import {
  matchesSourceFilters,
  matchesStatusFilters,
  SESSION_SOURCE_FILTERS,
  SESSION_STATUS_FILTERS,
  type SessionSourceFilter,
  type SessionStatusFilter,
} from '../../session/actions/session-label';
import {
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from '../../primitives/dropdown-menu';
import { UserAvatar } from '../../primitives/user-avatar';
import { AgentIcon } from '../../icons';
import { AgentInlineMark, agentDisplayName } from '../../internal/components/agent-mark';
import { BotMarkTile } from '../../internal/components/bot-mark';
import { formatSessionLabel } from './modal/session-labels';
import {
  matchesAccessFilters,
  matchesOwnerFilters,
  resolveAccessFacetOptions,
  resolveOwnerFacetOptions,
  resolvePageFacetVisibility,
  UNKNOWN_OWNER_KEY,
  type SessionAccessFilter,
} from '../sessions/session-owner-filters';
import { resolveLabelFacetOptions } from './session-label-facet';
import { SOURCE_ICONS } from './session-source-icons';
import { localizeUiCatalog } from '../../i18n/ui-catalog/localize-ui-catalog';
import { REMAINING_UI_TRANSLATION_KEYS } from '../../i18n/ui-catalog/remaining-ui-translation-keys.generated';
import type { UiTranslator } from '../../i18n';
import {
  selectAccessFilters,
  selectAgentFilter,
  selectGroupMode,
  selectHiddenSections,
  selectLabelFilters,
  selectOrderMode,
  selectOwnerFilters,
  selectSourceFilters,
  selectStatusFilters,
  useSessionFilterStore,
  type SessionViewSurface,
} from '../../internal/stores/session-filter-store';
import type { ProjectSession } from '@kortix/sdk';
import { useBots, useFeatureFlag, useVisibleAgents } from '@kortix/sdk/react';
import {
  ArchiveIcon,
  ArrowSquareInIcon,
  ArrowsDownUpIcon,
  ArrowsInLineVerticalIcon,
  CircleDashedIcon,
  EyeIcon,
  GlobeIcon,
  ListBulletsIcon,
  LockSimpleIcon,
  MagnifyingGlassIcon,
  SquaresFourIcon,
  TagIcon,
  TrashIcon,
  UserCircleIcon,
  UsersIcon as UsersSolid,
} from '@phosphor-icons/react';
import { SessionStatusMark } from '../../session/list/session-status-mark';

import { CountBadge } from '../../primitives/count-badge';
import {
  groupSessions,
  localizedSessionGroupModes,
  localizedSessionOrderModes,
  type SessionGroupMode,
  type SessionOrderMode,
} from './session-grouping';

/**
 * The Cursor-style nested `⋯` menu behind the sidebar's Sessions header and
 * (from the next phase) every section header. Renders only
 * `DropdownMenuContent` — the caller supplies `DropdownMenu` +
 * `DropdownMenuTrigger` — so one menu definition can hang off two different
 * triggers with no duplicated state.
 *
 * All the counting/section-listing logic below is pure and exported
 * separately from the component so the faceted-count invariant — a count
 * must equal the number of rows that render when that option is picked — has
 * something testable to pin it down. An earlier phase shipped two count bugs
 * in exactly this area because the logic lived only in JSX.
 */

export interface SessionFilterFacetOption<V extends string> {
  value: V;
  label: string;
  count: number;
}

export interface SessionFilterShowOption {
  id: string;
  label: string;
}

/**
 * Section ids the CURRENT grouping mode would offer, ignoring hidden-section
 * state — `Show` has to be able to list a section the user already hid, so it
 * can be turned back on.
 *
 * `reviewCountBySession` defaults to `{}` for callers that don't have it
 * (e.g. a test that only cares about non-`status` modes), but the component
 * below always threads the real review-center summary through: without it,
 * `status` mode's `needs-you` bucket is always empty (`sessionDisplayStatus`
 * only returns `'needs-you'` when a session's own review count is > 0), so
 * `groupSessions` drops the section and the user has no way to hide/show it.
 */
export function resolveShowOptions(
  sessions: ProjectSession[],
  mode: SessionGroupMode,
  tI18nComplete: UiTranslator,
  reviewCountBySession: Record<string, number> = {},
  ownerLabels?: { you?: string; unknown?: string },
): SessionFilterShowOption[] {
  return groupSessions(
    sessions,
    {
      mode,
      order: 'activity',
      reviewCountBySession,
      ownerLabels,
    },
    tI18nComplete,
  ).sections.map((section) => ({ id: section.id, label: section.label }));
}

/** The section ids that would actually render right now — mode, order, review
 *  state, and hidden state all applied. What `Collapse all` collapses. Same
 *  `reviewCountBySession` default and rationale as `resolveShowOptions`: pass
 *  the real summary so `needs-you` participates in "collapse everything". */
export function resolveRenderedSectionIds(
  sessions: ProjectSession[],
  mode: SessionGroupMode,
  order: SessionOrderMode,
  hiddenSections: readonly string[],
  tI18nComplete: UiTranslator,
  reviewCountBySession: Record<string, number> = {},
  ownerLabels?: { you?: string; unknown?: string },
): string[] {
  return groupSessions(
    sessions,
    {
      mode,
      order,
      reviewCountBySession,
      hiddenSections,
      ownerLabels,
    },
    tI18nComplete,
  ).sections.map((section) => section.id);
}

/**
 * Faceted checkbox options for one filter dimension.
 *
 * `facetedSessions` is already narrowed to the sessions that pass the OTHER
 * dimension's active filter — the caller does that narrowing, because which
 * dimension is "the other one" differs between Status and Source. Each
 * option's own count then comes from matching that option ALONE, which is
 * exactly the row count the list would show if the user picked only this
 * option in this facet: the invariant this whole module exists to hold.
 *
 * An option is listed when it has a nonzero count, or is already selected —
 * a selected option can legitimately count 0 (e.g. Source=Slack, Status=
 * Running, no Slack session running) and must stay reachable to deselect.
 */
function buildFacetOptions<V extends string>(
  declared: ReadonlyArray<{ value: V; label: string }>,
  facetedSessions: ProjectSession[],
  matchesOne: (session: ProjectSession, value: V) => boolean,
  active: readonly V[],
): SessionFilterFacetOption<V>[] {
  const activeSet = new Set(active);
  const options: SessionFilterFacetOption<V>[] = [];
  for (const option of declared) {
    const count = facetedSessions.filter((session) => matchesOne(session, option.value)).length;
    if (count > 0 || activeSet.has(option.value)) {
      options.push({ ...option, count });
    }
  }
  return options;
}

export function resolveStatusFacetOptions(
  sessions: ProjectSession[],
  statusFilters: readonly SessionStatusFilter[],
  sourceFilters: readonly SessionSourceFilter[],
  tI18nComplete: UiTranslator,
  sidebar = false,
): SessionFilterFacetOption<SessionStatusFilter>[] {
  const passingSource = sessions.filter((session) =>
    matchesSourceFilters(session, sourceFilters, tI18nComplete, sidebar),
  );
  return buildFacetOptions(
    localizeUiCatalog(SESSION_STATUS_FILTERS, tI18nComplete, REMAINING_UI_TRANSLATION_KEYS),
    passingSource,
    (session, value) => matchesStatusFilters(session, [value]),
    statusFilters,
  );
}

/** The sidebar lists every source, also one with no loaded session: Automated is one group there,
 *  and this menu is where its sources are named. */
export function resolveSourceFacetOptions(
  sessions: ProjectSession[],
  statusFilters: readonly SessionStatusFilter[],
  sourceFilters: readonly SessionSourceFilter[],
  tI18nComplete: UiTranslator,
  sidebar = false,
): SessionFilterFacetOption<SessionSourceFilter>[] {
  const passingStatus = sessions.filter((session) => matchesStatusFilters(session, statusFilters));
  return buildFacetOptions(
    localizeUiCatalog(SESSION_SOURCE_FILTERS, tI18nComplete, REMAINING_UI_TRANSLATION_KEYS),
    passingStatus,
    (session, value) => matchesSourceFilters(session, [value], tI18nComplete),
    sidebar ? SESSION_SOURCE_FILTERS.map((option) => option.value) : sourceFilters,
  );
}

const SOURCE_FILTER_ICONS: Record<SessionSourceFilter, ComponentType<{ className?: string }>> = {
  shared: UsersSolid,
  ...SOURCE_ICONS,
};

export const SESSION_ACCESS_ICONS: Record<
  SessionAccessFilter,
  ComponentType<{ className?: string }>
> = {
  private: LockSimpleIcon,
  restricted: UsersSolid,
  project: GlobeIcon,
};

/**
 * Localized labels for the Show submenu's section rows, keyed by the section
 * ids `groupSessions` can emit for the declared grouping modes. A missing
 * entry is silent: the row falls back to `option.label`, and a section whose
 * catalog label has no product-catalog translation key (Teams) stays the raw
 * English string in every locale. The unit test pins every id.
 *
 * Owner mode's `owner:<key>` ids are per-owner data keys and intentionally
 * have no entry: their `option.label` is localized at the source
 * (`ownerSections` labels the viewer's and the unknown owner's rows from the
 * translated `ownerLabels`, and every other owner by name or email).
 */
/** `size-1.5` filled dot — marks a facet's trigger row when that facet's own
 *  array is non-empty, so the collapsed submenu still signals "filtered". */
function FacetActiveDot() {
  return <span aria-hidden className="bg-kortix-blue mr-1 size-1.5 shrink-0 rounded-full" />;
}

export interface SessionFilterMenuProps {
  scope?: {
    label: string;
    value: SessionsTab;
    labels: Record<SessionsTab, string>;
    onChange: (value: SessionsTab) => void;
    onReset?: () => void;
  };
  projectId: string;
  sessions: ProjectSession[];
  /** Every row the surface can show, where that is more than `sessions` (the sidebar's Shared and
   *  Automated lists): what Status and Source count. Defaults to `sessions`. */
  facetSessions?: ProjectSession[];
  align?: 'start' | 'center' | 'end';
  /** Defaults to `right`, which is correct for the sidebar's triggers. A
   *  toolbar trigger at the top of a full-width page passes `bottom` so the
   *  menu drops under the button instead of relying on collision-flipping. */
  side?: 'top' | 'right' | 'bottom' | 'left';
  /** Which list this menu drives. The two surfaces share this component but NOT
   *  their state — narrowing the sessions page must not narrow the sidebar you
   *  navigate with. A surface with no choice of its own inherits the sidebar's
   *  until its first change, except for Source: the page lists every source. */
  surface?: SessionViewSurface;
  /** Review-center `needs_you` counts, keyed by session id. Optional and
   *  defaulted to `{}` so existing call sites keep compiling, but a caller
   *  that has the review summary (the sidebar does) should always pass it:
   *  without it, `status` grouping's `needs-you` section can never appear in
   *  `Show` or be reached by `Collapse all`. */
  reviewCountBySession?: Record<string, number>;
}

export function SessionFilterMenu({
  scope,
  projectId,
  sessions,
  facetSessions = sessions,
  align = 'start',
  side = 'right',
  surface = 'sidebar',
  reviewCountBySession = {},
}: SessionFilterMenuProps) {
  const t = useTranslations('sidebar.filter');
  const tPinArchive = useTranslations('sidebar.pinArchive');
  const tDeleted = useTranslations('sidebar.recentlyDeleted');
  const sessionsHref = uiRoutes().sessions(projectId);
  const archivedHref = uiRoutes().sessions(projectId, 'archived');
  const deletedHref = uiRoutes().sessions(projectId, 'deleted');
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const localizedGroupModes = localizedSessionGroupModes(tI18nComplete);
  const localizedOrderModes = localizedSessionOrderModes(tI18nComplete);
  const groupMode = useSessionFilterStore(selectGroupMode(projectId, surface));
  const orderMode = useSessionFilterStore(selectOrderMode(projectId, surface));
  const statusFilters = useSessionFilterStore(selectStatusFilters(projectId, surface));
  const sourceFilters = useSessionFilterStore(selectSourceFilters(projectId, surface));
  const hiddenSections = useSessionFilterStore(selectHiddenSections(projectId, surface));
  const ownerFilters = useSessionFilterStore(selectOwnerFilters(projectId, surface));
  const accessFilters = useSessionFilterStore(selectAccessFilters(projectId, surface));
  const toggleOwnerFilter = useSessionFilterStore((s) => s.toggleOwnerFilter);
  const toggleAccessFilter = useSessionFilterStore((s) => s.toggleAccessFilter);
  const labelFilters = useSessionFilterStore(selectLabelFilters(projectId, surface));
  const toggleLabelFilter = useSessionFilterStore((s) => s.toggleLabelFilter);
  // The Agent facet: on the sidebar (`kortix_v2_ux`) it filters agent-chat workers;
  // on the Sessions page it filters sessions by the agent that ran them.
  const agentChatFlag = useFeatureFlag(projectId, 'kortix_v2_ux');
  const sidebarAgentFacet = surface === 'sidebar' && agentChatFlag.enabled;
  const pageAgentFacet = surface === 'page';
  const bots = useBots(sidebarAgentFacet ? projectId : null, { archived: true });
  const sidebarAgents = sidebarAgentFacet ? (bots.data ?? []).filter((bot) => !bot.archived_at) : [];
  const visibleWorkspaceAgents = useVisibleAgents({ projectId: pageAgentFacet ? projectId : null });
  const pageAgents = pageAgentFacet
    ? (() => {
        const slugs = new Set<string>(visibleWorkspaceAgents.map((agent) => canonicalAgentName(agent.name)));
        for (const session of sessions) {
          if (session.agent_name) slugs.add(canonicalAgentName(session.agent_name));
        }
        return [...slugs]
          .map((slug) => ({ slug, label: agentDisplayName(slug) }))
          .sort((a, b) => a.label.localeCompare(b.label));
      })()
    : [];
  const agentFilter = useSessionFilterStore(selectAgentFilter(projectId, surface));
  const activeAgent = sidebarAgentFacet || pageAgentFacet ? agentFilter : null;
  const setAgentFilter = useSessionFilterStore((s) => s.setAgentFilter);
  // Owner and Access are the page's facets: the page lists every session the
  // viewer may open (for an account admin with session oversight, everyone's),
  // while the sidebar is the viewer's own working set.
  const pageFacets = surface !== 'sidebar';
  // A space's list is one flat history: it is ordered and filtered, never grouped.
  const deleted = scope?.value === 'deleted';
  const grouped = surface !== 'space' && !deleted;
  const ownerLabels = { you: t('ownerValue.you'), unknown: t('ownerValue.unknown') };
  const setGroupMode = useSessionFilterStore((s) => s.setGroupMode);
  const setOrderMode = useSessionFilterStore((s) => s.setOrderMode);
  const toggleStatusFilter = useSessionFilterStore((s) => s.toggleStatusFilter);
  const toggleSourceFilter = useSessionFilterStore((s) => s.toggleSourceFilter);
  const resetFilters = useSessionFilterStore((s) => s.resetFilters);
  const toggleSectionHidden = useSessionFilterStore((s) => s.toggleSectionHidden);
  const collapseAllSections = useSessionFilterStore((s) => s.collapseAllSections);

  const groupLabels: Record<SessionGroupMode, string> = {
    status: t('group.status'),
    activity: t('group.activity'),
    source: t('group.source'),
    owner: t('group.owner'),
    none: t('group.none'),
  };
  const orderLabels: Record<SessionOrderMode, string> = {
    activity: t('order.activity'),
    created: t('order.created'),
    name: t('order.name'),
  };
  const sectionLabels = resolveSectionLabels(t);
  const statusLabels: Record<SessionStatusFilter, string> = {
    running: t('statusValue.running'),
    done: t('statusValue.done'),
    stopped: t('statusValue.stopped'),
    failed: t('statusValue.failed'),
    legacy: t('statusValue.legacy'),
  };
  const sourceLabels: Record<SessionSourceFilter, string> = {
    shared: t('sourceValue.shared'),
    slack: sectionLabels.slack,
    telegram: sectionLabels.telegram,
    discord: sectionLabels.discord,
    teams: sectionLabels.teams,
    email: sectionLabels.email,
    phone: sectionLabels.phone,
    schedule: sectionLabels.schedule,
    webhook: sectionLabels.webhook,
    event: sectionLabels.event,
    manual: sectionLabels.manual,
  };
  const groupLabel = groupLabels[groupMode];
  const orderLabel = orderLabels[orderMode];

  const showOptions = resolveShowOptions(
    sessions,
    groupMode,
    tI18nComplete,
    reviewCountBySession,
    ownerLabels,
  );
  // Each facet's counts come from the sessions passing every OTHER facet, so a
  // count always equals the rows the list shows when that option alone is
  // picked. On the sidebar the owner and access facets are inert (empty).
  const activeOwners = pageFacets ? ownerFilters : [];
  const activeAccess = pageFacets ? accessFilters : [];
  const passingOwnerAndAccess = sessions.filter(
    (session) =>
      matchesOwnerFilters(session, activeOwners) && matchesAccessFilters(session, activeAccess),
  );
  const statusOptions = resolveStatusFacetOptions(
    surface === 'sidebar' ? facetSessions : passingOwnerAndAccess,
    statusFilters,
    sourceFilters,
    tI18nComplete,
    surface === 'sidebar',
  );
  const sourceOptions = resolveSourceFacetOptions(
    surface === 'sidebar' ? facetSessions : passingOwnerAndAccess,
    statusFilters,
    sourceFilters,
    tI18nComplete,
    surface === 'sidebar',
  );
  const passingStatusAndSource = sessions.filter(
    (session) =>
      matchesStatusFilters(session, statusFilters) &&
      matchesSourceFilters(session, sourceFilters, tI18nComplete),
  );
  const ownerOptions = pageFacets
    ? resolveOwnerFacetOptions(
        passingStatusAndSource.filter((session) => matchesAccessFilters(session, activeAccess)),
        activeOwners,
      )
    : [];
  const accessOptions = pageFacets
    ? resolveAccessFacetOptions(
        passingStatusAndSource.filter((session) => matchesOwnerFilters(session, activeOwners)),
        activeAccess,
      )
    : [];
  // Presence comes from every session, counts from the other facets: a pick in
  // one facet must not remove another facet's row from the open menu.
  const pageFacetVisibility = pageFacets
    ? resolvePageFacetVisibility(sessions, activeOwners, activeAccess)
    : { owner: false, access: false };
  // A space always offers its members, even when one person started every session.
  const showOwnerFacet = surface === 'space' ? ownerOptions.length > 0 : pageFacetVisibility.owner;
  const showAccessFacet = pageFacetVisibility.access;
  // Server-side facet: `sessions` already carry every selected label, so the
  // options are the labels that co-occur with the current selection.
  const labelOptions = resolveLabelFacetOptions(sessions, labelFilters);
  const labelFilterSet = new Set(labelFilters);
  // The facet stays while its filter is on, so a picked Agent can always be cleared.
  const showAgentFacet =
    sidebarAgents.length > 0 || pageAgents.length > 0 || activeAgent !== null;
  const showFiltersSection =
    statusOptions.length > 0 ||
    sourceOptions.length > 0 ||
    labelOptions.length > 0 ||
    showAgentFacet ||
    showOwnerFacet ||
    showAccessFacet;
  const hasActiveFacets =
    (scope != null && scope.value !== 'all') ||
    statusFilters.length > 0 ||
    sourceFilters.length > 0 ||
    labelFilters.length > 0 ||
    activeAgent !== null ||
    activeOwners.length > 0 ||
    activeAccess.length > 0;
  const ownerFilterSet = new Set(activeOwners);
  const accessFilterSet = new Set(activeAccess);
  const accessLabels: Record<SessionAccessFilter, string> = {
    private: t('accessValue.private'),
    restricted: t('accessValue.restricted'),
    project: t('accessValue.project'),
  };
  const hiddenSectionSet = new Set(hiddenSections);
  const statusFilterSet = new Set(statusFilters);
  const sourceFilterSet = new Set(sourceFilters);

  return (
    <DropdownMenuContent align={align} side={side} className="min-w-56 p-1">
      {grouped && (
      <FilterSubmenu
        icon={<SquaresFourIcon />}
        trigger={
          <>
            <span className="min-w-0 flex-1 truncate">{t('grouping')}</span>
            <span className="text-muted-foreground truncate text-xs">{groupLabel}</span>
          </>
        }
        className="w-40 p-1"
      >
        <DropdownMenuRadioGroup
          value={groupMode}
          onValueChange={(value) => setGroupMode(projectId, value as SessionGroupMode, surface)}
        >
          {localizedGroupModes.map((mode) => (
            <FilterRadioItem key={mode.value} value={mode.value}>
              {groupLabels[mode.value]}
            </FilterRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </FilterSubmenu>
      )}

      {!deleted && (
        <FilterSubmenu
          icon={<ArrowsDownUpIcon />}
          trigger={
            <>
              <span className="min-w-0 flex-1 truncate">{t('ordering')}</span>
              <span className="text-muted-foreground truncate text-xs">{orderLabel}</span>
            </>
          }
          className="w-40 p-1"
        >
          <DropdownMenuRadioGroup
            value={orderMode}
            onValueChange={(value) => setOrderMode(projectId, value as SessionOrderMode, surface)}
          >
            {localizedOrderModes.map((mode) => (
              <FilterRadioItem key={mode.value} value={mode.value}>
                {orderLabels[mode.value]}
              </FilterRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </FilterSubmenu>
      )}

      {grouped && showOptions.length > 0 && (
        <FilterSubmenu
          icon={<EyeIcon />}
          trigger={
            <>
              <span className="min-w-0 flex-1 truncate">{t('show')}</span>
            </>
          }
          className="w-48 p-1"
        >
          {showOptions.map((option) => (
            <FilterCheckboxItem
              key={option.id}
              checked={!hiddenSectionSet.has(option.id)}
              onCheckedChange={() => toggleSectionHidden(projectId, option.id, surface)}
            >
              {sectionLabels[option.id] ?? option.label}
            </FilterCheckboxItem>
          ))}
        </FilterSubmenu>
      )}

      {(scope || showFiltersSection) && (
        <>
          {!deleted && <DropdownMenuSeparator />}
          <div className="flex items-center justify-between gap-2 pr-1">
            <DropdownMenuLabel className="flex-1">{t('filters')}</DropdownMenuLabel>
            <DropdownMenuItem
              disabled={!hasActiveFacets}
              className="text-muted-foreground w-auto shrink-0 cursor-pointer justify-end px-2 text-xs font-medium"
              onSelect={(event) => {
                // Reset stays legible without collapsing the menu the user is
                // mid-adjustment in — same "stay open" contract as every
                // checkbox row below.
                event.preventDefault();
                if (scope?.onReset) scope.onReset();
                else resetFilters(projectId, surface);
              }}
            >
              {t('reset')}
            </DropdownMenuItem>
          </div>
          {scope && (
            <FilterSubmenu
              icon={<UserCircleIcon />}
              trigger={
                <>
                  <span className="min-w-0 flex-1 truncate">{scope.label}</span>
                  {scope.value !== 'all' && <FacetActiveDot />}
                </>
              }
              className="min-w-56 p-1"
            >
              <DropdownMenuRadioGroup
                value={scope.value}
                onValueChange={(value) => scope.onChange(value as SessionsTab)}
              >
                {(['all', 'me', 'others', 'automated'] as const).map((value) => (
                  <FilterRadioItem key={value} value={value}>{scope.labels[value]}</FilterRadioItem>
                ))}
                <DropdownMenuSeparator />
                <FilterRadioItem value="archived">{scope.labels.archived}</FilterRadioItem>
                <FilterRadioItem value="deleted">{scope.labels.deleted}</FilterRadioItem>
              </DropdownMenuRadioGroup>
            </FilterSubmenu>
          )}
          {!deleted && showAgentFacet && (
            <FilterSubmenu
              icon={<AgentIcon />}
              trigger={
                <>
                  <span className="min-w-0 flex-1 truncate">{tI18nComplete.raw('text11b39c93777e')}</span>
                  {activeAgent && <FacetActiveDot />}
                </>
              }
              className="w-56 p-1"
            >
              <AgentFilterOptions
                value={activeAgent ?? ''}
                onChange={(value) => setAgentFilter(projectId, value || null, surface)}
                allLabel={tI18nComplete.raw('text54c32d3e2cfa')}
                options={sidebarAgentFacet
                  ? sidebarAgents.map((bot) => ({
                      value: bot.bot_id,
                      label: bot.name,
                      icon: <BotMarkTile bot={bot} tile={18} />,
                    }))
                  : pageAgents.map(({ slug, label }) => ({
                      value: slug,
                      label,
                      slug,
                      icon: <AgentInlineMark slug={slug} size={14} known />,
                    }))}
              />
            </FilterSubmenu>
          )}
          {!deleted && statusOptions.length > 0 && (
            <FilterSubmenu
              icon={<CircleDashedIcon />}
              trigger={
                <>
                  <span className="min-w-0 flex-1 truncate">{t('status')}</span>
                  {statusFilters.length > 0 && <FacetActiveDot />}
                </>
              }
              className="w-48 p-1"
            >
              {statusOptions.map((option) => (
                <FilterCheckboxItem
                  key={option.value}
                  checked={statusFilterSet.has(option.value)}
                  onCheckedChange={() => toggleStatusFilter(projectId, option.value, surface)}
                >
                  <span className="flex size-4 shrink-0 items-center justify-center">
                    <SessionStatusMark status={option.value} />
                  </span>
                  <span className="min-w-0 flex-1 truncate">{statusLabels[option.value]}</span>
                  <CountBadge count={option.count} className="ml-auto" />
                </FilterCheckboxItem>
              ))}
            </FilterSubmenu>
          )}
          {!deleted && sourceOptions.length > 0 && (
            <FilterSubmenu
              icon={<ArrowSquareInIcon />}
              trigger={
                <>
                  <span className="min-w-0 flex-1 truncate">{t('source')}</span>
                  {sourceFilters.length > 0 && <FacetActiveDot />}
                </>
              }
              className="w-48 p-1"
            >
              {sourceOptions.map((option) => {
                const OptionIcon = SOURCE_FILTER_ICONS[option.value];
                return (
                  <FilterCheckboxItem
                    key={option.value}
                    checked={sourceFilterSet.has(option.value)}
                    onCheckedChange={() => toggleSourceFilter(projectId, option.value, surface)}
                  >
                    <OptionIcon className="size-4" />
                    <span className="min-w-0 flex-1 truncate">{sourceLabels[option.value]}</span>
                    {option.count > 0 && <CountBadge count={option.count} className="ml-auto" />}
                  </FilterCheckboxItem>
                );
              })}
            </FilterSubmenu>
          )}
          {!deleted && labelOptions.length > 0 && (
            <FilterSubmenu
              icon={<TagIcon />}
              trigger={
                <>
                  <span className="min-w-0 flex-1 truncate">{t('labels')}</span>
                  {labelFilters.length > 0 && <FacetActiveDot />}
                </>
              }
              className="max-h-80 w-56 overflow-y-auto p-1"
            >
              {labelOptions.map((option) => (
                <FilterCheckboxItem
                  key={option.value}
                  checked={labelFilterSet.has(option.value)}
                  onCheckedChange={() => toggleLabelFilter(projectId, option.value, surface)}
                >
                  <TagIcon className="size-4" />
                  <span className="min-w-0 flex-1 truncate">{formatSessionLabel(option.value)}</span>
                  <CountBadge count={option.count} className="ml-auto" />
                </FilterCheckboxItem>
              ))}
            </FilterSubmenu>
          )}
          {!deleted && showOwnerFacet && (
            <FilterSubmenu
              icon={<UserCircleIcon />}
              trigger={
                <>
                  <span className="min-w-0 flex-1 truncate">{surface === 'space' ? t('members') : t('owner')}</span>
                  {activeOwners.length > 0 && <FacetActiveDot />}
                </>
              }
              className="max-h-80 w-56 overflow-y-auto p-1"
            >
              {ownerOptions.map((option) => {
                // A space names everyone, the viewer included: its menu reads as a list of members.
                const label = option.isViewer && surface !== 'space'
                  ? t('ownerValue.you')
                  : option.value === UNKNOWN_OWNER_KEY
                    ? t('ownerValue.unknown')
                    : (option.name ?? option.email ?? option.value);
                return (
                  <FilterCheckboxItem
                    key={option.value}
                    checked={ownerFilterSet.has(option.value)}
                    onCheckedChange={() => toggleOwnerFilter(projectId, option.value, surface)}
                  >
                    <UserAvatar
                      size="xs"
                      name={option.name ?? undefined}
                      email={option.email ?? ''}
                      avatarUrl={option.avatarUrl}
                      colorKey={option.value}
                    />
                    <span className="min-w-0 flex-1 truncate">{label}</span>
                    <CountBadge count={option.count} className="ml-auto" />
                  </FilterCheckboxItem>
                );
              })}
            </FilterSubmenu>
          )}
          {!deleted && showAccessFacet && (
            <FilterSubmenu
              icon={<LockSimpleIcon />}
              trigger={
                <>
                  <span className="min-w-0 flex-1 truncate">{t('access')}</span>
                  {activeAccess.length > 0 && <FacetActiveDot />}
                </>
              }
              className="w-52 p-1"
            >
              {accessOptions.map((option) => {
                const OptionIcon = SESSION_ACCESS_ICONS[option.value];
                return (
                  <FilterCheckboxItem
                    key={option.value}
                    checked={accessFilterSet.has(option.value)}
                    onCheckedChange={() => toggleAccessFilter(projectId, option.value, surface)}
                  >
                    <OptionIcon className="size-4" />
                    <span className="min-w-0 flex-1 truncate">{accessLabels[option.value]}</span>
                    <CountBadge count={option.count} className="ml-auto" />
                  </FilterCheckboxItem>
                );
              })}
            </FilterSubmenu>
          )}
        </>
      )}

      {grouped && <DropdownMenuSeparator />}

      {grouped && (
      <DropdownMenuItem
        className="cursor-pointer"
        onSelect={() =>
          collapseAllSections(
            projectId,
            resolveRenderedSectionIds(
              sessions,
              groupMode,
              orderMode,
              hiddenSections,
              tI18nComplete,
              reviewCountBySession,
              ownerLabels,
            ),
            surface,
          )
        }
      >
        <ArrowsInLineVerticalIcon />
        {t('collapseAll')}
      </DropdownMenuItem>
      )}
      {/* The sidebar hides archived and deleted sessions; the sessions page lists them. */}
      {!pageFacets && sessionsHref && archivedHref && deletedHref && (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuItem asChild className="cursor-pointer">
            <Link href={sessionsHref}>
              <ListBulletsIcon />
              {tI18nComplete.raw('text78648d4d6649')}
            </Link>
          </DropdownMenuItem>
          <DropdownMenuItem asChild className="cursor-pointer">
            <Link href={archivedHref}>
              <ArchiveIcon />
              {tPinArchive('showArchived')}
            </Link>
          </DropdownMenuItem>
          <DropdownMenuItem asChild className="cursor-pointer">
            <Link href={deletedHref}>
              <TrashIcon />
              {tDeleted('view')}
            </Link>
          </DropdownMenuItem>
        </>
      )}
    </DropdownMenuContent>
  );
}

function AgentFilterOptions({
  options,
  value,
  onChange,
  allLabel,
}: {
  options: { value: string; label: string; slug?: string; icon: React.ReactNode }[];
  value: string;
  onChange: (value: string) => void;
  allLabel: string;
}) {
  const t = useTranslations('botPage.sidebar');
  const [query, setQuery] = useState('');
  const term = query.trim().toLowerCase();
  const matches = options.filter(({ label, slug }) =>
    label.toLowerCase().includes(term) || slug?.toLowerCase().includes(term),
  );

  return (
    <>
      <div className="p-0.5 max-md:px-0 max-md:pb-2">
        <InputGroupSearch>
          <InputGroupSearchIcon>
            <MagnifyingGlassIcon />
          </InputGroupSearchIcon>
          <InputGroupSearchInput
            size="sm"
            placeholder={t('search')}
            aria-label={t('search')}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              // Keep text editing out of menu typeahead. Up, Down and Escape still navigate.
              if (!['ArrowDown', 'ArrowUp', 'Escape', 'Tab'].includes(event.key)) {
                event.stopPropagation();
              }
            }}
          />
        </InputGroupSearch>
      </div>
      <DropdownMenuRadioGroup value={value} onValueChange={onChange} className="max-h-64 overflow-y-auto">
        {!term && (
          <FilterRadioItem value="">
            <span className="flex size-4.5 shrink-0 items-center justify-center">
              <AgentIcon />
            </span>
            <span className="min-w-0 flex-1 truncate">{allLabel}</span>
          </FilterRadioItem>
        )}
        {matches.map((option) => (
          <FilterRadioItem key={option.value} value={option.value}>
            <span className="flex size-4.5 shrink-0 items-center justify-center">{option.icon}</span>
            <span className="min-w-0 flex-1 truncate">{option.label}</span>
          </FilterRadioItem>
        ))}
        {term && matches.length === 0 && (
          <div role="status" className="text-muted-foreground px-2 py-1.5 text-sm">
            {t('noMatch')}
          </div>
        )}
      </DropdownMenuRadioGroup>
    </>
  );
}

function FilterSubmenu({
  icon,
  trigger,
  className,
  children,
}: {
  /** The row's leading glyph: every row of the menu carries one. */
  icon: React.ReactNode;
  trigger: React.ReactNode;
  className: string;
  children: React.ReactNode;
}) {
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>
        {icon}
        {trigger}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className={className}>{children}</DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

function FilterRadioItem(props: React.ComponentProps<typeof DropdownMenuRadioItem>) {
  return <DropdownMenuRadioItem {...props} onSelect={(event) => event.preventDefault()} />;
}
/** A multi-select row: a checkbox, since several can be on at once. */
function FilterCheckboxItem(props: React.ComponentProps<typeof DropdownMenuCheckboxItem>) {
  return <DropdownMenuCheckboxItem indicator="checkbox" {...props} onSelect={(event) => event.preventDefault()} />;
}
