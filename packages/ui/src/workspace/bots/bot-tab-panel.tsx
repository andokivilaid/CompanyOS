'use client';

import { getWorkspaceSession, type Bot } from '@kortix/sdk';
import { qk, useArtifact, useProjectApps, useWorkspaceGoal } from '@kortix/sdk/react';
import { ArrowUpRightIcon, FileTextIcon, PlusIcon, PushPinIcon, PushPinSlashIcon, TargetIcon, XSquareIcon } from '@phosphor-icons/react';
import { useQuery } from '@tanstack/react-query';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';

import { ArtifactPanelPreview } from '../../artifacts/artifact-session';
import type { AgentEditorRow } from '../../customize/agents/agent-editor-dialog';
import { InPanelTabProvider } from '../../files/viewer/in-panel-tab';
import { PanelWidthButton } from '../../files/viewer/viewer-actions';
import { DetailSidebarToggle } from '../../files/viewer/viewer-chrome';
import { useTranslations } from '../../i18n';
import { Close } from '../../icons/close';
import { UNTITLED_SESSION_LABEL, getSessionDisplayTitle } from '../../internal/lib/session-summary';
import { uiRoutes } from '../../lib/routes';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from '../../primitives/context-menu';
import { FadedScrollArea } from '../../primitives/faded-scroll-area';
import Hint from '../../primitives/hint';
import { Skeleton } from '../../primitives/skeleton';
import { Tabs, TabsList, TabsTrigger } from '../../primitives/tabs';
import { UiLink, useUiComponents, useUiHostConfig } from '../../providers/ui-provider';
import { FilePreview } from '../../session/panel/easy/file-preview';
import { AppsPanel } from './agent-panel-apps';
import { AgentPanelProvider, useAgentPanel, type AgentPanel } from './agent-panel-context';
import { GoalsPanel } from './agent-panel-goals';
import { SECTION_ICON, SESSION_ICON } from './agent-panel-icons';
import { NewTabPage } from './agent-panel-new-tab';
import { PANEL_TOOLBAR, PinButton } from './agent-panel-toolbar';
import { StatusDot } from '../../primitives/status';
import { askAboutFile, SelectionReply } from './chat-tools';
import { movedOnto, useDragOrder } from './drag-order';
import { AppTabGlyph, ArtifactTabGlyph, appOf, BotAppFrame, ChangedDot, pinOf, type AgentPins } from './agent-pins';
import { BotBrowserPanel } from './bot-browser-panel';
import { PanelEmpty } from './bot-panel-empty';
import { BotPanelArtifacts } from './bot-panel-artifacts';
import { BotPanelReview } from './bot-panel-review';
import { closePanelTab, itemTab, NEW_TAB, SESSION_VIEWS, type SessionView, openPanelTab, orderPanelTabs, panelKey, tabSection, usePanelTabs, type PanelItem, type PanelSection, type PanelTab } from './bot-panel-tabs';
import { SessionSources } from './session-sources';
import { TaskRowsSkeleton } from './tasks/task-row';
import { TasksPanel } from './tasks/tasks-panel';
import { browserSession, useBotBrowser, type BotChatSessionRef } from './use-bot-browser';

const SessionTerminal = lazy(() => import('./agent-panel-session-tools').then((m) => ({ default: m.SessionTerminal })));
const SessionBrowser = lazy(() => import('./agent-panel-session-tools').then((m) => ({ default: m.SessionBrowser })));
const PanelSession = lazy(() => import('./agent-panel-session').then((m) => ({ default: m.PanelSession })));
const DrivePanel = lazy(() => import('./agent-panel-drive').then((m) => ({ default: m.DrivePanel })));
const DriveFileTab = lazy(() => import('./agent-panel-drive').then((m) => ({ default: m.DriveFileTab })));
const TriggersPanel = lazy(() => import('./agent-panel-triggers').then((m) => ({ default: m.TriggersPanel })));
const SkillsPanel = lazy(() => import('./agent-panel-skills').then((m) => ({ default: m.SkillsPanel })));
const ConnectorsPanel = lazy(() => import('./agent-panel-connectors').then((m) => ({ default: m.ConnectorsPanel })));
const TerminalPanel = lazy(() => import('./agent-panel-terminal').then((m) => ({ default: m.TerminalPanel })));

/**
 * The Agent page's right panel (⌘I, flag `kortix_v2_ux`): everything the Agent makes, does and holds,
 * in tabs. A tab is a section (Artifacts, Apps, Tasks, …), or one open thing: an artifact, an App, a
 * goal, a file, a session, or that session's own terminal or browser. Whatever opens takes a tab beside the others, so the way to the rest never leaves. "+"
 * opens the new-tab page, which lists every section and finds anything by name. The pin keeps the tab
 * on show in the Agent's header, for every member.
 */
export function BotTabPanel({
  projectId,
  bot,
  folder,
  sessions,
  pins,
  onClose,
  onOpenSettings,
}: {
  projectId: string;
  bot: Bot;
  /** The Agent keeps a Drive folder of its own. */
  folder: boolean;
  /** The sessions that work for this chat. */
  sessions: readonly BotChatSessionRef[];
  pins: AgentPins;
  onClose: () => void;
  /** Absent: the viewer may not change this Agent. */
  onOpenSettings?: (row: AgentEditorRow) => void;
}) {
  const t = useTranslations('botPage.panel');
  const key = panelKey(projectId, bot.bot_id);
  const { tabs, active } = usePanelTabs(key);
  const shown = tabs.find((tab) => tab.key === active) ?? tabs[0]!;
  const list = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const open = useCallback((tab: PanelTab) => openPanelTab(key, tab), [key]);
  const panel = useMemo<AgentPanel>(
    () => ({ projectId, bot, agentName: bot.agent_name ?? bot.bot_id, folder, sessions, open, pins, openSettings: onOpenSettings }),
    [projectId, bot, folder, sessions, open, pins, onOpenSettings],
  );
  // What the chat opened has no name until it is read.
  const artifact = useArtifact(projectId, shown.item?.kind === 'artifact' && !shown.item.url ? shown.item.id : null);
  const pin = pinOf(shown, (section) => t(`tab.${section}`));
  const session = useOpenSession(projectId, shown.item);
  const ownName = artifact.data?.title ?? sessionName(session.data);
  const pinTarget = pin && ownName ? { ...pin, label: ownName } : pin;

  // A file's key is its path: encoded, so an id never holds a space.
  const tabId = (tab: PanelTab) => `agent-panel-tab-${encodeURIComponent(tab.key)}`;
  const shownId = tabId(shown);
  const focusTab = (tab: PanelTab) => list.current?.ownerDocument.getElementById(tabId(tab))?.focus();
  // The tab on show is in view: when it opens from the chat, a list or the header, and when the strip gets narrower.
  useEffect(() => {
    const strip = list.current;
    if (!strip) return;
    const show = () => strip.ownerDocument.getElementById(shownId)?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    show();
    const observer = new ResizeObserver(show);
    observer.observe(strip);
    return () => observer.disconnect();
  }, [shownId]);
  // What had the focus left with its tab (a picked result, the × of a closed tab): the tab on show takes it.
  const focusInside = useRef(false);
  useEffect(() => {
    const page = list.current?.ownerDocument;
    if (page && focusInside.current && page.activeElement === page.body) page.getElementById(shownId)?.focus();
  }, [shownId, tabs.length]);
  // The new-tab page alone has nothing to go back to.
  const closable = tabs.length > 1 || shown.key !== NEW_TAB;
  const order = useDragOrder(
    TAB_DRAG,
    tabs.map((tab) => tab.key),
    (from, onto) => orderPanelTabs(key, (all) => movedOnto(all, from, onto, (tab) => tab.key)),
  );
  const closeOtherTabs = (kept: PanelTab) => {
    open(kept);
    for (const tab of tabs) if (tab.key !== kept.key) closePanelTab(key, tab.key);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!(event.target as HTMLElement).matches('[role="tab"]')) return;
    const at = tabs.indexOf(shown);
    if ((event.key === 'Delete' || event.key === 'Backspace') && closable) {
      event.preventDefault();
      const next = tabs[at + 1] ?? tabs[at - 1];
      closePanelTab(key, shown.key);
      if (next) focusTab(next);
      return;
    }
    const to = event.key === 'ArrowRight' ? at + 1 : event.key === 'ArrowLeft' ? at - 1 : event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : null;
    if (to === null) return;
    event.preventDefault();
    const next = tabs[(to + tabs.length) % tabs.length]!;
    open(next);
    focusTab(next);
  };

  return (
    <AgentPanelProvider value={panel}>
      <aside
        data-bot-panel
        aria-label={t('label', { name: bot.name })}
        onFocus={() => {
          focusInside.current = true;
        }}
        onBlur={(event) => {
          if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) focusInside.current = false;
        }}
        className="bg-background flex min-h-0 w-full flex-1 flex-col"
      >
        <div className="kx-titlebar-row flex h-11 shrink-0 items-center gap-1 border-b px-2">
          <DetailSidebarToggle />
          <div className="flex min-w-0 flex-1 items-center gap-0.5">
            <FadedScrollArea
              ref={list}
              orientation="horizontal"
              fadeMode="mask"
              fadeSize="6"
              role="tablist"
              aria-label={t('tabsLabel')}
              onKeyDown={onKeyDown}
              // A mouse wheel has one axis: over the strip it moves the strip.
              onWheel={(event) => {
                if (event.deltaX === 0) event.currentTarget.scrollLeft += event.deltaY;
              }}
              rootClassName="w-auto min-w-0 flex-initial"
              className="flex min-w-0 items-center gap-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
            >
              {tabs.map((tab) => {
                const on = tab === shown;
                return (
                  <ContextMenu key={tab.key}>
                  <ContextMenuTrigger asChild>
                  <span
                    role="presentation"
                    {...order.props(tab.key)}
                    className={cn('group/tab relative flex shrink-0 items-center', order.className(tab.key))}
                    onAuxClick={(event) => {
                      if (event.button === 1 && closable) closePanelTab(key, tab.key);
                    }}
                  >
                    <button
                      type="button"
                      role="tab"
                      id={tabId(tab)}
                      aria-selected={on}
                      aria-controls={on ? 'agent-panel-body' : undefined}
                      tabIndex={on ? 0 : -1}
                      onClick={() => open(tab)}
                      className={cn(
                        'duration-fast focus-visible:ring-ring flex h-[26px] max-w-44 scroll-mx-7 items-center gap-1.5 rounded-lg px-2 text-sm outline-none transition-colors select-none focus-visible:ring-2 focus-visible:ring-inset',
                        on ? 'bg-active text-foreground font-medium' : 'text-muted-foreground hover:bg-hover hover:text-foreground',
                      )}
                    >
                      <span
                        className={cn(
                          'text-muted-foreground flex size-4 shrink-0 items-center justify-center [&_svg]:size-4',
                          closable && 'group-hover/tab:opacity-0 group-has-[[data-tab-close]:focus-visible]/tab:opacity-0',
                        )}
                      >
                        <TabGlyph projectId={projectId} tab={tab} />
                      </span>
                      <span className="truncate">
                        <TabLabel projectId={projectId} tab={tab} />
                      </span>
                      <TabDot projectId={projectId} tab={tab} shown={on} sessions={sessions} />
                    </button>
                    {/* Over the glyph's slot, as in the header: the tab keeps its width. */}
                    {closable ? (
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        data-tab-close
                        aria-label={t('closeTab', { name: labelOf(tab, t) })}
                        onClick={() => closePanelTab(key, tab.key)}
                        className="text-muted-foreground hover:text-foreground absolute start-1 opacity-0 group-hover/tab:opacity-100 focus-visible:opacity-100"
                      >
                        <Close />
                      </Button>
                    ) : null}
                  </span>
                  </ContextMenuTrigger>
                  <ContextMenuContent>
                    <TabMenu
                      tab={tab}
                      onClose={closable ? () => closePanelTab(key, tab.key) : undefined}
                      onCloseOthers={tabs.length > 1 ? () => closeOtherTabs(tab) : undefined}
                    />
                  </ContextMenuContent>
                  </ContextMenu>
                );
              })}
            </FadedScrollArea>
            <Hint label={t('addTab')} side="bottom">
              <Button
                variant="ghost"
                size="icon"
                aria-label={t('addTab')}
                className="text-muted-foreground hover:text-foreground shrink-0"
                onClick={() => open({ key: NEW_TAB })}
              >
                <PlusIcon />
              </Button>
            </Hint>
          </div>
          {/* The slot stays when the tab on show has nothing to pin, so "+" never moves. */}
          {pinTarget ? <PinButton target={pinTarget} /> : pins.canEdit ? <span aria-hidden className="size-[29px] shrink-0" /> : null}
          <PanelWidthButton isMobile={false} variant="ghost" />
          <Hint label={t('close')} side="bottom">
            <Button variant="ghost" size="icon" aria-label={t('close')} onClick={onClose}>
              <Close />
            </Button>
          </Hint>
        </div>
        <div id="agent-panel-body" role="tabpanel" aria-labelledby={tabId(shown)} ref={body} className="relative flex min-h-0 flex-1 flex-col">
          {/* Words picked in an open file go to the chat as a quote. */}
          {shown.item?.kind === 'file' || shown.item?.kind === 'artifact' ? <SelectionReply areaRef={body} label={t('askAbout')} onReply={(name, text) => askAboutFile({ name, text })} /> : null}
          <Suspense key={shown.key} fallback={<SectionLoading />}>
            {shown.item ? <ItemBody projectId={projectId} item={shown.item} onClose={() => closePanelTab(key, shown.key)} onChange={(item) => openPanelTab(key, itemTab(item))} /> : <SectionBody section={tabSection(shown)} panel={panel} />}
          </Suspense>
        </div>
      </aside>
    </AgentPanelProvider>
  );
}

/** What a dragged tab carries. */
const TAB_DRAG = 'application/x-kortix-panel-tab';

/** The tab's news on its glyph: green while its session works, blue when its artifact changed since it was last on screen. */
function TabDot({ projectId, tab, shown, sessions }: { projectId: string; tab: PanelTab; shown: boolean; sessions: readonly BotChatSessionRef[] }) {
  const t = useTranslations('botPage');
  const { item } = tab;
  if (item?.kind === 'artifact' && !item.url) return <ChangedDot projectId={projectId} id={item.id} shown={shown} />;
  if (item?.kind !== 'session' || !sessions.some((session) => session.session_id === item.id && session.status === 'running')) return null;
  return (
    <span role="img" aria-label={t('status.working')} className="absolute start-5 top-1 flex">
      <StatusDot tone="success" className="size-1.5" />
    </span>
  );
}

/**
 * What a right click on a tab offers, the same for every tab: the way to the session's own page, the
 * pin and Close. What acts on a whole tab stands here, never as a button inside the tab's content.
 */
function TabMenu({ tab, onClose, onCloseOthers }: { tab: PanelTab; onClose?: () => void; onCloseOthers?: () => void }) {
  const t = useTranslations('botPage.panel');
  const tArtifacts = useTranslations('artifacts');
  const tTabs = useTranslations('desktopTabs');
  const { projectId, pins } = useAgentPanel();
  const { item } = tab;
  const artifact = useArtifact(projectId, item?.kind === 'artifact' && !item.url ? item.id : null);
  const session = useOpenSession(projectId, item);
  const target = pins.canEdit ? pinOf(tab, (section) => t(`tab.${section}`)) : null;
  const pinned = target ? pins.find(target) : undefined;
  const ofSession = item?.kind === 'session' || item?.kind === 'terminal' || item?.kind === 'browser' ? item.id : null;
  return (
    <>
      {ofSession ? (
        <ContextMenuItem asChild>
          <UiLink href={uiRoutes().session(projectId, ofSession)}>
            <ArrowUpRightIcon />
            {tArtifacts('openSession')}
          </UiLink>
        </ContextMenuItem>
      ) : null}
      {target ? (
        <ContextMenuItem onSelect={() => (pinned ? pins.remove(pinned) : pins.add({ ...target, label: artifact.data?.title ?? sessionName(session.data) ?? target.label }))}>
          {pinned ? <PushPinSlashIcon /> : <PushPinIcon />}
          {tArtifacts(pinned ? 'unpin' : 'pin')}
        </ContextMenuItem>
      ) : null}
      {(ofSession || target) && (onClose || onCloseOthers) ? <ContextMenuSeparator /> : null}
      {onClose ? (
        <ContextMenuItem onSelect={onClose}>
          <Close />
          {t('close')}
        </ContextMenuItem>
      ) : null}
      {onCloseOthers ? (
        <ContextMenuItem onSelect={onCloseOthers}>
          <XSquareIcon />
          {tTabs('closeOthers')}
        </ContextMenuItem>
      ) : null}
    </>
  );
}

const labelOf = (tab: PanelTab, t: (key: string) => string) => tab.item?.title ?? t(`tab.${tab.key}`);

function TabLabel({ projectId, tab }: { projectId: string; tab: PanelTab }) {
  const t = useTranslations('botPage.panel');
  const { item } = tab;
  // Its own name: a link in the chat opened it by other words, and it can be renamed while its tab is open.
  const artifact = useArtifact(projectId, item?.kind === 'artifact' && !item.url ? item.id : null);
  const goal = useWorkspaceGoal(projectId, item?.kind === 'goal' ? item.id : null);
  const apps = useProjectApps(item?.kind === 'app' ? projectId : null);
  const session = useOpenSession(projectId, item);
  const name =
    item?.kind === 'artifact'
      ? artifact.data?.title
      : item?.kind === 'goal'
        ? goal.data?.record.title
        : item?.kind === 'app'
          ? appOf(apps.data, item.id)?.name
          : sessionName(session.data);
  return <>{name || labelOf(tab, t)}</>;
}

/** A session's own name; null while it has none. */
function sessionName(session: Parameters<typeof getSessionDisplayTitle>[0] | undefined): string | null {
  const name = session ? getSessionDisplayTitle(session) : null;
  return name && name !== UNTITLED_SESSION_LABEL ? name : null;
}

/** The session a tab is of (its chat, its terminal or its browser), for its own name: the entry a link's card reads too. */
function useOpenSession(projectId: string, item: PanelItem | undefined) {
  const id = item?.kind === 'session' || item?.kind === 'terminal' || item?.kind === 'browser' ? item.id : '';
  return useQuery({
    queryKey: qk.project.session(projectId, id),
    queryFn: () => getWorkspaceSession(projectId, id, { showErrors: false }),
    enabled: !!id,
    staleTime: 60_000,
    retry: false,
  });
}

function TabGlyph({ projectId, tab }: { projectId: string; tab: PanelTab }) {
  const { item } = tab;
  const section = tabSection(tab);
  if (section) {
    const Glyph = SECTION_ICON[section];
    return <Glyph />;
  }
  if (!item) return <PlusIcon />;
  if (item.kind === 'artifact') return <ArtifactTabGlyph projectId={projectId} id={item.id} />;
  if (item.kind === 'app') return <AppTabGlyph projectId={projectId} id={item.id} />;
  if (item.kind === 'goal') return <TargetIcon />;
  if (item.kind === 'file') return <FileTextIcon />;
  const Glyph = SESSION_ICON[item.kind];
  return <Glyph />;
}

/** A section while its code loads: the toolbar and rows it draws next. */
function SectionLoading() {
  return (
    <div aria-busy className="flex min-h-0 flex-1 flex-col">
      <div className={PANEL_TOOLBAR}>
        <Skeleton className="h-[29px] flex-1 py-0" />
        <Skeleton className="h-[29px] w-40 py-0" />
      </div>
      <TaskRowsSkeleton />
    </div>
  );
}

function SectionBody({ section, panel }: { section: PanelSection | null; panel: AgentPanel }): ReactNode {
  const { projectId, bot, sessions, openSettings } = panel;
  const { standaloneGoalsEnabled } = useUiHostConfig();
  switch (section) {
    case null:
      return <NewTabPage />;
    case 'artifacts':
      return <BotPanelArtifacts />;
    case 'apps':
      return <AppsPanel />;
    case 'tasks':
      return <TasksPanel key={bot.bot_id} projectId={projectId} bot={bot} onConnectApps={openSettings ? () => openSettings('connections') : undefined} />;
    case 'browser':
      return <BrowserTab projectId={projectId} sessions={sessions} />;
    case 'review':
      return <BotPanelReview />;
    case 'goals':
      return standaloneGoalsEnabled ? <GoalsPanel /> : <NewTabPage />;
    case 'drive':
      return <DrivePanel />;
    case 'triggers':
      return <TriggersPanel />;
    case 'skills':
      return <SkillsPanel />;
    case 'connectors':
      return <ConnectorsPanel />;
    case 'terminal':
      return <TerminalPanel />;
  }
}

/** One open thing, in its own viewer. The strip above has the way out and full screen, so the viewer draws neither. */
function ItemBody({ projectId, item, onClose, onChange }: { projectId: string; item: PanelItem; onClose: () => void; onChange: (item: PanelItem) => void }) {
  const { GoalViewer } = useUiComponents();
  let body: ReactNode = null;
  if (item.kind === 'app') body = <BotAppFrame projectId={projectId} appId={item.id} />;
  else if (item.kind === 'artifact') body = <ArtifactPanelPreview url={item.url ?? `/workspaces/${projectId}/artifacts/${item.id}`} onClose={onClose} besideChat />;
  else if (item.kind === 'goal') body = GoalViewer ? <GoalViewer projectId={projectId} goalId={item.id} onClose={onClose} /> : <GoalLink projectId={projectId} item={item} />;
  else if (item.kind === 'session') body = <SessionWork key={item.id} projectId={projectId} item={item} onClose={onClose} onChange={onChange} />;
  else if (item.kind === 'terminal') body = <SessionTerminal key={item.id} projectId={projectId} sessionId={item.id} />;
  else if (item.kind === 'browser') body = <SessionBrowser key={item.id} projectId={projectId} sessionId={item.id} onClose={onClose} />;
  else if (item.owner) body = <FilePreview path={item.path} name={item.title} owner={item.owner} onClose={onClose} />;
  // A file of the Drive, opened from the Drive section or by a link in the chat.
  else body = <DriveFileTab projectId={projectId} path={item.path} title={item.title} onClose={onClose} />;
  return (
    <InPanelTabProvider>
      <div data-item-key={item.title} className="flex min-h-0 flex-1 flex-col overflow-hidden [&>*]:min-h-0 [&>*]:flex-1">
        {body}
      </div>
    </InPanelTabProvider>
  );
}

/** A session in one tab: the session itself, its terminal, its browser and the pages it read. */
function SessionWork({ projectId, item, onClose, onChange }: { projectId: string; item: PanelItem & { kind: 'session' }; onClose: () => void; onChange: (item: PanelItem) => void }) {
  const t = useTranslations('botPage');
  const view = item.view ?? 'session';
  const labels: Record<SessionView, string> = { session: t('panel.session'), terminal: t('panel.terminal'), browser: t('panel.browser'), sources: t('chat.sources') };
  const ids = { projectId, sessionId: item.id };
  return (
    <div className="flex min-h-0 flex-col">
      <div className={PANEL_TOOLBAR}>
        <Tabs value={view} onValueChange={(next) => onChange({ ...item, view: next as SessionView })}>
          <TabsList type="secondary" size="sm" aria-label={t('panel.sessionViews')}>
            {SESSION_VIEWS.map((key) => (
              <TabsTrigger key={key} value={key}>
                {labels[key]}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      </div>
      <Suspense key={view} fallback={<TaskRowsSkeleton />}>
        <div className="flex min-h-0 flex-1 flex-col [&>*]:min-h-0 [&>*]:flex-1">
          {view === 'terminal' ? <SessionTerminal {...ids} /> : view === 'browser' ? <SessionBrowser {...ids} onClose={onClose} /> : view === 'sources' ? <SessionSources {...ids} /> : <PanelSession {...ids} />}
        </div>
      </Suspense>
    </div>
  );
}

/** A host with no goal view of its own: the way to the goal's page. */
function GoalLink({ projectId, item }: { projectId: string; item: PanelItem & { kind: 'goal' } }) {
  const goals = uiRoutes().goals(projectId);
  return (
    <PanelEmpty>
      {goals ? (
        <UiLink href={`${goals}/${encodeURIComponent(item.id)}`} className="text-foreground underline underline-offset-4">
          {item.title}
        </UiLink>
      ) : (
        item.title
      )}
    </PanelEmpty>
  );
}

/** The live browser. The one that ran when the tab opened stays; opened with none, the tab follows the chat's sessions. */
function BrowserTab({ projectId, sessions }: { projectId: string; sessions: readonly BotChatSessionRef[] }) {
  const running = useBotBrowser(projectId, sessions, true);
  const [first] = useState(running);
  return <BotBrowserPanel projectId={projectId} sessionId={first ?? running ?? browserSession(sessions)?.session_id ?? null} />;
}
