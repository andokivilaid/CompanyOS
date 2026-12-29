'use client';

import type { Bot, NeedsYouItem } from '@kortix/sdk';
import { useMarkBotUnread, useNeedsYou } from '@kortix/sdk/react';
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CircleIcon,
  DotsThreeIcon,
  FolderSimpleIcon,
  PencilSimpleIcon,
  PlusIcon,
  RowsPlusBottomIcon,
  SquaresFourIcon,
  TrashIcon,
} from '@phosphor-icons/react';
import { lazy, Suspense, useEffect, useRef, useState, type DragEvent, type ReactNode } from 'react';

import { useMountAfterOpen } from '../../hooks/use-lazy-dialog';
import { hasOpenFloatingLayer } from '../../lib/z-stack';
import { errorToast } from '../../primitives/toast';
import { inHeldOrder, isQuiet, needsVerb, useAgentDraft } from './agent-row-line';
import { useLocale, useTranslations } from '../../i18n';
import { BotMarkTile } from '../../internal/components/bot-mark';
import { HoverPrefetchLink } from '../../internal/components/hover-prefetch-link';
import { isMyKortixBot } from '../../lib/bot-identity';
import { uiRoutes } from '../../lib/routes';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '../../primitives/dropdown-menu';
import Hint from '../../primitives/hint';
import { SidebarMenuButton, SidebarMenuItem, useOptionalSidebar } from '../../primitives/sidebar';
import { Skeleton } from '../../primitives/skeleton';
import { StatusDot } from '../../primitives/status';
import { UiLink as Link } from '../../providers/ui-provider';
import { AgentSectionRows } from './agent-section-nav';
import {
  fileAgent,
  headingsOf,
  moveGroupOnto,
  placeAgents,
  removeSection,
  TOP_GROUP,
  updateAgentGroups,
  useAgentGroups,
  useRestFolded,
  type AgentGroup,
} from './agent-groups';
import { botRowSignal, type BotRowSignal } from './bot-nav-model';
import { BotRailAgentFilter } from './bot-rail-panel';
import { setBotRailView, useBotRailView } from './bot-rail-state';
import { BotRowMenu, plainPreview, useBotOpenIntent } from './bot-sidebar-list';
import { FoldButton } from '../sidebar/fold-button';
import { BOT_SIGNAL_TONE, useBotRowPreview } from './bot-status';
import { AgentHoverCard } from './agent-hover-card';
import { useAgentFileDrop } from './use-agent-file-drop';
import { MyKortixSidebarCard } from './my-kortix-hover-card';
import { SessionBriefCardHost } from '../sidebar/session-brief-hover-card';
import { NameField } from './name-field';

const QuickAgentDialog = lazy(() =>
  import('../../customize/agents/quick-agent-dialog').then((m) => ({ default: m.QuickAgentDialog })),
);

/** What a dragged row or section heading carries. The type is all `dragover` may read. */
const AGENT_DRAG = 'application/x-kortix-agent';
const GROUP_DRAG = 'application/x-kortix-agent-group';
const NAME_MAX = 40;
/** The radio value of "in no section": no section has it as its id. */
const NO_GROUP = '';

/** Runs a move once the menu it was chosen in has closed: the move takes the row, and its menu, to another section. */
const afterMenuCloses = (run: () => void) => window.setTimeout(run);

/** A state in words, for one row or for the Agents a folded section hides. */
function signalWords(t: ReturnType<typeof useTranslations>, signal: BotRowSignal, bots: readonly Bot[]): string {
  const sum = (count: (bot: Bot) => number) => Math.max(1, bots.reduce((total, bot) => total + count(bot), 0));
  if (signal === 'needs_you') return t('stateWaiting', { count: sum((bot) => bot.needs_you_count ?? 0) });
  if (signal === 'working') return t('stateWorking', { count: sum((bot) => bot.working_count ?? 0) });
  return t('stateReply');
}

/** Every place in the list an Agent can go, top to bottom. */
function placesOf(t: ReturnType<typeof useTranslations>, groups: readonly AgentGroup[]): { value: string; label: string }[] {
  return [
    { value: TOP_GROUP, label: t('topOfList') },
    ...groups.map((group) => ({ value: group.id, label: group.name })),
    { value: NO_GROUP, label: t('otherAgents') },
  ];
}

/** How long ago, as short as the language allows: `5m`, `17h`, `2d`, then a date. */
function shortAge(at: string | undefined, locale: string): string | null {
  const then = at ? new Date(at).getTime() : Number.NaN;
  if (Number.isNaN(then)) return null;
  const minutes = Math.max(1, Math.floor((Date.now() - then) / 60_000));
  const unit = (value: number, name: 'minute' | 'hour' | 'day') =>
    new Intl.NumberFormat(locale, { style: 'unit', unit: name, unitDisplay: 'narrow' }).format(value);
  if (minutes < 60) return unit(minutes, 'minute');
  if (minutes < 24 * 60) return unit(Math.floor(minutes / 60), 'hour');
  if (minutes < 30 * 24 * 60) return unit(Math.floor(minutes / (24 * 60)), 'day');
  return new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' }).format(then);
}

/**
 * One Agent: its mark with its state on the corner, its name over its last
 * message, and when that was. The state is one plain dot; its words are the
 * row's hint and accessible name, and the Status filter lists all three.
 * Compact view keeps the mark, the state and the name on one line.
 */
function AgentRow({
  projectId,
  bot,
  open,
  entry,
  groups,
  need,
  onNewGroup,
}: {
  projectId: string;
  bot: Bot;
  open: boolean;
  /** Where it stands: an entry's id, or `NO_GROUP`. */
  entry: string;
  groups: readonly AgentGroup[];
  /** The newest thing of this Agent that waits on the person. */
  need?: NeedsYouItem;
  onNewGroup: (botId: string) => void;
}) {
  const t = useTranslations('botPage.sidebar');
  const locale = useLocale();
  const { compact } = useBotRailView();
  const sidebar = useOptionalSidebar();
  const intent = useBotOpenIntent(projectId, bot.bot_id);
  const raw = useBotRowPreview(bot);
  const fileDrop = useAgentFileDrop(projectId, bot.bot_id);
  const draft = useAgentDraft(bot.bot_id, open);
  const markUnread = useMarkBotUnread(projectId);
  const href = uiRoutes().bots?.(projectId, bot.bot_id);
  if (!href) return null;
  const signal = botRowSignal(bot);
  const words = signal ? signalWords(t, signal, [bot]) : null;
  const work = bot.current_work ?? null;
  // What matters most now, on one line: what it needs, the step it is on, a message left unsent, else the last message.
  const step = work?.step ? (work.steps_total > 1 ? t('step', { title: work.step, number: work.step_number, total: work.steps_total }) : work.step) : null;
  const line = need ? t(`needs.${needsVerb(need.kind)}`, { title: need.title }) : (step ?? (draft ? t('draft', { text: draft }) : raw ? plainPreview(raw) : t('noMessages')));

  const button = (
    <SidebarMenuButton
      asChild
      isActive={open}
      className={cn(
        'text-sidebar-foreground px-2 select-none [&_[data-slot=agent-mark]>svg]:size-auto!',
        compact ? 'gap-2' : 'h-12 gap-2.5',
      )}
    >
      <HoverPrefetchLink
        {...intent}
        href={href}
        prefetch
        data-bot-row=""
        aria-current={open ? 'page' : undefined}
        aria-label={words ? `${bot.name}, ${words}` : bot.name}
        onDragStart={(event: DragEvent) => {
          event.dataTransfer.setData(AGENT_DRAG, bot.bot_id);
          // A link drag allows only copy and link by default; a drop here is a move.
          event.dataTransfer.effectAllowed = 'all';
        }}
        onClick={() => {
          if (sidebar?.isMobile) sidebar.setOpenMobile(false);
        }}
      >
        <span className="relative flex shrink-0">
          {compact ? (
            <BotMarkTile bot={bot} tile={18} className="-mx-px size-[calc(var(--spacing)*4+2px)]!" />
          ) : (
            <BotMarkTile bot={bot} size={21} tile={28} />
          )}
          {signal ? (
            <span className="bg-sidebar absolute -right-1 -bottom-1 flex rounded-full p-0.5">
              <StatusDot tone={BOT_SIGNAL_TONE[signal]} className="size-2" />
            </span>
          ) : null}
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="truncate text-sm leading-tight">{bot.name}</span>
          {compact ? null : (
            <span className="text-muted-foreground truncate text-xs leading-tight font-normal">
              {line}
            </span>
          )}
        </span>
        {/* The row's ⋯ takes the time's place on hover; on a phone it always shows, so the time stands beside it. */}
        <span className="text-muted-foreground flex min-w-4 shrink-0 justify-end text-xs max-md:mr-6 font-normal tabular-nums md:group-focus-within/menu-item:opacity-0 md:group-hover/menu-item:opacity-0 md:group-has-[[aria-expanded=true]]/menu-item:opacity-0">
          {/* While it works, the time says for how long. */}
          {compact ? null : shortAge(work?.started_at ?? bot.last_message?.at, locale)}
        </span>
      </HoverPrefetchLink>
    </SidebarMenuButton>
  );
  return (
    <SidebarMenuItem {...fileDrop.props} className={cn('rounded-lg', fileDrop.over && 'bg-sidebar-accent')}>
      {/* My Kortix says what it is until it has said something. */}
      {isMyKortixBot(bot) && !bot.last_message ? (
        <MyKortixSidebarCard projectId={projectId} botId={bot.bot_id}>
          {button}
        </MyKortixSidebarCard>
      ) : (
        <AgentHoverCard projectId={projectId} bot={bot} state={words}>
          {button}
        </AgentHoverCard>
      )}
      <BotRowMenu
        projectId={projectId}
        bot={bot}
        href={href}
        compact
        extra={
          <>
          {/* The open chat reads itself, and an Agent that never wrote has nothing unread. */}
          {!open && !bot.unread && bot.last_message ? (
            <DropdownMenuItem onSelect={() => markUnread.mutate(bot.bot_id, { onError: () => errorToast(t('markUnreadFailed')) })}>
              <CircleIcon />
              {t('markUnread')}
            </DropdownMenuItem>
          ) : null}
          {/* Dragging needs a mouse: the same move, for the keyboard and for touch. */}
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <FolderSimpleIcon />
              {t('moveToSection')}
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="max-w-60">
              {groups.length > 0 ? (
                <>
                  <DropdownMenuRadioGroup
                    value={entry}
                    onValueChange={(value) =>
                      afterMenuCloses(() =>
                        updateAgentGroups(projectId, (all) => fileAgent(all, bot.bot_id, value === NO_GROUP ? null : value)),
                      )
                    }
                  >
                    {placesOf(t, groups).map((place) => (
                      <DropdownMenuRadioItem key={place.value} value={place.value}>
                        <span className="truncate">{place.label}</span>
                      </DropdownMenuRadioItem>
                    ))}
                  </DropdownMenuRadioGroup>
                  <DropdownMenuSeparator />
                </>
              ) : null}
              <DropdownMenuItem onSelect={() => afterMenuCloses(() => onNewGroup(bot.bot_id))}>
                <PlusIcon />
                {t('newSection')}
              </DropdownMenuItem>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          </>
        }
      />
    </SidebarMenuItem>
  );
}

/** Where a drop would land: an Agent in an entry, a section on another's place. */
type DropPlace = { kind: 'agent' | 'section'; entry: string };

const LINE_MARK = 'before:bg-foreground/40 before:pointer-events-none before:absolute before:inset-x-2 before:top-0 before:z-10 before:h-0.5 before:rounded-full';

/**
 * One stretch of the list: a heading and the Agents under it, or the Agents at
 * the top. It takes a dropped Agent and a dropped section.
 */
function DropBlock({
  entry,
  over,
  onOver,
  onDropped,
  label,
  empty,
  children,
}: {
  entry: string;
  over: DropPlace | null;
  onOver: (place: DropPlace | null) => void;
  onDropped: (place: DropPlace, id: string) => void;
  label?: string;
  /** It draws nothing: a drop here shows as a mark, not as a fill. */
  empty?: boolean;
  children: ReactNode;
}) {
  const placeOf = (event: DragEvent<HTMLElement>): { place: DropPlace; type: string } | null => {
    const { types } = event.dataTransfer;
    if (types.includes(AGENT_DRAG)) return { type: AGENT_DRAG, place: { kind: 'agent', entry } };
    if (types.includes(GROUP_DRAG) && entry !== TOP_GROUP && entry !== NO_GROUP) return { type: GROUP_DRAG, place: { kind: 'section', entry } };
    return null;
  };
  const filled = over?.kind === 'agent' && over.entry === entry;
  return (
    <li
      onDragOver={(event) => {
        const hit = placeOf(event);
        if (!hit) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
        if (over?.kind !== hit.place.kind || over.entry !== entry) onOver(hit.place);
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) onOver(null);
      }}
      onDrop={(event) => {
        const hit = placeOf(event);
        onOver(null);
        if (!hit) return;
        event.preventDefault();
        onDropped(hit.place, event.dataTransfer.getData(hit.type));
      }}
      className={cn(
        'relative rounded-lg',
        entry !== TOP_GROUP && 'mt-1',
        filled && (empty ? LINE_MARK : 'bg-sidebar-accent'),
        over?.kind === 'section' && over.entry === entry && LINE_MARK,
      )}
    >
      <ul aria-label={label} className="flex flex-col gap-0.5">
        {children}
      </ul>
    </li>
  );
}

/** A section's name: it folds the section, and stands for the Agents it hides. */
function AgentsFoldButton({
  name,
  folded,
  hidden,
  openBotId,
  onFold,
}: {
  name: string;
  folded: boolean;
  /** The section's Agents. */
  hidden: readonly Bot[];
  openBotId: string | null;
  onFold: (folded: boolean) => void;
}) {
  const t = useTranslations('botPage.sidebar');
  const signals = folded ? hidden.map((bot) => botRowSignal(bot)) : [];
  const signal = (['needs_you', 'unread', 'working'] as const).find((entry) => signals.includes(entry));
  return (
    <FoldButton
      name={name}
      label={signal ? `${name}, ${signalWords(t, signal, hidden)}` : name}
      folded={folded}
      count={hidden.length}
      holdsOpen={hidden.some((bot) => bot.bot_id === openBotId)}
      tone={signal && BOT_SIGNAL_TONE[signal]}
      onFold={onFold}
    />
  );
}

/** A section's heading: its name folds it. Dragging it moves it, ⋯ holds the rest. */
function GroupHeading({
  projectId,
  group,
  members,
  openBotId,
  index,
  groups,
  naming,
  onNamed,
  onRename,
}: {
  projectId: string;
  group: AgentGroup;
  members: readonly Bot[];
  openBotId: string | null;
  index: number;
  /** The headings, in order. */
  groups: readonly AgentGroup[];
  naming: boolean;
  /** Its name was typed, or left as it was (`null`). */
  onNamed: (name: string | null) => void;
  onRename: () => void;
}) {
  const t = useTranslations('botPage.sidebar');
  const patch = (change: Partial<AgentGroup>) =>
    updateAgentGroups(projectId, (now) => now.map((entry) => (entry.id === group.id ? { ...entry, ...change } : entry)));
  const up = groups[index - 1]?.id ?? null;
  const down = groups[index + 1]?.id ?? null;
  const move = (onto: string | null) => onto && updateAgentGroups(projectId, (now) => moveGroupOnto(now, group.id, onto));
  // Rename opens a field where the menu's button was: the menu must not take the focus back.
  const renaming = useRef(false);

  return (
    <SidebarMenuItem
      // Not while its name is typed: the drag would take the pointer from the text.
      draggable={!naming}
      onDragStart={(event) => {
        event.dataTransfer.setData(GROUP_DRAG, group.id);
        event.dataTransfer.effectAllowed = 'move';
      }}
      className="group/heading relative flex h-8 items-center select-none [&[draggable=true]]:cursor-grab [&[draggable=true]]:active:cursor-grabbing"
    >
      {/* Only the name swaps. The menu stays mounted: Rename is chosen in it, and a menu removed while it closes keeps the page's focus. */}
      {naming ? (
        <span className="flex h-full min-w-0 flex-1 items-center px-2">
          <NameField name={group.name} label={t('sectionName')} maxLength={NAME_MAX} onDone={onNamed} className="md:text-xs" />
        </span>
      ) : (
        <AgentsFoldButton
          name={group.name}
          folded={group.folded}
          hidden={members}
          openBotId={openBotId}
          onFold={(folded) => patch({ folded })}
        />
      )}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={t('sectionOptions', { name: group.name || t('sectionName') })}
            className="text-muted-foreground hover:text-foreground bg-sidebar absolute right-1 md:opacity-0 md:group-hover/heading:opacity-100 md:focus-visible:opacity-100 md:aria-expanded:opacity-100"
          >
            <DotsThreeIcon weight="bold" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          side="right"
          align="start"
          onCloseAutoFocus={(event) => {
            if (renaming.current) event.preventDefault();
            renaming.current = false;
          }}
        >
          <DropdownMenuItem
            onSelect={() => {
              renaming.current = true;
              onRename();
            }}
          >
            <PencilSimpleIcon />
            {t('renameSection')}
          </DropdownMenuItem>
          <DropdownMenuItem disabled={up === null} onSelect={() => afterMenuCloses(() => move(up))}>
            <ArrowUpIcon />
            {t('moveUp')}
          </DropdownMenuItem>
          <DropdownMenuItem disabled={down === null} onSelect={() => afterMenuCloses(() => move(down))}>
            <ArrowDownIcon />
            {t('moveDown')}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          {/* No question first: its Agents stay in the list. */}
          <DropdownMenuItem
            onSelect={() =>
              afterMenuCloses(() => updateAgentGroups(projectId, (now) => removeSection(now, group.id)))
            }
          >
            <TrashIcon />
            {t('removeSection')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </SidebarMenuItem>
  );
}

/** Rows in the loaded shape: the mark, then two lines, or one in Compact view. */
function PendingRows({ count, compact }: { count: number; compact: boolean }) {
  return Array.from({ length: count }, (_, index) => (
    <li
      key={index}
      aria-busy={index === 0 || undefined}
      aria-hidden={index > 0 || undefined}
      className={cn('flex items-center px-2', compact ? 'h-8 gap-2' : 'h-12 gap-2.5')}
    >
      <Skeleton className={cn('shrink-0 py-0', compact ? 'size-4 rounded-md' : 'size-7 rounded-lg')} />
      <span className="flex flex-1 flex-col gap-1.5">
        <Skeleton className={cn('h-3.5 rounded-md py-0', ['w-24', 'w-20', 'w-28'][index % 3])} />
        {compact ? null : <Skeleton className={cn('h-3 rounded-md py-0', ['w-40', 'w-32', 'w-36'][index % 3])} />}
      </span>
    </li>
  ));
}

/** New agent as a plus, in the sidebar's header or beside the Agents label. */
export function NewAgentButton({ projectId }: { projectId: string }) {
  const t = useTranslations('botPage');
  const [creating, setCreating] = useState(false);
  const createMounted = useMountAfterOpen(creating);
  return (
    <>
      <Hint side="bottom" label={t('newBot')}>
        <Button type="button" variant="ghost" size="icon" className="shrink-0" aria-label={t('newBot')} onClick={() => setCreating(true)}>
          <PlusIcon />
        </Button>
      </Hint>
      {createMounted ? (
        <Suspense fallback={null}>
          <QuickAgentDialog projectId={projectId} open={creating} onOpenChange={setCreating} />
        </Suspense>
      ) : null}
    </>
  );
}

/**
 * The Agents, where they are the whole sidebar (`kortix_v2_ux` without the icon
 * rail): their label with the view options, then My Kortix and the pinned Agents,
 * the person's own sections (`agent-groups.ts`), and the Agents in none. Inside
 * a section the order is still the chosen Sort.
 */
export function AgentsSection({
  projectId,
  bots: listed,
  openBotId,
  base,
  pinned,
  pendingRows,
  failed,
  onRetry,
  empty,
  add,
}: {
  projectId: string;
  /** The Agents to list, already filtered and sorted. */
  bots: Bot[];
  openBotId: string | null;
  /** The Agents page. */
  base: string;
  pinned: readonly string[];
  /** Rows to hold while the list loads; 0 once it has. */
  pendingRows: number;
  failed: boolean;
  onRetry: () => void;
  /** The filter leaves no Agent. */
  empty: boolean;
  /** New agent stands beside the label: the sidebar's header has no room for it (the desktop title bar). */
  add: boolean;
}) {
  const t = useTranslations('botPage');
  const { compact, status } = useBotRailView();
  const saved = useAgentGroups(projectId);
  const [restFolded, setRestFolded] = useRestFolded(projectId);
  /** The section being renamed. */
  const [renaming, setRenaming] = useState<string | null>(null);
  /** A new section while its name is typed, with the Agent it was made for. It is saved once it has a name. */
  const [draft, setDraft] = useState<{ id: string; botId?: string } | null>(null);
  const withDraft = (all: readonly AgentGroup[], made: { id: string; botId?: string }, name: string) => {
    // Made again on a newer copy that may hold it already (`layoutEdited`).
    const next = all.some((entry) => entry.id === made.id)
      ? all.map((entry) => (entry.id === made.id ? { ...entry, name } : entry))
      : [{ id: made.id, name, folded: false, agents: [] }, ...all];
    return made.botId ? fileAgent(next, made.botId, made.id) : next;
  };
  const groups = draft ? withDraft(saved, draft, '') : saved;
  const headings = headingsOf(groups);
  // The rows stay where they are while the pointer is over them: a new message never moves the row about to be clicked.
  const heading = useRef<HTMLLIElement>(null);
  const [held, setHeld] = useState<readonly string[] | null>(null);
  const bots = inHeldOrder(listed, held, (bot) => bot.bot_id);
  const order = useRef<readonly string[]>([]);
  useEffect(() => {
    order.current = listed.map((bot) => bot.bot_id);
  });
  useEffect(() => {
    const list = heading.current?.parentElement;
    if (!list) return;
    const hold = () => setHeld(order.current);
    const release = () => setHeld(null);
    list.addEventListener('pointerenter', hold);
    list.addEventListener('pointerleave', release);
    return () => {
      list.removeEventListener('pointerenter', hold);
      list.removeEventListener('pointerleave', release);
    };
  }, []);
  // Option+Up and Option+Down open the Agent above or below, from anywhere but a field with text in it.
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (!event.altKey || event.metaKey || event.ctrlKey || event.shiftKey || event.defaultPrevented) return;
      if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
      const field = event.target instanceof HTMLElement ? event.target.closest<HTMLElement>('input, textarea, select, [contenteditable="true"]') : null;
      if (field && ((field as HTMLInputElement).value ?? field.textContent ?? '').trim()) return;
      if (hasOpenFloatingLayer()) return;
      const rows = [...(heading.current?.parentElement?.querySelectorAll<HTMLElement>('[data-bot-row]') ?? [])];
      if (rows.length === 0) return;
      event.preventDefault();
      const at = rows.findIndex((row) => row.getAttribute('aria-current') === 'page');
      const next = at < 0 ? 0 : at + (event.key === 'ArrowDown' ? 1 : -1);
      rows[next]?.click();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  // The titles of what waits, read only while something does.
  const feed = useNeedsYou(projectId, { enabled: listed.some((bot) => (bot.needs_you_count ?? 0) > 0) });
  const needs = new Map<string, NeedsYouItem>();
  for (const item of feed.data?.items ?? []) if (item.bot_id && !needs.has(item.bot_id)) needs.set(item.bot_id, item);
  const placedAll = placeAgents(bots, groups, pinned);
  // Agents nobody used for a month fold away under the rest; the open one and a pinned one never do.
  const now = Date.now();
  const quietRows = status === 'all' ? placedAll.rest.filter((bot) => bot.bot_id !== openBotId && !pinned.includes(bot.bot_id) && isQuiet(bot, now)) : [];
  // All of them quiet: folding would leave an empty list.
  const quiet = quietRows.length < placedAll.rest.length || placedAll.lead.length > 0 ? quietRows : [];
  const placed = quiet.length > 0 ? { ...placedAll, rest: placedAll.rest.filter((bot) => !quiet.includes(bot)) } : placedAll;
  const [quietFolded, setQuietFolded] = useState(true);
  /** Where the thing being dragged would land. */
  const [over, setOver] = useState<DropPlace | null>(null);

  // A new section goes first, in view, with its name field open.
  const addGroup = (botId?: string) => setDraft({ id: crypto.randomUUID(), botId });
  const named = (id: string, name: string | null) => {
    if (name)
      updateAgentGroups(projectId, (all) =>
        draft?.id === id ? withDraft(all, draft, name) : all.map((entry) => (entry.id === id ? { ...entry, name } : entry)),
      );
    if (draft?.id === id) setDraft(null);
    else setRenaming(null);
  };
  const rowsOf = (list: Bot[], entry: string) =>
    list.map((bot) => (
      <li key={bot.bot_id}>
        <ul className="flex flex-col gap-0.5">
          <AgentRow
            projectId={projectId}
            bot={bot}
            open={bot.bot_id === openBotId}
            entry={entry}
            groups={headingsOf(saved)}
            need={(bot.needs_you_count ?? 0) > 0 ? needs.get(bot.bot_id) : undefined}
            onNewGroup={addGroup}
          />
          {bot.bot_id === openBotId ? <AgentSectionRows projectId={projectId} bot={bot} /> : null}
        </ul>
      </li>
    ));
  const dropped = (place: DropPlace, id: string) =>
    updateAgentGroups(projectId, (all) => {
      if (place.kind === 'agent') return fileAgent(all, id, place.entry === NO_GROUP ? null : place.entry);
      return moveGroupOnto(all, id, place.entry);
    });
  const drop = { over, onOver: setOver, onDropped: dropped };

  const quietGroup =
    quiet.length > 0 ? (
      <li>
        <ul className="flex flex-col gap-0.5">
          <li className="group/heading relative flex h-8 items-center select-none">
            <AgentsFoldButton name={t('sidebar.quiet')} folded={quietFolded} hidden={quiet} openBotId={openBotId} onFold={setQuietFolded} />
          </li>
          {quietFolded ? null : rowsOf(quiet, NO_GROUP)}
        </ul>
      </li>
    ) : null;

  let body: ReactNode;
  if (pendingRows > 0) body = <PendingRows count={pendingRows} compact={compact} />;
  else if (failed)
    body = (
      <li className="text-muted-foreground flex h-8 items-center gap-2 pl-2 text-xs">
        <span className="truncate">{t('sidebar.loadFailed')}</span>
        <Button variant="ghost" className="shrink-0" onClick={onRetry}>
          {t('tryAgain')}
        </Button>
      </li>
    );
  else if (empty) body = <li className="text-muted-foreground flex h-8 items-center px-2 text-sm">{t('sidebar.noMatch')}</li>;
  else if (headings.length === 0)
    body = (
      <>
        {rowsOf(placed.rest, NO_GROUP)}
        {quietGroup}
      </>
    );
  else
    body = (
      <>
        <DropBlock {...drop} entry={TOP_GROUP} empty={placed.lead.length === 0}>
          {rowsOf(placed.lead, TOP_GROUP)}
        </DropBlock>
        {placed.groups.map(({ group, bots: members }, index) =>
          // A status filter that leaves a section empty leaves its heading out too.
          status !== 'all' && members.length === 0 ? null : (
            <DropBlock
              key={group.id}
              {...drop}
              entry={group.id}
              label={group.name || t('sidebar.sectionName')}
            >
              <GroupHeading
                projectId={projectId}
                group={group}
                members={members}
                openBotId={openBotId}
                index={index}
                groups={headings}
                naming={draft?.id === group.id || renaming === group.id}
                onNamed={(name) => named(group.id, name)}
                onRename={() => setRenaming(group.id)}
              />
              {group.folded ? null : rowsOf(members, group.id)}
              {members.length === 0 && !group.folded ? (
                <li className="text-muted-foreground flex h-8 items-center px-2 text-xs">{t('sidebar.sectionEmpty')}</li>
              ) : null}
            </DropBlock>
          ),
        )}
          <DropBlock {...drop} entry={NO_GROUP} label={t('sidebar.otherAgents')}>
            {placed.rest.length > 0 || status === 'all' ? (
              <li className="group/heading relative flex h-8 items-center select-none">
                {placed.rest.length > 0 ? (
                  <AgentsFoldButton
                    name={t('sidebar.otherAgents')}
                    folded={restFolded}
                    hidden={placed.rest}
                    openBotId={openBotId}
                    onFold={setRestFolded}
                  />
                ) : (
                  <span className="text-muted-foreground px-2 text-xs">{t('sidebar.otherAgents')}</span>
                )}
              </li>
            ) : null}
            {restFolded ? null : rowsOf(placed.rest, NO_GROUP)}
          </DropBlock>
          {quietGroup}
      </>
    );

  return (
    <>
      <li ref={heading} className="flex items-center gap-1 pr-1 pb-1">
        <span className="text-foreground min-w-0 flex-1 truncate pl-2 text-sm font-medium">{t('title')}</span>
        {add ? <NewAgentButton projectId={projectId} /> : null}
        {pendingRows > 0 ? (
          <span className="size-8 shrink-0" />
        ) : (
          <BotRailAgentFilter
            projectId={projectId}
            extra={
              <>
                <DropdownMenuItem onSelect={() => addGroup()}>
                  <RowsPlusBottomIcon />
                  {t('sidebar.newSection')}
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem asChild>
                  <Link href={base} prefetch>
                    <SquaresFourIcon />
                    {t('sidebar.allBots')}
                  </Link>
                </DropdownMenuItem>
              </>
            }
          />
        )}
      </li>
      {/* A list that leaves Agents out says so, with the way back. */}
      {status !== 'all' && pendingRows === 0 ? (
        <li className="text-muted-foreground flex h-7 items-center gap-1 pr-1 pl-2 text-xs">
          <span className="min-w-0 flex-1 truncate">{t(`sidebar.only.${status}`)}</span>
          <Button variant="ghost" size="xs" onClick={() => setBotRailView({ status: 'all' })}>
            {t('sidebar.clearFilter')}
          </Button>
        </li>
      ) : null}
      {body}
      <SessionBriefCardHost />
    </>
  );
}
