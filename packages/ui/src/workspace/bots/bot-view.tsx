'use client';

import { ApiError, parseArtifactUrl, type Bot, type BotChat as BotChatState } from '@kortix/sdk';
import { qk, useBot, useBotChat, useFeatureFlag, useSession } from '@kortix/sdk/react';
import { CaretLeftIcon, CaretRightIcon, DotsThreeIcon, FilesIcon, GearSixIcon, InfoIcon, ListChecksIcon, MagnifyingGlassIcon } from '@phosphor-icons/react';
import { SidebarGlyph } from '../../icons/sidebar-toggle';
import { useQueryClient } from '@tanstack/react-query';
import { lazy, Suspense, type ComponentRef, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type UIEvent } from 'react';

import { useDriveAvailability } from '../../files/drives/use-drives';
import { useTranslations } from '../../i18n';
import { markSessionOnScreen } from '../../internal/lib/web-notifications';
import { ProjectScope } from '../../internal/project-scope';
import { SidebarToggle } from '../../internal/layout/sidebar-toggle';
import { uiRoutes } from '../../lib/routes';
import { closeChatSidePanel, useChatSidePanelStore, type ChatSidePanelTarget } from '../../internal/stores/chat-side-panel-store';
import { openArtifactOverPage } from '../../internal/stores/file-over-page-store';
import { useKortixComputerStore } from '../../internal/stores/kortix-computer-store';
import { cn } from '../../lib/utils';
import { hasOpenFloatingLayer } from '../../lib/z-stack';
import { Button } from '../../primitives/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../../primitives/dropdown-menu';
import { StatusDot } from '../../primitives/status';
import { ErrorState } from '../../primitives/error-state';
import Loading from '../../primitives/loading';
import Hint from '../../primitives/hint';
import { Kbd, KbdGroup } from '../../primitives/kbd';
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from '../../primitives/resizable';
import { useOptionalSidebar } from '../../primitives/sidebar';
import { UiLink as Link, useUiPathname, useUiSearchParams, useUiShallowNavigate } from '../../providers/ui-provider';
import { ImageMenuArea } from '../../session/media/image-menu';
import { SessionPanelProvider, useOptionalSessionPanel } from '../../session/panel/session-panel-provider';
import { useSessionPanelSessionSync } from '../../session/panel/use-session-panel-state';
import { AgentPinBar, useAgentPins, useMoveBrowserTabs, type AgentPins } from './agent-pins';
import { AGENT_SETTINGS_PARAM, agentSettingsFocusOf, agentSettingsRowOf } from './agent-sections';
import { BOT_BAR, BotChatSkeleton, BotLoadingShell } from './bot-chat-skeleton';
import { AGENT_TINT_CLASS, agentBubbleStyle, agentMessageColor } from '../../internal/lib/agent-bubble';
import { BotConversation } from './bot-conversation';
import { BotThreadedChat } from './bot-threaded-chat';
import type { AgentEditorRow } from '../../customize/agents/agent-editor-dialog';
import type { AgentEditorFocus } from '../../customize/agents/agent-tabs';
import { BotMarkTile } from '../../internal/components/bot-mark';
import { isMyKortixBot } from '../../lib/bot-identity';
import { MyKortixHoverCard } from './my-kortix-hover-card';
import { agentLinkTarget } from './agent-page-link';
import { SECTION_ICON } from './agent-panel-icons';
import { chatTargetTab, keepPanelWidth, openPanelTab, panelKey, panelWidth, panelWidthKind, setPanelOpen, usePanelOpen, usePanelTabs, type PanelTab } from './bot-panel-tabs';
import { openChatFind } from './chat-tools';
import { OriginPanelProvider } from './message-origin';
import type { BotChatSessionRef } from './use-bot-browser';
import { useAgentChangeRequests } from './use-agent-change-requests';
import { useChatSidePanel, usePanelFullScreen } from './use-chat-side-panel';
import { MOD_KEY } from './tasks/task-model';

const AgentEditorDialog = lazy(() =>
  import('../../customize/agents/agent-editor-dialog').then((m) => ({ default: m.AgentEditorDialog })),
);
const BotPanel = lazy(() =>
  import('./bot-panel').then((m) => ({ default: m.BotPanel })),
);
const ChatSidePanel = lazy(() => import('./chat-side-panel').then((m) => ({ default: m.ChatSidePanel })));
const BotTabPanel = lazy(() => import('./bot-tab-panel').then((m) => ({ default: m.BotTabPanel })));
const SessionDetailPanel = lazy(() =>
  import('../../session/panel/session-detail-panel').then((m) => ({ default: m.SessionDetailPanel })),
);

/**
 * One Bot (`botId` is the agent's slug): the viewer's own one-to-one chat
 * with it (a DM), one right panel (the Agent's panel of tabs, where what the chat
 * opens takes a tab too), and the agent editor dialog the gear opens.
 * The panel starts closed: the chat is the page. Below `xl` the open
 * panel takes the whole column; its close button brings the chat back.
 */
export function BotView({ projectId, botId }: { projectId: string; botId: string }) {
  const t = useTranslations('botPage');
  const bot = useBot(projectId, botId);
  // The chat's POST runs beside the Bot's read, not after it: this is its one call site.
  const chat = useBotChat(projectId, botId);
  // The panel and the settings dialog live here, so they survive every loading stage below.
  const layout = useBotLayoutState(projectId, botId);

  if (bot.isLoading) return <BotLoadingShell />;
  const gone = bot.error instanceof ApiError && (bot.error.status === 404 || bot.error.status === 403);
  // A failed background poll keeps the open chat: only a refusal, or no Bot read yet, closes it.
  const kept = !!bot.data && !bot.isPlaceholderData && !gone;
  if ((bot.isError && !kept) || !bot.data) {
    const botsHref = uiRoutes().bots?.(projectId);
    return (
      <ErrorState
        size="sm"
        className="py-16"
        title={gone ? t('notFoundTitle') : t('botLoadFailed')}
        description={gone ? t('notFoundDescription') : t('botLoadFailedDescription')}
        action={
          gone ? (
            botsHref ? (
              <Button asChild variant="outline">
                <Link href={botsHref}>{t('backToBots')}</Link>
              </Button>
            ) : null
          ) : (
            <Button variant="outline" onClick={() => void bot.refetch()}>
              {t('tryAgain')}
            </Button>
          )
        }
      />
    );
  }
  return <BotChat projectId={projectId} bot={bot.data} chat={chat} layout={layout} />;
}

/** The right panel while its code loads: it holds a file, an artifact or a list, so the chat's skeleton does not fit it. */
function PanelLoading() {
  return (
    <div aria-busy className="flex min-h-0 flex-1 items-center justify-center">
      <Loading className="size-5" />
    </div>
  );
}

/**
 * The viewer's chat with the Bot, theirs alone: `useBotChat` gets or creates
 * it on mount. Until it answers, the layout draws the chat's loading or error
 * state; the details panel works either way. A replaced session (a new
 * `generation`) has a new id, so everything under it remounts on it; the
 * older sessions read on above it as one history.
 *
 * A cached chat paints at once, but sends only once this mount's read has
 * confirmed its session: a settings save can replace it. A refusal (403, 404)
 * wins over the cached chat. So does a failed read, except for a chat with
 * threads: it holds no session that could have been replaced.
 */
function BotChat({
  projectId,
  bot,
  chat,
  layout,
}: {
  projectId: string;
  bot: Bot;
  chat: ReturnType<typeof useBotChat>;
  layout: BotLayoutState;
}) {
  const t = useTranslations('botPage');
  const status = chat.error instanceof ApiError ? chat.error.status : null;
  const failed = chat.isError && !chat.isFetching;
  const refused = status === 403 || status === 404;
  if (chat.data && (!failed || (chat.data.workers && !refused))) {
    const confirmed = chat.isFetchedAfterMount && !chat.isFetching;
    // A chat with threads (`workers`) is its stored messages: no session is mounted for it.
    if (chat.data.workers)
      return (
        <BotThreadedChat
          projectId={projectId}
          bot={bot}
          chat={chat.data}
          // A latch: the chat polls while a thread works, and a refetch must not disable the composers. No session to replace here.
          confirmed={chat.isFetchedAfterMount}
          refetchChat={chat.refetch}
          linkedThreadId={layout.linkedThreadId}
          onThreadShown={layout.dropThreadLink}
          layout={(main) => (
            <BotLayout
              projectId={projectId}
              bot={bot}
              layout={layout}
              sessions={chat.data?.workers}
            >
              {main}
            </BotLayout>
          )}
        />
      );
    return <BotChatSession key={chat.data.session_id} projectId={projectId} bot={bot} chat={chat.data} confirmed={confirmed} layout={layout} />;
  }

  let body: ReactNode;
  if (!failed) {
    body = <BotChatSkeleton />;
  } else if (refused) {
    // Final: the viewer may not use this Bot (`bot_forbidden`) or it is gone. A retry cannot change it.
    const botsHref = uiRoutes().bots?.(projectId);
    body = (
      <ErrorState
        size="sm"
        className="py-16"
        title={status === 403 ? t('chat.noAccessLine') : t('notFoundTitle')}
        description={status === 403 ? undefined : t('notFoundDescription')}
        action={
          botsHref ? (
            <Button asChild variant="outline">
              <Link href={botsHref}>{t('backToBots')}</Link>
            </Button>
          ) : null
        }
      />
    );
  } else {
    body = (
      <ErrorState
        size="sm"
        className="py-16"
        title={t('chat.openFailed')}
        description={t('chat.openFailedDescription')}
        action={
          <Button variant="outline" onClick={() => void chat.refetch()}>
            {t('tryAgain')}
          </Button>
        }
      />
    );
  }
  return (
    <BotLayout projectId={projectId} bot={bot} layout={layout}>
      {body}
    </BotLayout>
  );
}

/**
 * The chat's session, and the session page's file panel around the chat and
 * the right panel (`SessionPanelProvider`, as `SessionWorkspace` mounts it).
 * With the provider mounted and the runtime up, every file intent in the chat
 * (a card's Open, a clickable path) opens in the right panel, not in the
 * preview dialog. Before the runtime is up the provider runs on the Kortix
 * session id as a boot shell, so nothing remounts when the runtime arrives.
 */
function BotChatSession({
  projectId,
  bot,
  chat,
  confirmed,
  layout,
}: {
  projectId: string;
  bot: Bot;
  chat: BotChatState;
  /** This mount's chat read has answered with this session: sends are allowed. */
  confirmed: boolean;
  layout: BotLayoutState;
}) {
  const sessionId = chat.session_id;
  const session = useSession(projectId, sessionId);
  // The route names the Bot, not the session: say the session is on screen, so its notifications stay quiet.
  useEffect(() => markSessionOnScreen(sessionId), [sessionId]);
  // A turn that ends changes the Bot's status ("Working" → idle) and its list row: read both again.
  const queryClient = useQueryClient();
  const wasBusy = useRef(session.isBusy);
  const botId = bot.bot_id;
  useEffect(() => {
    if (wasBusy.current && !session.isBusy) {
      void queryClient.invalidateQueries({ queryKey: qk.project.bot(projectId, botId) });
      void queryClient.invalidateQueries({ queryKey: qk.project.botLists(projectId) });
    }
    wasBusy.current = session.isBusy;
  }, [session.isBusy, queryClient, projectId, botId]);
  const runtimeSessionId = session.runtimeSessionId ?? null;
  const panelSessionId = runtimeSessionId ?? session.sessionId;
  const sessions = useMemo<BotChatSessionRef[]>(
    () => [{ session_id: sessionId, created_at: '', status: session.isBusy ? 'running' : 'done' }],
    [sessionId, session.isBusy],
  );
  return (
    <ProjectScope projectId={projectId} sessionId={session.sessionId}>
      <SessionPanelProvider
        sessionId={panelSessionId}
        projectId={projectId}
        projectSessionId={session.sessionId}
        isSessionBusy={session.isBusy}
        booting={!session.switched || !runtimeSessionId}
      >
        <PanelSessionSync sessionId={panelSessionId} projectSessionId={session.sessionId} transient={!runtimeSessionId} />
        <BotLayout projectId={projectId} bot={bot} layout={layout} sessions={sessions}>
          <BotConversation
            bot={bot}
            session={session}
            previousSessionIds={chat.previous_session_ids}
            memberCount={chat.member_count}
            confirmed={confirmed}
          />
        </BotLayout>
      </SessionPanelProvider>
    </ProjectScope>
  );
}

/** Tells the panel stores which session owns the right side (what `SessionWorkspace` does for a session page). */
function PanelSessionSync(props: { sessionId: string; projectSessionId: string; transient: boolean }) {
  useSessionPanelSessionSync(props);
  return null;
}

/** `file`: what the chat opened over the panel. `details`: the Agent's own panel. */
type PanelMode = 'details' | 'file';

const NO_SESSIONS: readonly BotChatSessionRef[] = [];

/** Whether a dialog, menu or popover is open: a page shortcut then belongs to it. */
function overlayOpen(): boolean {
  return hasOpenFloatingLayer() || !!document.querySelector('[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]');
}

/** The panel and settings state of one Bot page, held above every loading stage (`BotView`). */
interface BotLayoutState {
  detailsOpen: boolean;
  setDetailsOpen: (open: boolean) => void;
  settingsPane: AgentEditorRow | null;
  /** The sub-section a link named for the settings dialog (`?view=`); the dialog opens scrolled to it. */
  settingsFocus: AgentEditorFocus | undefined;
  setSettingsPane: (pane: AgentEditorRow | null, focus?: AgentEditorFocus) => void;
  /** The thread a link or a notification names (`?thread=<root>`); null: none. The chat scrolls to it. */
  linkedThreadId: string | null;
  /** Drop `?thread=` from the URL: the chat showed it. */
  dropThreadLink: () => void;
}

function useBotLayoutState(projectId: string, botId: string): BotLayoutState {
  // With `kortix_v2_ux` on, the panel opens as this Agent's was left. Below `xl` it covers the chat, so there every visit starts on the chat.
  const v2 = useFeatureFlag(projectId, 'kortix_v2_ux').enabled === true;
  const key = panelKey(projectId, botId);
  const kept = usePanelOpen(key) && v2 && typeof window !== 'undefined' && window.matchMedia?.('(min-width: 1280px)').matches === true;
  const [chosen, setChosen] = useState<{ key: string; open: boolean } | null>(null);
  const detailsOpen = chosen && (chosen.key === key || !v2) ? chosen.open : kept;
  const setDetailsOpen = useCallback(
    (open: boolean) => {
      setChosen({ key, open });
      setPanelOpen(key, open);
    },
    [key],
  );
  // The settings dialog belongs to one Bot: a switch to another closes it.
  const [settings, setSettings] = useState<{ botId: string; pane: AgentEditorRow | null; focus?: AgentEditorFocus }>({
    botId,
    pane: null,
  });
  const setSettingsPane = useCallback(
    (pane: AgentEditorRow | null, focus?: AgentEditorFocus) => setSettings({ botId, pane, focus }),
    [botId],
  );
  // A link or a notification names a thread (`?thread=<root>`): the chat scrolls to it, then the URL is the chat's own again.
  const params = useUiSearchParams();
  const pathname = useUiPathname();
  const navigate = useUiShallowNavigate();
  const linkedThreadId = params?.get('thread') || null;
  const dropThreadLink = useCallback(() => {
    const next = new URLSearchParams(params?.toString() ?? '');
    if (!next.has('thread')) return;
    next.delete('thread');
    const query = next.toString();
    navigate(query ? `${pathname}?${query}` : pathname, { replace: true });
  }, [params, pathname, navigate]);
  // A link opens the settings dialog on one row (`?settings=<row>`, `agent-sections.ts`), then the URL is the chat's own again.
  const linkedSettingsRow = agentSettingsRowOf(params?.get(AGENT_SETTINGS_PARAM));
  const linkedSettingsFocus = agentSettingsFocusOf(params?.get('view'));
  useEffect(() => {
    if (!params?.has(AGENT_SETTINGS_PARAM)) return;
    if (linkedSettingsRow) setSettingsPane(linkedSettingsRow, linkedSettingsFocus);
    const next = new URLSearchParams(params.toString());
    next.delete(AGENT_SETTINGS_PARAM);
    next.delete('view');
    const query = next.toString();
    navigate(query ? `${pathname}?${query}` : pathname, { replace: true });
  }, [params, linkedSettingsRow, linkedSettingsFocus, setSettingsPane, pathname, navigate]);
  return {
    detailsOpen,
    setDetailsOpen,
    settingsPane: settings.botId === botId ? settings.pane : null,
    settingsFocus: settings.botId === botId ? settings.focus : undefined,
    setSettingsPane,
    linkedThreadId,
    dropThreadLink,
  };
}

/**
 * The chat beside one right panel. With `kortix_v2_ux` on, that is the Agent's
 * panel of tabs (`BotTabPanel`): a file or an artifact the chat opens takes a
 * tab in it, and the header's pins, Browser and Tasks open it on their tab.
 * A chat on a mounted session still opens that session's files over it. Without
 * the flag, a file the chat opens takes the panel, and closing it brings back
 * the details if they were open before; the details are the Bot's own Drive folder, where the workspace has
 * Drive and the Bot keeps one (My Kortix keeps none), and the chat's computer
 * (Browser, Files, Terminal) once the chat mounts a session; with neither the
 * chat has no details panel. The panel button and ⌘I open the details, close
 * them, or swap a file for them. The gear opens the agent editor dialog on
 * General (a viewer who may not configure the Bot has no gear).
 */
function BotLayout({
  projectId,
  bot,
  layout,
  sessions = NO_SESSIONS,
  children,
}: {
  projectId: string;
  bot: Bot;
  layout: BotLayoutState;
  /** The sessions that work for this chat: one of them may run a browser. */
  sessions?: readonly BotChatSessionRef[];
  children: ReactNode;
}) {
  const sessionPanel = useOptionalSessionPanel();
  // A chat with threads mounts no session: a file or an artifact it opens shows here (`ChatSidePanel`).
  const opened = useChatSidePanel(sessionPanel ? null : bot.bot_id);
  const v2 = useFeatureFlag(projectId, 'kortix_v2_ux').enabled === true;
  // A file, an artifact, or the session panel's own views (the browser, the files, the terminal) hold the panel.
  // In the panel of tabs, what the chat opens is one of its tabs.
  const fileOpen = (!v2 && !!opened) || !!sessionPanel?.detail || !!sessionPanel?.terminalOpen;
  const closeDetail = sessionPanel?.closeDetail;
  const closeTerminal = sessionPanel?.closeTerminal;
  const closeFile = useCallback(() => {
    closeChatSidePanel();
    closeDetail?.();
    closeTerminal?.();
  }, [closeDetail, closeTerminal]);
  const { detailsOpen: detailsWanted, setDetailsOpen, settingsPane, settingsFocus, setSettingsPane } = layout;
  // The details: the Bot's own folder (where the workspace has Drive and the Bot keeps one) and the chat's computer.
  const drive = useDriveAvailability(projectId);
  const folder = drive.enabled && !bot.builtin && !!bot.drive_path;
  // With `kortix_v2_ux` on, the details are the panel of tabs (`BotTabPanel`), which every Agent has.
  const hasDetails = v2 || folder || !!sessionPanel;
  const detailsOpen = hasDetails && detailsWanted;
  // Matches `canOpenAgentEditorDialog(bot)` without eagerly pulling the editor module graph.
  // With `kortix_v2_ux` on, every viewer can also open My Kortix's read-only General info modal.
  const canConfigure = bot.access.configure;
  const canOpenSettings = canConfigure || (v2 && isMyKortixBot(bot));
  // The gear opens the agent editor on General; a viewer who may not configure the agent has no gear (except My Kortix info).
  const openSettings = useMemo(() => (canOpenSettings ? () => setSettingsPane('general') : undefined), [canOpenSettings, setSettingsPane]);
  const pins = useAgentPins(projectId, bot.bot_id, canConfigure);
  useMoveBrowserTabs(projectId, bot.bot_id, v2 && canConfigure);
  const key = panelKey(projectId, bot.bot_id);
  // What the chat opens takes a tab. Read from the store, not from a render: "Open all" asks for several files at once, and a render sees only the last.
  const tPanel = useTranslations('botPage.panel');
  useLayoutEffect(() => {
    if (!v2) return;
    const ownArtifact = (url: string) => {
      const ref = parseArtifactUrl(url);
      return ref?.projectId === projectId ? ref.artifactId : null;
    };
    const take = ({ target }: { target: ChatSidePanelTarget | null }) => {
      if (!target) return;
      openPanelTab(key, chatTargetTab(target, ownArtifact, tPanel('artifact')));
      closeChatSidePanel();
      setDetailsOpen(true);
    };
    take(useChatSidePanelStore.getState());
    return useChatSidePanelStore.subscribe(take);
  }, [v2, key, projectId, tPanel, setDetailsOpen]);
  const mode: PanelMode | null = fileOpen ? 'file' : detailsOpen ? 'details' : null;
  const layer = mode === 'file';
  // Full screen: the same panel, restyled, so a live shell keeps its connection.
  const expanded = usePanelFullScreen(layer || (v2 && mode === 'details'));
  const shownTab = usePanelTabs(key).active;
  /** The key of the tab the Agent's panel shows now; null: the panel is closed, or shows something else. */
  const panelTab = v2 && mode === 'details' ? shownTab : null;

  // A document opens wide, a list narrow, and each keeps the width it was last dragged to.
  const widthKind = panelWidthKind(shownTab);
  const beside = useRef<ComponentRef<typeof ResizablePanel>>(null);
  const dragging = useRef(false);
  // The kind the open panel was last sized for. A panel that opens takes its width from `defaultSize`.
  const shownWidth = useRef<typeof widthKind | null>(null);
  useLayoutEffect(() => {
    const before = shownWidth.current;
    shownWidth.current = mode === 'details' ? widthKind : null;
    if (!v2 || !before || mode !== 'details' || before === widthKind) return;
    // A frame later: a panel that opened in this very update has no size yet.
    const frame = requestAnimationFrame(() => beside.current?.resize(panelWidth(widthKind)));
    return () => cancelAnimationFrame(frame);
  }, [v2, mode, widthKind]);
  // The rule under the header shows only while messages pass under it.
  const [scrolled, setScrolled] = useState(false);
  const onChatScroll = (event: UIEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement;
    if (target.matches('[data-chat-scroller]')) setScrolled(target.scrollTop > 0);
  };

  // The last element that held focus outside the panel (the header's panel button, the composer):
  // closing the panel hands focus back to it, so the keyboard never lands on nothing.
  const beforePanel = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const onFocus = (event: FocusEvent) => {
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (target && !target.closest('[data-bot-panel]')) beforePanel.current = target;
    };
    document.addEventListener('focusin', onFocus);
    return () => document.removeEventListener('focusin', onFocus);
  }, []);
  const closeDetails = useCallback(() => {
    const focused = document.activeElement;
    const inPanel = !focused || focused === document.body || !!focused.closest('[data-bot-panel]');
    if (inPanel && beforePanel.current?.isConnected) beforePanel.current.focus({ preventScroll: true });
    setDetailsOpen(false);
  }, [setDetailsOpen]);
  // A link in the chat, or a waiting row in the sidebar, opens here when this page can show what it names: it never
  // takes the person to another page. A change request opens over any page (`WorkspaceChangeRequest`). A modified click still opens the link's own page in a new tab.
  useEffect(() => {
    if (!v2) return;
    const onClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const link = event.target instanceof Element ? event.target.closest('a') : null;
      const target = link && agentLinkTarget(link, projectId);
      if (!target) return;
      event.preventDefault();
      const openTab = () => {
        closeFile();
        openPanelTab(key, target);
        setDetailsOpen(true);
      };
      // An artifact an answer hands over opens over the page, beside the chat it came from.
      if (target.item?.kind === 'artifact' && openArtifactOverPage(link, link.href, openTab)) return;
      openTab();
    };
    // Capture: before the link's own handler, which navigates.
    document.addEventListener('click', onClick, true);
    return () => document.removeEventListener('click', onClick, true);
  }, [v2, projectId, closeFile, key, setDetailsOpen]);
  /** The header's way to one tab of the panel; on the tab already shown it closes the panel. */
  const togglePanelTab = useCallback(
    (tab: PanelTab) => {
      if (panelTab === tab.key) return closeDetails();
      closeFile();
      openPanelTab(key, tab);
      setDetailsOpen(true);
    },
    [panelTab, closeDetails, closeFile, key, setDetailsOpen],
  );
  /** What a message came from opens beside it (`MessageOrigin`). */
  const originPanel = useMemo(
    () =>
      v2
        ? {
            botId: bot.bot_id,
            openTab: (tab: PanelTab) => {
              closeFile();
              openPanelTab(key, tab);
              setDetailsOpen(true);
            },
          }
        : null,
    [v2, bot.bot_id, closeFile, key, setDetailsOpen],
  );
  const toggleDetails = useCallback(() => {
    if (fileOpen) {
      closeFile();
      setDetailsOpen(hasDetails);
    } else if (detailsOpen) {
      closeDetails();
    } else if (hasDetails) {
      setDetailsOpen(true);
    }
  }, [fileOpen, closeFile, setDetailsOpen, hasDetails, detailsOpen, closeDetails]);

  // ⌘I / Ctrl+I: the same rule as the panel button. The desktop shell sends it as a command from inside a preview frame.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
      if (event.key !== 'i' && event.key !== 'I') return;
      // A dialog or menu on top owns the keyboard: the panel behind it does not toggle.
      if (overlayOpen()) return;
      event.preventDefault();
      toggleDetails();
    };
    const onCommand = (event: Event) => {
      if ((event as CustomEvent<string>).detail === 'toggle-right-panel' && !overlayOpen()) toggleDetails();
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('kortix-desktop-command', onCommand);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('kortix-desktop-command', onCommand);
    };
  }, [toggleDetails]);

  // Esc closes the details when focus is not in a field, a menu or a dialog, and nothing in the panel took the key.
  // A file closes on its own Esc (the layer's). In full screen it ends full screen first.
  useEffect(() => {
    if (mode !== 'details') return;
    const close = () => (useKortixComputerStore.getState().isExpanded ? useKortixComputerStore.getState().toggleExpanded() : closeDetails());
    let closeTimer: ReturnType<typeof setTimeout> | undefined;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest('input, textarea, select, [contenteditable="true"], [role="dialog"], [role="menu"]')) return;
      if (document.querySelector('[role="dialog"][data-state="open"], [role="menu"][data-state="open"]')) return;
      // After every listener has seen the key: a listener in the panel that took it wins.
      clearTimeout(closeTimer);
      closeTimer = setTimeout(() => {
        if (!event.defaultPrevented) close();
      }, 0);
    };
    window.addEventListener('keydown', onKey);
    return () => {
      clearTimeout(closeTimer);
      window.removeEventListener('keydown', onKey);
    };
  }, [mode, closeDetails]);

  return (
    // One right-click menu for every image on the page.
    <ImageMenuArea>
      <ResizablePanelGroup direction="horizontal" autoSaveId={v2 ? undefined : 'kortix:bot-panel-split'} className={cn('relative min-h-0 flex-1 overflow-hidden', AGENT_TINT_CLASS)} style={v2 ? agentBubbleStyle(bot.builtin ? bot.color : agentMessageColor(bot.bot_id, bot)) : undefined}>
        <ResizablePanel
          id="bot-chat"
          order={1}
          minSize={35}
          defaultSize={v2 ? 100 - panelWidth(widthKind) : 65}
          className={cn('flex min-w-0 flex-col', mode && 'max-xl:hidden')}
          aria-hidden={expanded || undefined}
          inert={expanded || undefined}
        >
          <BotHeader
            projectId={projectId}
            bot={bot}
            panelOpen={mode !== null}
            onToggleDetails={hasDetails ? toggleDetails : undefined}
            onOpenSettings={openSettings}
            pins={pins}
            rule={!v2 || scrolled}
            panelTab={panelTab}
            onTogglePanelTab={togglePanelTab}
          />
          <div data-agent-links="chat" className="flex min-h-0 flex-1 flex-col" onScrollCapture={onChatScroll}>
            <OriginPanelProvider value={originPanel}>{children}</OriginPanelProvider>
          </div>
        </ResizablePanel>
        {mode ? (
          <>
            {/* A 1px hairline with a 12px hit strip. */}
            <ResizableHandle
              onDragging={(on) => {
                dragging.current = on;
              }}
              className="w-0 border-l after:absolute after:inset-y-0 after:-left-1.5 after:w-3 max-xl:hidden" />
            <ResizablePanel
              // With `kortix_v2_ux` on, one panel: its width follows what it shows (`panelWidthKind`).
              ref={beside}
              onResize={(size) => {
                if (v2 && dragging.current) keepPanelWidth(widthKind, size);
              }}
              // Without it a file reads wider than the details: each its own panel.
              key={layer || v2 ? 'file' : 'details'}
              id={layer || v2 ? 'bot-beside' : 'bot-details'}
              order={2}
              minSize={v2 ? 30 : layer ? 40 : 25}
              maxSize={layer || v2 ? 65 : 50}
              defaultSize={v2 ? panelWidth(widthKind) : layer ? 58 : 35}
              // Full screen: out of the split and over the chat, edge to edge.
              className={cn('bg-background flex min-w-0 flex-col', expanded && 'absolute inset-0 z-[35]')}
            >
              {layer ? (
                <Suspense fallback={<PanelLoading />}>
                  {opened ? (
                    <ChatSidePanel target={opened} />
                  ) : (
                    <SessionDetailPanel />
                  )}
                </Suspense>
              ) : v2 ? (
                <Suspense fallback={<PanelLoading />}>
                  <BotTabPanel
                    projectId={projectId}
                    bot={bot}
                    folder={folder}
                    sessions={sessions}
                    onClose={closeDetails}
                    pins={pins}
                    onOpenSettings={canConfigure ? setSettingsPane : undefined}
                  />
                </Suspense>
              ) : (
                <Suspense fallback={<PanelLoading />}>
                  <BotPanel projectId={projectId} bot={bot} folder={folder} onClose={closeDetails} />
                </Suspense>
              )}
            </ResizablePanel>
          </>
        ) : null}
        {canOpenSettings && settingsPane !== null ? (
          <Suspense fallback={null}>
            <AgentEditorDialog
              projectId={projectId}
              bot={bot}
              row={settingsPane}
              initialFocus={settingsFocus}
              onRowChange={(row) => setSettingsPane(row)}
              onOpenChange={(open) => setSettingsPane(open ? (settingsPane ?? 'general') : null)}
            />
          </Suspense>
        ) : null}
      </ResizablePanelGroup>
    </ImageMenuArea>
  );
}

/** Under this width (px) the header keeps the name, the pins and one menu. */
const NARROW_BAR = 420;

/**
 * The Bot's mark and name at the leading edge, and what the Bot does now (only while it works).
 * A DM is one person and the Bot, so there are no faces, no lock and no
 * Share. At the right, in this order: the
 * tasks (flag `kortix_v2_ux`), the gear and the details panel button
 * (⌘I, only when the Bot has a details panel). The Agent's change
 * requests show here only while some are open; Review itself is in the
 * sidebar's bottom bar.
 */
function BotHeader({
  projectId,
  bot,
  panelOpen,
  onToggleDetails,
  onOpenSettings,
  pins,
  rule,
  panelTab,
  onTogglePanelTab,
}: {
  projectId: string;
  bot: Bot;
  pins: AgentPins;
  /** The bar draws its rule: content passes under it. */
  rule: boolean;
  /** The key of the tab the Agent's panel shows, or null. */
  panelTab: string | null;
  onTogglePanelTab: (tab: PanelTab) => void;
  /** A file or the details hold the right panel, with their own close, so the toggle hides. */
  panelOpen: boolean;
  /** Opens or closes the details panel; absent: the Bot has none. */
  onToggleDetails?: () => void;
  /** Opens the agent editor dialog; absent: the viewer cannot configure the Bot. */
  onOpenSettings?: () => void;
}) {
  const t = useTranslations('botPage');
  const tTasks = useTranslations('botTasks');
  const botsHref = uiRoutes().bots?.(projectId);
  const sidebar = useOptionalSidebar();
  // The v2 Agent page: the name at the leading edge, then what is pinned. Without the flag the bar is as it was.
  const v2 = useFeatureFlag(projectId, 'kortix_v2_ux').enabled === true;
  const changeRequests = useAgentChangeRequests(projectId, bot, v2).length;
  const changeRequestsLabel = t('header.changeRequests', { count: changeRequests });
  const working = (bot.working_count ?? 0) > 0;
  // With little room, Tasks and Settings wait in the ⋯ menu.
  const bar = useRef<HTMLDivElement>(null);
  const [narrow, setNarrow] = useState(false);
  useLayoutEffect(() => {
    const node = bar.current;
    if (!node || !v2) return;
    const measure = () => setNarrow(node.clientWidth > 0 && node.clientWidth < NARROW_BAR);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [v2]);
  const inMenu = v2 && narrow;
  const tasksWorking = t('sidebar.stateWorking', { count: bot.working_count ?? 0 });
  // The name opens the Agent's settings; a person who cannot change them gets the details panel, if the Bot has one.
  const openName = onOpenSettings ?? onToggleDetails;
  const nameLabel = onOpenSettings ? t('header.settings') : onToggleDetails ? t('chatHeader.details') : undefined;
  return (
    // The session page's bar: its height and its rule. `kx-titlebar-row` clears the desktop
    // window controls, as on the session header.
    <div
      ref={bar}
      className={cn(BOT_BAR, 'duration-fast relative gap-2 px-2 transition-colors', (!v2 || !rule) && 'border-transparent')}
      data-sidebar-collapsed={sidebar?.state === 'collapsed' || undefined}
    >
      {v2 ? (
          <div className="flex min-w-0 flex-1 items-center gap-1 px-1 md:pl-1.5">
            {botsHref ? (
              <Button asChild variant="ghost" size="icon" className="md:hidden">
                <Link href={botsHref} aria-label={t('backToBots')}>
                  <CaretLeftIcon />
                </Link>
              </Button>
            ) : null}
            {/* The way back to a collapsed sidebar: the chat has no other bar to hold it. */}
            <SidebarToggle />
            {/* Who the chat is with, at the bar's leading edge: the mark and the name. The name opens the
                Agent's settings (`openName`). */}
            {(() => {
              const myKortix = isMyKortixBot(bot);
              const nameButton = (
                <button
                  type="button"
                  onClick={openName}
                  disabled={!openName}
                  aria-label={nameLabel}
                  aria-haspopup={onOpenSettings ? 'dialog' : undefined}
                  className="text-foreground hover:bg-hover disabled:pointer-events-none focus-visible:ring-ring duration-fast flex h-[29px] max-w-[60%] shrink-0 items-center gap-2 rounded-lg pr-2 pl-1 text-sm font-medium transition-colors outline-none select-none focus-visible:ring-2"
                >
                  <BotMarkTile bot={bot} size={14} tile={20} />
                  {/* On a phone the pins take the bar: the mark alone names the Agent, not one letter of its name. */}
                  <h1 className={cn('min-w-0 truncate', pins.pins.length > 0 && 'max-sm:sr-only')}>{bot.name}</h1>
                  {myKortix ? <InfoIcon aria-hidden className="text-muted-foreground size-3.5 shrink-0" /> : null}
                </button>
              );
              return myKortix ? (
                <MyKortixHoverCard
                  projectId={projectId}
                  botId={bot.bot_id}
                  side="bottom"
                  align="start"
                  onOpenReach={onOpenSettings}
                >
                  {nameButton}
                </MyKortixHoverCard>
              ) : (
                nameButton
              );
            })()}
            <AgentPinBar projectId={projectId} pins={pins} active={panelTab} onOpen={onTogglePanelTab} />
          </div>
      ) : (
        <>
          <div className="flex min-w-0 flex-1 items-center gap-2 px-1">
            {botsHref ? (
              <Button asChild variant="ghost" size="icon" className="md:hidden">
                <Link href={botsHref} aria-label={t('backToBots')}>
                  <CaretLeftIcon />
                </Link>
              </Button>
            ) : null}
            {/* The way back to a collapsed sidebar: the chat has no other bar to hold it. */}
            <SidebarToggle />
          </div>
          {/* Who the chat is with, centred and hanging below the bar: the mark, then its name in a pill that opens
              the settings. So this bar has no rule: the messages dissolve under it. */}
          <div aria-hidden className="from-background pointer-events-none absolute inset-x-0 top-full z-10 h-20 bg-linear-to-b to-transparent" />
          <div className="pointer-events-none absolute top-2 left-1/2 z-20 flex max-w-[50%] -translate-x-1/2 flex-col items-center gap-1">
            <BotMarkTile bot={bot} size={21} tile={40} />
            <button
              type="button"
              onClick={openName}
              disabled={!openName}
              aria-label={nameLabel}
              aria-haspopup={onOpenSettings ? 'dialog' : undefined}
              className="bg-background text-foreground hover:bg-hover focus-visible:ring-ring pointer-events-auto disabled:pointer-events-none flex h-7 max-w-full min-w-0 items-center gap-0.5 rounded-full border pr-2 pl-3 text-sm font-medium outline-none transition-colors duration-(--duration-fast) select-none focus-visible:ring-2"
            >
              <h1 className="min-w-0 truncate">{bot.name}</h1>
              <CaretRightIcon aria-hidden className="text-muted-foreground size-3 shrink-0" />
            </button>
          </div>
        </>
      )}
      <div className="flex shrink-0 items-center gap-px">
        {v2 && changeRequests > 0 ? (
          <Hint side="bottom" label={changeRequestsLabel}>
            <Button variant="ghost" size="icon" aria-label={changeRequestsLabel} aria-pressed={panelTab === 'review'} className={cn('relative mr-2', panelTab === 'review' && 'bg-active')} onClick={() => onTogglePanelTab({ key: 'review' })}>
              <SECTION_ICON.review />
              {/* A round count on the button's top right corner, cut out of the bar behind it. It grows to the right, off the icon. */}
              <span
                aria-hidden
                data-slot="change-request-count"
                className="bg-kortix-blue ring-background pointer-events-none absolute -top-1 left-4.5 flex h-4 min-w-4 items-center justify-center rounded-full px-1 pb-px text-[10px] leading-none font-semibold text-white tabular-nums ring-1" // audit:allow a numeral in a 16px disc; no type rung fits
              >
                {changeRequests > 9 ? '9+' : changeRequests}
              </span>
            </Button>
          </Hint>
        ) : null}
        {v2 && !inMenu ? (
          <Hint side="bottom" label={working ? tasksWorking : tTasks('title')}>
            <Button variant="ghost" size="icon" aria-label={tTasks('title')} aria-pressed={panelTab === 'tasks'} className={cn('relative', panelTab === 'tasks' && 'bg-active')} onClick={() => onTogglePanelTab({ key: 'tasks' })}>
              <ListChecksIcon />
              {/* Work goes on: the same green dot as the sidebar's rows. */}
              {working ? (
                <span aria-hidden className="bg-background absolute end-1 top-1 flex rounded-full p-px">
                  <StatusDot tone="success" className="size-1.5" />
                </span>
              ) : null}
            </Button>
          </Hint>
        ) : null}
        {onOpenSettings && !inMenu ? (
          <Hint side="bottom" label={t('header.settings')}>
            <Button variant="ghost" size="icon" aria-label={t('header.settings')} aria-haspopup="dialog" onClick={onOpenSettings}>
              <GearSixIcon />
            </Button>
          </Hint>
        ) : null}
        {v2 ? (
          <DropdownMenu>
            <Hint side="bottom" label={t('header.more')}>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon" aria-label={t('header.more')} className="data-[state=open]:bg-active">
                  <DotsThreeIcon weight="bold" />
                </Button>
              </DropdownMenuTrigger>
            </Hint>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onSelect={() => openChatFind('messages')}>
                <MagnifyingGlassIcon />
                {t('chat.find.title')}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => openChatFind('files')}>
                <FilesIcon />
                {t('chat.find.files')}
              </DropdownMenuItem>
              {inMenu ? (
                <DropdownMenuItem onSelect={() => onTogglePanelTab({ key: 'tasks' })}>
                  <ListChecksIcon />
                  {working ? tasksWorking : tTasks('title')}
                </DropdownMenuItem>
              ) : null}
              {inMenu && onOpenSettings ? (
                <DropdownMenuItem onSelect={onOpenSettings}>
                  <GearSixIcon />
                  {t('header.settings')}
                </DropdownMenuItem>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
        {panelOpen || !onToggleDetails ? null : (
          <Hint
            side="bottom"
            label={
              <span className="flex items-center gap-1.5">
                {t('chatHeader.details')}
                <KbdGroup>
                  <Kbd>{MOD_KEY}</Kbd>
                  <Kbd>I</Kbd>
                </KbdGroup>
              </span>
            }
          >
            <Button
              variant="ghost"
              size="icon"
              aria-label={t('chatHeader.details')}
              aria-keyshortcuts="Meta+I Control+I"
              onClick={onToggleDetails}
            >
              {/* Mirrored: the panel it opens is on the right. */}
              <SidebarGlyph mirrored />
            </Button>
          </Hint>
        )}
      </div>
    </div>
  );
}
