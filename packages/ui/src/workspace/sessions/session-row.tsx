'use client';

import {
  SESSION_STATUS_TRANSLATION_KEY,
  sessionCanBeStopped,
  sessionDisplayStatus,
  sessionSource,
  type SessionDisplayStatus,
} from '../../session/actions/session-label';
import { AgentInlineMark, agentDisplayName } from '../../internal/components/agent-mark';
import { Button } from '../../primitives/button';
import { Checkbox } from '../../primitives/checkbox';
import { CountBadge } from '../../primitives/count-badge';
import { Disclosure, DisclosureContent, DisclosureTrigger } from '../../primitives/disclosure';
import Hint from '../../primitives/hint';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../primitives/dropdown-menu';
import Loading from '../../primitives/loading';
import { TypedTitle } from '../../primitives/typed-title';
import { UserAvatar } from '../../primitives/user-avatar';
import {
  getSessionDisplayTitle,
  sessionLastActivityAt,
  shortRelative,
} from '../../session/actions/project-session-list-helpers';
import type { UiTranslator } from '../../i18n';
import { useLocale, useTranslations } from '../../i18n';
import { cn } from '../../internal/lib/utils';
import { useUiViewer } from '../../providers/ui-provider';
import {
  SESSION_LIST_STATUS,
  type ProjectSession,
  type StatusTone as SessionStatusTone,
} from '@kortix/sdk';
import {
  ArchiveIcon,
  ArrowCounterClockwiseIcon,
  ChatTeardropTextIcon,
  DotsThreeIcon,
  PencilSimpleIcon,
  PushPinIcon,
  PushPinSlashIcon,
  TagIcon,
  ShareNetworkIcon,
  SquareIcon,
  TrashIcon,
} from '@phosphor-icons/react';
import { memo, useState, type ReactNode } from 'react';

import { SESSION_ACCESS_ICONS } from '../sidebar/session-filter-menu';
import { SOURCE_ICONS } from '../sidebar/session-source-icons';

import { sessionAccessMeta, sessionOwnerLabel } from './project-sessions-helpers';
import { SessionLabelBadges } from './session-label-badges';
import { sessionAccessKind, sessionOwnerKey } from './session-owner-filters';
import { SessionStarterMark, useSessionStarter } from './session-starter-mark';

/**
 * Shared CSS grid for the Sessions table header and every row (modeled on
 * Settings → People `MEMBER_GRID`): select gutter · Session · Agent · Source ·
 * Owner · Updated · Actions. On containers under `@3xl/sessions`, middle meta
 * columns drop cleanly so the session title keeps at least half the row.
 */
export const SESSION_TABLE_GRID =
  'grid grid-cols-[calc(var(--spacing)*7)_minmax(0,1fr)_3.75rem_2rem] items-center @3xl/sessions:grid-cols-[calc(var(--spacing)*7)_minmax(0,1fr)_9.5rem_7rem_9.5rem_3.75rem_2rem]';

export function SessionTableHead({
  selectedCount,
  selectableCount,
  allSelected,
  onToggleSelectAll,
}: {
  selectedCount: number;
  selectableCount: number;
  allSelected: boolean;
  onToggleSelectAll: () => void;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const tSessions = useTranslations('workspaceSessions');
  const tReminders = useTranslations('reminders');
  const head = 'text-muted-foreground truncate text-xs font-medium';
  const hasSelection = selectedCount > 0;
  const checked: boolean | 'indeterminate' = allSelected
    ? true
    : hasSelection
      ? 'indeterminate'
      : false;

  return (
    <div
      role="row"
      className={cn(SESSION_TABLE_GRID, 'group/head border-border h-9 border-b px-2')}
    >
      <span role="cell" className="relative z-10 flex items-center justify-center">
        {selectableCount > 0 ? (
          <Checkbox
            checked={checked}
            onCheckedChange={onToggleSelectAll}
            aria-label={allSelected ? tReminders('clearSelection') : tSessions('selectAll')}
            className={cn(
              "relative after:absolute after:-inset-2 pointer-coarse:after:-inset-3.5",
              !hasSelection && '[@media(hover:none)]:opacity-100 @max-3xl/sessions:opacity-100 opacity-0 group-hover/head:opacity-100 focus-visible:opacity-100',
            )}
          />
        ) : null}
      </span>
      <span role="columnheader" className={cn(head, 'pr-3')}>
        {tI18nComplete.raw('text6959b4159575')}
      </span>
      <span role="columnheader" className={cn(head, 'pr-3 @max-3xl/sessions:hidden')}>
        {tI18nComplete.raw('text11b39c93777e')}
      </span>
      <span role="columnheader" className={cn(head, 'pr-3 @max-3xl/sessions:hidden')}>
        {tI18nComplete.raw('text0e570ca6fabe')}
      </span>
      <span role="columnheader" className={cn(head, 'pr-3 @max-3xl/sessions:hidden')}>
        {tI18nComplete.raw('text4b1b8aa3608a')}
      </span>
      <span role="columnheader" className={cn(head, 'justify-self-end whitespace-nowrap pr-1 text-right overflow-visible')}>
        {tI18nComplete.raw('text3a5ecca188c0')}
      </span>
      <span aria-hidden />
    </div>
  );
}

/**
 * Owner cell: always shows the human/account owner's avatar and name (e.g.
 * "You" or "Jay Suthar") plus the sharing access icon, separated from Source so
 * Email/Slack/Trigger runs never disguise the owner.
 */
function SessionOwnerCell({ session }: { session: ProjectSession }) {
  const t = useTranslations('sidebar.filter');
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const user = useUiViewer();
  const starter = useSessionStarter(session);
  const isViewer = session.is_owner !== false;
  const access = sessionAccessKind(session);
  const AccessIcon = SESSION_ACCESS_ICONS[access];
  const accessLabel = t(`accessValue.${access}`);

  const hasHumanOwner = Boolean(session.owner_name || session.owner_email || session.is_owner === true);
  const ownerDisplay =
    starter.type === 'member'
      ? starter.label
      : hasHumanOwner
        ? session.is_owner === true
          ? t('ownerValue.you')
          : sessionOwnerLabel(session, tI18nComplete)
        : starter.label;

  const tooltip = t('ownerAccess', { owner: ownerDisplay, access: accessLabel });
  const metadataName = user?.metadata?.full_name ?? user?.metadata?.name;
  const metadataAvatar = user?.metadata?.avatar_url;

  return (
    <Hint label={tooltip} side="top" sideOffset={6}>
      <span
        className="text-muted-foreground flex min-w-0 items-center gap-1.5 pr-3 text-xs"
        aria-label={tooltip}
        data-session-owner={sessionOwnerKey(session)}
        data-session-starter={starter.type}
        data-session-shared={isViewer ? undefined : 'true'}
      >
        {starter.type === 'member' || hasHumanOwner ? (
          <UserAvatar
            size="xs"
            name={
              isViewer && typeof metadataName === 'string'
                ? metadataName
                : (session.owner_name ?? ownerDisplay)
            }
            email={isViewer ? (user?.email ?? '') : (session.owner_email ?? '')}
            avatarUrl={
              session.owner_avatar_url ??
              (isViewer && typeof metadataAvatar === 'string' ? metadataAvatar : null)
            }
          />
        ) : (
          <SessionStarterMark session={session} starter={starter} iconClassName="size-3.5 shrink-0" />
        )}
        <span className="min-w-0 flex-1 truncate">{ownerDisplay}</span>
        <AccessIcon className="size-3.5 shrink-0 opacity-75" />
      </span>
    </Hint>
  );
}

/** The count of the sessions this one spawned, as the toggle. No caret, as in
 *  the sidebar: the darker count says it is open. */
function SessionChildrenToggle({
  count,
  open,
  onToggle,
}: {
  count: number;
  open: boolean;
  onToggle: () => void;
}) {
  const t = useTranslations('sidebar.sessionList');
  const label = open ? t('collapseChildren') : t('expandChildren', { count });
  return (
    <button
      type="button"
      aria-expanded={open}
      aria-label={label}
      data-session-children-toggle="true"
      className="group/count relative z-10 focus-visible:ring-ring inline-flex min-h-6 min-w-6 shrink-0 cursor-pointer items-center justify-center rounded-md bg-transparent focus-visible:ring-2 focus-visible:outline-none pointer-coarse:after:absolute pointer-coarse:after:-inset-2.5"
      onClick={onToggle}
    >
      <CountBadge
        count={count}
        className="group-hover/count:bg-foreground/12 group-aria-expanded/count:bg-foreground/12"
      />
    </button>
  );
}

interface StatusTile {
  label: string;
  tile: string;
  icon: string;
}

const SECONDARY_TILE: Pick<StatusTile, 'tile' | 'icon'> = {
  tile: 'bg-secondary',
  icon: 'text-muted-foreground',
};

const TONE_TILE: Record<SessionStatusTone, Pick<StatusTile, 'tile' | 'icon'>> = {
  live: { tile: 'bg-kortix-green/15', icon: 'text-kortix-green' },
  actionable: { tile: 'bg-kortix-green/15', icon: 'text-kortix-green' },
  progress: { tile: 'bg-kortix-yellow/15', icon: 'text-kortix-yellow' },
  danger: { tile: 'bg-kortix-red/15', icon: 'text-kortix-red' },
  muted: SECONDARY_TILE,
};

function sessionStatusTile(
  session: ProjectSession,
  options: { deleted: boolean; metadataOnly: boolean; needsYouCount: number },
  tI18nComplete: UiTranslator,
  statusLabel: (status: SessionDisplayStatus) => string,
): StatusTile {
  if (options.deleted) {
    return {
      label: tI18nComplete.raw('textb48ff39c2e0f'),
      tile: 'bg-kortix-red/15',
      icon: 'text-kortix-red',
    };
  }
  if (options.metadataOnly) {
    return { label: tI18nComplete.raw('textdf0453d185c4'), ...SECONDARY_TILE };
  }
  const status = sessionDisplayStatus(session, options.needsYouCount);
  return { label: statusLabel(status), ...TONE_TILE[SESSION_LIST_STATUS[status].tone] };
}

export interface SessionRowActions {
  onRename: (sessionId: string, currentName: string) => void;
  onEditLabels: (session: ProjectSession) => void;
  onShare: (session: ProjectSession) => void;
  onDelete: (sessionId: string, label: string) => void;
  onRestart: (sessionId: string, label: string) => void;
  onStop: (sessionId: string, label: string) => void;
  onPin: (sessionId: string, pinned: boolean) => void;
  onArchive: (sessionId: string, archived: boolean) => void;
}

export interface SessionRowProps {
  session: ProjectSession;
  time: { relative: string; exact: string };
  open: boolean;
  onToggleOpen: (sessionId: string, open: boolean) => void;
  /** True when at least one session in the list is selected — keeps checkboxes visible. */
  hasSelection: boolean;
  selected: boolean;
  canSelect?: boolean;
  onToggleSelect: (sessionId: string) => void;
  restarting: boolean;
  stopping: boolean;
  actions: SessionRowActions;
  needsYouCount?: number;
  /** A spawned session under its parent: same columns, quieter ink, no icon tile. */
  isChild?: boolean;
  childCount?: number;
  childrenOpen?: boolean;
  onToggleChildren?: (sessionId: string) => void;
  children: ReactNode;
}

function SessionRowImpl({
  session,
  time,
  open,
  onToggleOpen,
  hasSelection,
  selected,
  canSelect = true,
  onToggleSelect,
  restarting,
  stopping,
  actions,
  needsYouCount = 0,
  isChild = false,
  childCount = 0,
  childrenOpen = false,
  onToggleChildren,
  children,
}: SessionRowProps) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const tStatus = useTranslations('sidebar.sessionList.status');
  const tLabels = useTranslations('sidebar.labels');
  const tPinArchive = useTranslations('sidebar.pinArchive');
  const tSessions = useTranslations('workspaceSessions');
  const tSpaces = useTranslations('sessionSpaces');
  const locale = useLocale();
  const [menuOpen, setMenuOpen] = useState(false);

  const title = getSessionDisplayTitle(session);
  const source = sessionSource(session, tI18nComplete);
  const SourceIcon = source.kind === 'chat' ? ChatTeardropTextIcon : SOURCE_ICONS[source.kind];
  const access = sessionAccessMeta(session, tI18nComplete);
  const isDeleted = Boolean(session.deleted_at);
  const canManageSharing = session.can_manage_sharing !== false && !isDeleted;
  const hasLifecycleActions = access.canOpen && !isDeleted;
  const canManageLifecycle = hasLifecycleActions && session.can_manage_lifecycle !== false;
  const showAccessEntry = hasLifecycleActions;
  const hasActions = hasLifecycleActions;
  const relativeLabel = time.relative ? shortRelative(time.relative, locale) : '';
  const agentSlug = session.agent_name || null;
  const agentLabel = agentSlug ? agentDisplayName(agentSlug) : null;
  const rowSelectable = canSelect && !isDeleted && session.can_access !== false;

  const statusTile = sessionStatusTile(
    session,
    {
      deleted: isDeleted,
      metadataOnly: session.can_access === false,
      needsYouCount,
    },
    tI18nComplete,
    (status) => tStatus(SESSION_STATUS_TRANSLATION_KEY[status]),
  );

  const deferAfterClose = (fn: () => void) => {
    setMenuOpen(false);
    requestAnimationFrame(() => fn());
  };

  return (
    <Disclosure
      open={open}
      onOpenChange={(next) => onToggleOpen(session.session_id, next)}
      className="group/session [content-visibility:auto] [contain-intrinsic-size:auto_44px]"
    >
      <div
        role="row"
        aria-selected={rowSelectable ? selected : undefined}
        className={cn(
          SESSION_TABLE_GRID,
          'group/row relative min-h-11 w-full cursor-pointer rounded-xl px-2 text-left transition-colors duration-fast',
          selected ? 'bg-active' : 'hover:bg-hover',
        )}
      >
        {/* Select checkbox gutter — Members table pattern */}
        <span
          role="cell"
          className="relative z-10 flex items-center justify-center"
          onClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => event.stopPropagation()}
        >
          {rowSelectable ? (
            <Checkbox
              checked={selected}
              onCheckedChange={() => onToggleSelect(session.session_id)}
              aria-label={title}
              className={cn(
                "relative after:absolute after:-inset-2 pointer-coarse:after:-inset-3.5",
                !hasSelection &&
                  '[@media(hover:none)]:opacity-100 @max-3xl/sessions:opacity-100 opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100',
              )}
            />
          ) : null}
        </span>

        {/* Session title + status mark + child count + human labels */}
        <span role="cell" className="flex min-w-0 items-center gap-2.5 pr-3">
          <span
            className={cn(
              'flex size-7 shrink-0 items-center justify-center rounded-md @max-[21rem]/sessions:hidden',
              !isChild && statusTile.tile,
            )}
            title={statusTile.label}
            aria-label={statusTile.label}
          >
            <SourceIcon className={cn('size-3.5', statusTile.icon)} />
          </span>
          <DisclosureTrigger>
            <button
              type="button"
              aria-label={tSessions(open ? 'hideDetails' : 'showDetails', { title })}
              className="flex min-w-0 items-center gap-1.5 text-left after:absolute after:inset-0 after:rounded-xl focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-ring"
            >
              <span
                className={cn(
                  'min-w-0 truncate text-sm',
                  isChild
                    ? 'text-muted-foreground group-hover/row:text-foreground'
                    : 'text-foreground',
                )}
              >
                <TypedTitle text={title} />
                {source.triggerSlug ? (
                  <span className="text-muted-foreground"> · {source.triggerSlug}</span>
                ) : null}
              </span>
            </button>
          </DisclosureTrigger>
          {session.pinned_at ? (
            <PushPinIcon
              role="img"
              aria-label={tPinArchive('pinnedMark')}
              className="text-muted-foreground size-3.5 shrink-0"
            />
          ) : null}
          {childCount > 0 && onToggleChildren ? (
            <SessionChildrenToggle
              count={childCount}
              open={childrenOpen}
              onToggle={() => onToggleChildren(session.session_id)}
            />
          ) : null}
          <SessionLabelBadges session={session} max={2} className="@max-xl/sessions:hidden" />
        </span>

        {/* Agent column: real agent icon + human name */}
        <span
          role="cell"
          className="text-muted-foreground flex min-w-0 items-center gap-1.5 pr-3 text-xs @max-3xl/sessions:hidden"
          title={agentLabel ?? undefined}
        >
          {agentSlug ? (
            <>
              <AgentInlineMark slug={agentSlug} size={14} known />
              <span className="min-w-0 truncate">{agentLabel}</span>
            </>
          ) : (
            <span>—</span>
          )}
        </span>

        {/* Source column: icon + human source label */}
        <span
          role="cell"
          className="text-muted-foreground flex min-w-0 items-center gap-1.5 pr-3 text-xs @max-3xl/sessions:hidden"
          title={source.triggerSlug ? `${source.label} · ${source.triggerSlug}` : source.label}
        >
          <SourceIcon className="size-3.5 shrink-0" />
          <span className="min-w-0 truncate">{source.label}</span>
        </span>

        {/* Owner column: avatar + owner name + access icon */}
        <span role="cell" className="min-w-0 @max-3xl/sessions:hidden">
          <SessionOwnerCell session={session} />
        </span>

        {/* Updated timestamp — always stays visible in its own aligned column */}
        <span role="cell" className="pr-1 text-right">
          {relativeLabel ? (
            <time
              className="text-muted-foreground block truncate text-xs tabular-nums"
              dateTime={sessionLastActivityAt(session)}
              title={tI18nComplete('texta680491a9229', { value0: time.exact })}
              aria-label={tI18nComplete('texta680491a9229', { value0: relativeLabel })}
            >
              {relativeLabel}
            </time>
          ) : null}
        </span>

        {/* Actions kebab — hover-reveal like MemberKebab */}
        <span
          role="cell"
          className="relative z-10 flex justify-end"
          onClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => event.stopPropagation()}
        >
          {hasActions ? (
            <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={tI18nComplete('text33da220b1a34', { value0: title })}
                  className={cn(
                    'text-muted-foreground hover:text-foreground data-[state=open]:text-foreground',
                    '[@media(hover:none)]:opacity-100 @max-3xl/sessions:opacity-100 opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100',
                    'relative pointer-coarse:after:absolute pointer-coarse:after:-inset-2.5',
                  )}
                  onClick={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                  }}
                >
                  <DotsThreeIcon />
                </Button>
              </DropdownMenuTrigger>
              {menuOpen ? (
                <DropdownMenuContent align="end">
                  {hasLifecycleActions ? (
                    <DropdownMenuItem
                      className="cursor-pointer"
                      onSelect={() =>
                        deferAfterClose(() => actions.onRename(session.session_id, title))
                      }
                    >
                      <PencilSimpleIcon />
                      {tI18nComplete.raw('text3064d79a295c')}
                    </DropdownMenuItem>
                  ) : null}
                  {hasLifecycleActions ? (
                    <DropdownMenuItem
                      className="cursor-pointer"
                      onSelect={() => deferAfterClose(() => actions.onEditLabels(session))}
                    >
                      <TagIcon />
                      {tLabels('menu')}
                    </DropdownMenuItem>
                  ) : null}
                  {showAccessEntry ? (
                    <DropdownMenuItem
                      className="cursor-pointer"
                      onSelect={() => deferAfterClose(() => actions.onShare(session))}
                    >
                      <ShareNetworkIcon />
                      {canManageSharing ? tSpaces('share') : tI18nComplete.raw('textadc01d813da0')}
                    </DropdownMenuItem>
                  ) : null}
                  {hasLifecycleActions && session.pinned_at !== undefined ? (
                    <DropdownMenuItem
                      className="cursor-pointer"
                      onSelect={() =>
                        deferAfterClose(() => actions.onPin(session.session_id, !session.pinned_at))
                      }
                    >
                      {session.pinned_at ? <PushPinSlashIcon /> : <PushPinIcon />}
                      {tPinArchive(session.pinned_at ? 'unpin' : 'pin')}
                    </DropdownMenuItem>
                  ) : null}
                  {hasLifecycleActions && session.pinned_at !== undefined ? (
                    <DropdownMenuItem
                      className="cursor-pointer"
                      onSelect={() =>
                        deferAfterClose(() =>
                          actions.onArchive(session.session_id, !session.archived_at),
                        )
                      }
                    >
                      <ArchiveIcon />
                      {tPinArchive(session.archived_at ? 'unarchive' : 'archive')}
                    </DropdownMenuItem>
                  ) : null}
                  {canManageLifecycle ? (
                    <DropdownMenuItem
                      className="cursor-pointer"
                      disabled={restarting}
                      onSelect={() =>
                        deferAfterClose(() => actions.onRestart(session.session_id, title))
                      }
                    >
                      {restarting ? <Loading /> : <ArrowCounterClockwiseIcon />}
                      {tI18nComplete.raw('text6b983a81e5e8')}
                    </DropdownMenuItem>
                  ) : null}
                  {sessionCanBeStopped(session) && canManageLifecycle ? (
                    <DropdownMenuItem
                      className="cursor-pointer"
                      disabled={stopping}
                      onSelect={() =>
                        deferAfterClose(() => actions.onStop(session.session_id, title))
                      }
                    >
                      {stopping ? <Loading /> : <SquareIcon />}
                      {tI18nComplete.raw('textcae7d57bc067')}
                    </DropdownMenuItem>
                  ) : null}
                  {canManageLifecycle ? (
                    <DropdownMenuItem
                      className="cursor-pointer"
                      variant="destructive"
                      onSelect={() =>
                        deferAfterClose(() => actions.onDelete(session.session_id, title))
                      }
                    >
                      <TrashIcon />
                      {tI18nComplete.raw('texte2d0a54968ea')}
                    </DropdownMenuItem>
                  ) : null}
                </DropdownMenuContent>
              ) : null}
            </DropdownMenu>
          ) : null}
        </span>
      </div>

      <DisclosureContent>{children}</DisclosureContent>
    </Disclosure>
  );
}

export const SessionRow = memo(SessionRowImpl);
