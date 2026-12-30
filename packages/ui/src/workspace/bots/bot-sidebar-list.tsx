'use client';

import { useMountAfterOpen } from '../../hooks/use-lazy-dialog';
import type { Bot } from '@kortix/sdk';
import { useBots, useFeatureFlag, usePrefetchBot } from '@kortix/sdk/react';
import {
  AppWindowIcon,
  DotsThreeIcon,
  LinkIcon,
  MagnifyingGlassIcon,
  PlusIcon,
  PushPinIcon,
  PushPinSlashIcon,
  SlidersHorizontalIcon,
  SquaresFourIcon,
} from '@phosphor-icons/react';
import { Fragment, lazy, Suspense, useEffect, useMemo, useState, type KeyboardEvent, type ReactNode } from 'react';

import { useRightClickMenu } from '../../internal/hooks/use-right-click-menu';
import { desktopHasFiles, openDesktopWindow } from '../../internal/lib/desktop';
import { useTranslations } from '../../i18n';
import { HoverPrefetchLink } from '../../internal/components/hover-prefetch-link';
import { uiRoutes } from '../../lib/routes';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { FadedScrollArea } from '../../primitives/faded-scroll-area';
import Hint from '../../primitives/hint';
import { InputGroupSearch, InputGroupSearchIcon, InputGroupSearchInput } from '../../primitives/input-group';
import { Skeleton } from '../../primitives/skeleton';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../primitives/dropdown-menu';
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem, useOptionalSidebar } from '../../primitives/sidebar';
import { CopyMenuItem } from '../../internal/components/copy-menu-item';
import type { AgentEditorRow } from '../../customize/agents/agent-tabs';
import { UiLink as Link, useUiPathname } from '../../providers/ui-provider';
import { createSessionOpenIntent } from '../sidebar/session-open-intent';
import { AgentSectionRows } from './agent-section-nav';
import { botMatches } from './bot-nav-model';
import { BotMarkTile } from '../../internal/components/bot-mark';
import { isMyKortixBot } from '../../lib/bot-identity';
import { BotRowState, useBotRowPreview } from './bot-status';
import { MyKortixHoverCard } from './my-kortix-hover-card';
import { pinnedFirst, useBotPins } from './bot-pins';
import { RailPinIcon } from './rail-pin-icon';

const AgentEditorDialog = lazy(() =>
  import('../../customize/agents/agent-editor-dialog').then((m) => ({ default: m.AgentEditorDialog })),
);

const QuickAgentDialog = lazy(() =>
  import('../../customize/agents/quick-agent-dialog').then((m) => ({ default: m.QuickAgentDialog })),
);

const BOT_LIST_SKELETON_ROWS = [
  ['w-24', 'w-36'],
  ['w-20', 'w-32'],
  ['w-28', 'w-28'],
] as const;

/** Above this many Bots the list gets a search field (the rail panel lists' threshold). */
const SEARCH_THRESHOLD = 10;

/** The Bot an `/agent/<botId>` route opens, or null on any other route. */
export function botIdFromPath(projectId: string, pathname: string | null | undefined): string | null {
  const base = uiRoutes().bots?.(projectId);
  if (!base || !pathname?.startsWith(`${base}/`)) return null;
  const segment = pathname.slice(base.length + 1).split('/')[0];
  return segment ? decodeURIComponent(segment) : null;
}

/**
 * Event handlers for a link that opens a Bot: on intent (a resting pointer,
 * focus, touch) they start the Bot's read and, when its chat is cached, the
 * chat session's open read (`usePrefetchBot`). A pointer that sweeps past
 * starts nothing (the session rows' rest delay). Never opens the chat.
 */
export function useBotOpenIntent(projectId: string, botId: string) {
  // One function per project (`usePrefetchBot`): the intent is made once per Bot.
  const prefetchBot = usePrefetchBot(projectId);
  const intent = useMemo(() => createSessionOpenIntent(() => prefetchBot(botId)), [prefetchBot, botId]);
  useEffect(() => () => intent.dispose(), [intent]);
  return {
    onMouseEnter: intent.pointerEnter,
    onMouseLeave: intent.pointerLeave,
    onPointerDown: intent.immediate,
    onFocus: intent.immediate,
    onTouchStart: intent.immediate,
  };
}

/** The Bot rows of a list: ArrowUp and ArrowDown move focus from one to the next. */
function moveBetweenRows(event: KeyboardEvent<HTMLElement>) {
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
  const rows = [...event.currentTarget.querySelectorAll<HTMLElement>('[data-bot-row]')];
  const index = rows.indexOf(document.activeElement as HTMLElement);
  if (index < 0) return;
  const next = rows[event.key === 'ArrowDown' ? Math.min(rows.length - 1, index + 1) : Math.max(0, index - 1)];
  event.preventDefault();
  next?.focus();
}

/**
 * The Bots column: the Bots only, one two-line row each in the API's order
 * (My Kortix first): the mark, the name, one muted line (the last message,
 * else the description), and a fixed trailing lane (the unread dot, else the
 * working ring; never a count). Above 10 Bots a search field sits on top.
 * What waits on the person (asks, results to review, what closed today) lives
 * in Review, not here.
 *
 * One column, two hosts: the sidebar panel beside the rail, and the Bots
 * page's own column under the agent rail. The plain sidebar draws the same
 * rows, one line each (`BotSidebarRow compact`, project-bots-nav.tsx). It reads the same `useBots` cache
 * entry as the page and the rail. ArrowUp and ArrowDown move between the Bot rows.
 */
export function BotSidebarList({
  projectId,
  searchClassName = 'px-2',
}: {
  projectId: string;
  /** The search field's wrapper: the rail panel aligns it to its title row (`RAIL_SEARCH_CLASS`). */
  searchClassName?: string;
}) {
  const t = useTranslations('botPage');
  const flag = useFeatureFlag(projectId, 'kortix_v2_ux');
  // The same cache entry as the rail and the Bots page (`archived: true`); v1 has no archived Bots, so none are drawn.
  const bots = useBots(flag.enabled ? projectId : null, { archived: true });
  const pathname = useUiPathname();
  const openBotId = botIdFromPath(projectId, pathname);
  const [query, setQuery] = useState('');
  const pins = useBotPins(projectId);

  const all = pinnedFirst(
    (bots.data ?? []).filter((bot) => !bot.archived_at),
    pins.top,
  );
  const needle = query.trim().toLowerCase();
  const shown = all.filter((bot) => botMatches(bot, needle));

  // A row click never marks a Bot read: a Cmd/Ctrl-click opens it in a background tab nobody reads yet.
  // The open Bot's chat marks itself read while it is visible (`BotView`).

  // The flag answered no: nothing to list (a spinner here would never stop).
  if (!flag.isLoading && !flag.enabled) return null;

  let body;
  if (flag.isLoading || bots.isLoading) {
    body = BOT_LIST_SKELETON_ROWS.map(([nameWidth, previewWidth], index) => (
      <li
        key={index}
        aria-busy={index === 0 || undefined}
        aria-hidden={index > 0 || undefined}
        className="flex h-13 items-center gap-3 rounded-xl px-2"
      >
        <Skeleton className="size-8 shrink-0 rounded-lg py-0" />
        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          <Skeleton className={cn('h-3.5 rounded-md py-0', nameWidth)} />
          <Skeleton className={cn('h-3 rounded-md py-0', previewWidth)} />
        </div>
      </li>
    ));
  } else if (bots.isError) {
    body = (
      <li className="text-muted-foreground flex items-center gap-2 px-2 py-1.5 text-sm">
        <span className="truncate">{t('sidebar.loadFailed')}</span>
        <Button variant="ghost" className="shrink-0" onClick={() => void bots.refetch()}>
          {t('tryAgain')}
        </Button>
      </li>
    );
  } else if (all.length === 0) {
    body = <li className="text-muted-foreground px-2 py-1.5 text-sm">{t('sidebar.empty')}</li>;
  } else if (shown.length === 0) {
    body = <li className="text-muted-foreground px-2 py-1.5 text-sm">{t('sidebar.noMatch')}</li>;
  } else {
    // The open Agent: its chat row, then its sections under it (as `project-bots-nav.tsx`).
    // The list draws only with `kortix_v2_ux` on, so the sections do too.
    body = shown.map((bot) =>
      bot.bot_id === openBotId ? (
        <Fragment key={bot.bot_id}>
          <BotSidebarRow projectId={projectId} bot={bot} open />
          <AgentSectionRows projectId={projectId} bot={bot} />
        </Fragment>
      ) : (
        <BotSidebarRow key={bot.bot_id} projectId={projectId} bot={bot} open={false} />
      ),
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col gap-2">
      {all.length > SEARCH_THRESHOLD ? (
        <div className={searchClassName}>
          <InputGroupSearch>
            <InputGroupSearchIcon>
              <MagnifyingGlassIcon />
            </InputGroupSearchIcon>
            <InputGroupSearchInput
              size="sm"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t('sidebar.search')}
              aria-label={t('sidebar.search')}
            />
          </InputGroupSearch>
        </div>
      ) : null}
      <FadedScrollArea fadeColor="from-sidebar" rootClassName="min-h-0 flex-1" className="h-full min-h-0">
        <div className="flex flex-col gap-4 pb-4">
          <SidebarMenu aria-label={t('title')} className="gap-0.5" onKeyDown={moveBetweenRows}>
            {body}
          </SidebarMenu>
        </div>
      </FadedScrollArea>
    </div>
  );
}

/**
 * One Bot on two lines: the 32px mark, the name in title ink over one muted
 * line, and a fixed trailing lane so every name ends on one x. Every row has
 * the same height whether or not it has a second line, so rows never change
 * rhythm; a name alone sits centred on the mark. The open row is the soft
 * `bg-active` fill. The mark's left edge is the row's `pl-2`, the same x as
 * the panel title above it.
 *
 * `compact`: one line in the main sidebar's nav rhythm (the plain sidebar's
 * Bots section): the 18px mark on the nav icons' lane, the name, the same
 * trailing lane. No second line.
 */
/** A row's preview as plain words: the markdown marks of a reply (`**`, backticks, `#`, `>`, list dashes) are not text to read. */
export function plainPreview(text: string): string {
  return text
    .replace(/```[\s\S]*?(```|$)/g, ' ')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__|~~|`)/g, '')
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function BotSidebarRow({
  projectId,
  bot,
  open,
  compact = false,
  dense = false,
}: {
  projectId: string;
  bot: Bot;
  open: boolean;
  compact?: boolean;
  /** The rail panel's row: 44px, a 28px mark, the name in 14px medium over a 13px muted line. */
  dense?: boolean;
}) {
  const sidebar = useOptionalSidebar();
  const rawPreview = useBotRowPreview(bot);
  const preview = rawPreview ? plainPreview(rawPreview) : null;
  const intent = useBotOpenIntent(projectId, bot.bot_id);
  const href = uiRoutes().bots?.(projectId, bot.bot_id);
  if (!href) return null;
  const myKortix = isMyKortixBot(bot);
  const button = (
    <SidebarMenuButton
      asChild
      isActive={open}
      tooltip={compact && !myKortix ? bot.name : undefined}
      className={cn(
        'text-sidebar-foreground [&_[data-slot=agent-mark]>svg]:size-auto!',
        compact ? 'gap-2' : dense ? 'h-12 gap-3 px-2' : 'h-13 gap-3 rounded-xl px-2',
      )}
    >
      <HoverPrefetchLink
        {...intent}
        href={href}
        prefetch
        data-bot-row=""
        aria-current={open ? 'page' : undefined}
        onClick={() => {
          if (sidebar?.isMobile) sidebar.setOpenMobile(false);
        }}
      >
        {/* The nav icons above are `size-4`: the tile is 2px wider, and `-mx-px` puts it on the same 1rem lane, so marks and names line up. */}
        {compact ? (
          <BotMarkTile bot={bot} tile={18} className="-mx-px size-[calc(var(--spacing)*4+2px)]!" />
        ) : dense ? (
          <BotMarkTile bot={bot} size={21} tile={28} />
        ) : (
          <BotMarkTile bot={bot} size={21} tile={32} />
        )}
        {compact ? (
          <span className="min-w-0 flex-1 truncate">{bot.name}</span>
        ) : (
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="text-foreground truncate text-sm leading-tight font-medium">{bot.name}</span>
            {preview ? (
              <span className="text-muted-foreground truncate text-xs leading-tight font-normal">{preview}</span>
            ) : null}
          </span>
        )}
        {/* A lane at the row's end, at least 22px, so every name ends on one x whether or not it has a
            state. It grows for a wide count ("99+"): the menu button truncates its last child, and a
            fixed lane clipped the count's left edge. */}
        <span className="flex min-w-6 shrink-0 items-center justify-end group-focus-within/menu-item:opacity-0 group-hover/menu-item:opacity-0 group-has-[[aria-expanded=true]]/menu-item:opacity-0">
          <BotRowState projectId={projectId} bot={bot} />
        </span>
      </HoverPrefetchLink>
    </SidebarMenuButton>
  );
  return (
    <SidebarMenuItem>
      {myKortix ? (
        <MyKortixHoverCard projectId={projectId} botId={bot.bot_id} side="right" align="start">
          {button}
        </MyKortixHoverCard>
      ) : (
        button
      )}
      <BotRowMenu projectId={projectId} bot={bot} href={href} compact={compact} />
    </SidebarMenuItem>
  );
}

/**
 * The row's ⋯ menu, on hover or focus: Copy link, Pin to top, Pin to left
 * rail (only with the icon rail, `sidebar_rail`) and Chat settings (the agent editor on General). The
 * pins are this person's own (`bot-pins.ts`). The settings
 * rows open the agent editor here, for a viewer who may configure the Agent.
 */
export function BotRowMenu({
  projectId,
  bot,
  href,
  compact = false,
  extra,
}: {
  projectId: string;
  bot: Bot;
  href: string;
  compact?: boolean;
  /** A host's own rows after the pins (the sidebar's Move to section). */
  extra?: ReactNode;
}) {
  const t = useTranslations('botPage.sidebar');
  const tFile = useTranslations('fileActions');
  const pins = useBotPins(projectId);
  const railOn = useFeatureFlag(projectId, 'sidebar_rail').enabled === true;
  const [editorRow, setEditorRow] = useState<AgentEditorRow | null>(null);
  const editorMounted = useMountAfterOpen(editorRow !== null);
  const pinnedTop = pins.top.includes(bot.bot_id);
  const pinnedRail = pins.rail.includes(bot.bot_id);
  const canConfigure = bot.access.configure;

  const rightClick = useRightClickMenu('.group\\/menu-item');

  const copyLink = () => {
    const url = typeof window === 'undefined' ? href : new URL(href, window.location.origin).toString();
    return navigator.clipboard.writeText(url);
  };

  return (
    <>
      <DropdownMenu open={rightClick.open} onOpenChange={rightClick.onOpenChange}>
        <DropdownMenuTrigger asChild>
          {/* A plain <button> child: the trigger's native-button check sees it on the first render. */}
          <button
            ref={rightClick.ref}
            type="button"
            aria-label={`${bot.name} options`}
            className={cn(
              'text-muted-foreground hover:text-foreground aria-expanded:text-foreground focus-visible:ring-sidebar-ring absolute right-1.5 flex',
              // A one-line compact row centres the button; a two-line row keeps it on the name's line.
              compact ? 'top-1/2 -translate-y-1/2' : 'top-1.5',
              ' size-6 items-center justify-center rounded-lg outline-hidden transition-[opacity,color] duration-fast focus-visible:ring-2 group-focus-within/menu-item:opacity-100 group-hover/menu-item:opacity-100 aria-expanded:opacity-100 md:opacity-0 [&>svg]:size-4',
            )}
          >
            <DotsThreeIcon weight="bold" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent side="right" align="start" className="min-w-52" anchor={rightClick.anchor}>
          {desktopHasFiles() ? (
            <DropdownMenuItem onSelect={() => void openDesktopWindow(href)}>
              <AppWindowIcon />
              {tFile('openInNewWindow')}
            </DropdownMenuItem>
          ) : null}
          <CopyMenuItem Item={DropdownMenuItem} icon={<LinkIcon />} copy={copyLink}>
            {t('copyLink')}
          </CopyMenuItem>
          <DropdownMenuItem onSelect={() => pins.toggle('top', bot.bot_id)}>
            {pinnedTop ? <PushPinSlashIcon /> : <PushPinIcon />}
            {pinnedTop ? t('unpinTop') : t('pinTop')}
          </DropdownMenuItem>
          {railOn ? (
            <DropdownMenuItem onSelect={() => pins.toggle('rail', bot.bot_id)}>
              <RailPinIcon />
              {pinnedRail ? t('unpinRail') : t('pinRail')}
            </DropdownMenuItem>
          ) : null}
          {extra}
          {canConfigure ? (
            <DropdownMenuItem onSelect={() => setEditorRow('general')}>
              <SlidersHorizontalIcon />
              {t('chatSettings')}
            </DropdownMenuItem>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
      {canConfigure && editorMounted ? (
        <Suspense fallback={null}>
          <AgentEditorDialog
            projectId={projectId}
            bot={bot}
            row={editorRow}
            onRowChange={setEditorRow}
            onOpenChange={(open) => setEditorRow(open ? (editorRow ?? 'general') : null)}
          />
        </Suspense>
      ) : null}
    </>
  );
}

/**
 * The Bots title row's actions, at the row's right edge: New Bot (+), then
 * All bots (the grid, to the Bots page, whose header links the templates).
 * Any workspace member may create a Bot (the API's rule).
 *
 * `onCreate`: the host's own create dialog (the Bots page). Without it, +
 * opens a dialog here and then the new Bot.
 */
export function BotRailActions({
  projectId,
  onCreate,
  leading,
  allAgents = true,
}: {
  projectId: string;
  onCreate?: () => void;
  /** A control before + (the rail panel's Agents filter). */
  leading?: ReactNode;
  /** False in the rail panel: the rail's own button already opens the Agents page. */
  allAgents?: boolean;
}) {
  const t = useTranslations('botPage');
  const [creating, setCreating] = useState(false);
  const createMounted = useMountAfterOpen(creating);
  const href = uiRoutes().bots?.(projectId);
  if (!href) return null;
  const control = 'text-muted-foreground hover:text-foreground data-[state=open]:text-foreground';
  return (
    // `-mr-1.75` cancels the `icon` button's inset: the last glyph ends on the row's edge.
    // In the rail panel the + sits on the axis of the rows' state dots and the list's scroll hint:
    // its centre is 22px from the panel edge, as theirs.
    <div className={cn('flex shrink-0 items-center gap-0.5', allAgents ? '-mr-1.75' : '-mr-3')}>
      {leading}
      <Hint label={t('newBot')} side="bottom">
        <Button
          variant="ghost"
          size="icon"
          className={control}
          aria-label={t('newBot')}
          onClick={() => (onCreate ? onCreate() : setCreating(true))}
        >
          <PlusIcon />
        </Button>
      </Hint>
      {allAgents ? (
        <Hint label={t('sidebar.allBots')} side="bottom">
          <Button asChild variant="ghost" size="icon" className={control}>
            <Link href={href} prefetch aria-label={t('sidebar.allBots')}>
              <SquaresFourIcon />
            </Link>
          </Button>
        </Hint>
      ) : null}
      {onCreate || !createMounted ? null : (
        <Suspense fallback={null}>
          <QuickAgentDialog projectId={projectId} open={creating} onOpenChange={setCreating} />
        </Suspense>
      )}
    </div>
  );
}
