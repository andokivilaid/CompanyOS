'use client';

import { useMountAfterOpen } from '../../hooks/use-lazy-dialog';
import { uiRoutes } from '../../lib/routes';
import { Button } from '../../primitives/button';
import Hint from '../../primitives/hint';
import Loading from '../../primitives/loading';
import { Tabs, TabsList, TabsTrigger } from '../../primitives/tabs';
import { Kbd, KbdGroup } from '../../primitives/kbd';
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarRail,
  useSidebar,
} from '../../primitives/sidebar';
import { usePromoStore } from '../../internal/promo/promo-store';
import { ProjectPromoCards } from './footer/project-promo-cards';
import { WorkspaceAlerts } from './footer/workspace-alerts';
import { ProjectRepositoryDisconnectedAlert } from '../repository-disconnected';
import { NewAgentModalProvider } from './new-agent-modal-provider';
import { ProjectBotNavItems, ProjectNavItems } from './project-nav-items';
import { NewAgentButton } from '../bots/agents-section';
import { KortixLogo } from '../../primitives/kortix-logo';
import { ALL_SIDEBAR_BOTS, ProjectBotsNavItem } from './footer/project-bots-nav';
import { botIdForAgentChat, chatSidebarLayout } from '../bots/bot-nav-model';
import { ProjectSessionList } from './project-session-list';
import { ProjectSpacesNav } from './project-spaces-nav';
import { AgentSwitcher } from './agent-switcher';
import { SidebarSpaces } from './sidebar-spaces';
import { useUrlToggle } from '../../hooks/use-url-toggle';
import { SIDEBAR_PEEK_CLOSE_DELAY_MS, SIDEBAR_PEEK_OPEN_DELAY_MS } from '../../primitives/sidebar-peek';
import { isRailPanelPage, RailPageActions, RailPagePanel, railPanelPageOf, type RailPanelPage } from './rail-page-panel';
import { SidebarMoreGroup } from './sidebar-more-group';
import { useIsCreatingProjectSession } from '../../internal/hooks/projects/new-session-guard';
import { useNewProjectSession } from '../../internal/hooks/projects/use-new-project-session';
import { useIsMobile } from '../../internal/hooks';
import { useTranslations } from '../../i18n';
import { cn } from '../../internal/lib/utils';
import { useBillingAccountId } from '../../internal/stores/billing-account-context';
import { useSettingsPanelStore } from '../../internal/stores/settings-panel-store';
import { useFeatureFlag } from '@kortix/sdk/react';
import {
  ArrowUpRightIcon,
  GitPullRequestIcon,
  MagnifyingGlassIcon,
  NavigationArrowIcon,
  PlusIcon,
} from '@phosphor-icons/react';
import { UiLink as Link, useUiHostConfig, useUiPathname, useUiRouter } from '../../providers/ui-provider';
import { NeedsYouSection } from '../bots/bot-rail-panel';
import { botIdFromPath } from '../bots/bot-sidebar-list';
import { useCapabilityAccess } from '../../internal/layout/project-settings-nav';
import { reviewHref } from '../../internal/lib/capability-tab-routes';
import { FadedScrollArea } from '../../primitives/faded-scroll-area';
import { ReviewPageSidebar, useOnReviewPage } from './review-page-sidebar';
import { HiddenInSettings, SidebarHeaderStart, SettingsReturnTracker, SidebarDrill } from './sidebar-drill';
import { WorkspaceSettingsRailPublisher, type WorkspaceSettingsRailHost } from '../admin/workspace-settings-rail';
import { ProjectRail } from './project-rail';
import { AgentRail } from './agent-rail/agent-rail';
import { AgentPlacePanel, PlaceTitle, useAgentComposer } from './agent-rail/place-panels';
import { useRailPlace } from './agent-rail/use-rail-place';
import type { RailPlace } from './agent-rail/place';
import { newSessionHref } from '../../lib/routes';
import { isWorkspaceSettingsPath } from '../admin/simple-settings';
import { SidebarSettingsButton } from './sidebar-settings-button';
import { lazy, memo, Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';

const ComputerConnectModal = lazy(() =>
  import('../../internal/tunnel/computer-connect').then((m) => ({ default: m.ComputerConnectModal })),
);
const ConnectMcpModal = lazy(() =>
  import('../../internal/layout/connect-mcp-modal').then((m) => ({ default: m.ConnectMcpModal })),
);
const SpaceFormModal = lazy(() =>
  import('../session-spaces/space-form-modal').then((m) => ({ default: m.SpaceFormModal })),
);
import { SidebarAppsButton, SidebarArtifactsButton, useAppsRowVisible, useArtifactsRowVisible } from './footer/project-apps-nav';
import { SidebarReviewButton } from './footer/project-review-nav';
import { DesktopUpdateRow } from './footer/desktop-update-row';
import { SidebarBalanceWarning } from './footer/project-balance-warning';
import { SidebarUpgradeButton } from './footer/project-upgrade-button';
import { AgentIcon } from '../../icons/agent';
import { SidebarGlyph as PanelLeft } from '../../icons/sidebar-toggle';
import { Close } from '../../icons/close';
import { DesktopWindowNav } from '../../internal/desktop/desktop-history-controls';
import { useDesktopShell } from '../../internal/layout/sidebar-opener';

const isMac = typeof navigator !== 'undefined' && /Mac|iPod|iPhone|iPad/.test(navigator.platform);
const modSymbol = isMac ? '⌘' : 'Ctrl';

const openChromeSettings = () => useSettingsPanelStore.getState().openSettings('chrome');

const ProjectSidebarConnectRows = memo(function ProjectSidebarConnectRows({
  projectId,
  accountId,
  chrome,
  onOpenMcp,
  onOpenComputer,
  onOpenDownloadApp,
}: {
  projectId: string;
  accountId: string | undefined;
  chrome: boolean;
  onOpenMcp: () => void;
  onOpenComputer: () => void;
  onOpenDownloadApp?: () => void;
}) {
  return (
    <>
      {/* One stack for every promo: the desktop app, the phone app, MCP,
          Chrome, the computer. An empty list collapses. */}
      <li data-row-wrapper className="not-has-[li]:hidden">
        <ul className="pb-1">
          <ProjectPromoCards
            projectId={projectId}
            onOpenMcp={onOpenMcp}
            onOpenComputer={onOpenComputer}
            onOpenChrome={chrome ? openChromeSettings : undefined}
            onOpenDownloadApp={onOpenDownloadApp}
          />
        </ul>
      </li>
      {/* Last (Jay, 2026-09-03). It is the only paid call to action in
          this group, and above the nav rows it put a sell between the
          user and the links they actually use. */}
      <SidebarUpgradeButton accountId={accountId} />
    </>
  );
});

const ProjectSidebarFooter = memo(function ProjectSidebarFooter({
  projectId,
  accountId,
  chat,
  chrome,
  onOpenMcp,
  onOpenComputer,
  onOpenDownloadApp,
  rail = false,
}: {
  projectId: string;
  accountId: string | undefined;
  /** Beside the icon rail: the gear and Help are not in this panel. */
  rail?: boolean;
  chat: boolean;
  chrome: boolean;
  onOpenMcp: () => void;
  onOpenComputer: () => void;
  onOpenDownloadApp?: () => void;
}) {
  return (
    /* No vertical padding until a real row renders (the connect rows' wrapper does not count):
       with every row empty, the padding alone left a 15px strip. */
    <SidebarGroup className="mt-auto py-0 has-[li:not([data-row-wrapper])]:py-2">
      <SidebarMenu className="gap-1">
        {/* Status only, then the two connect rows (Jay, 2026-10-12).
            Navigation lives in the top group. The ChatGPT connect row
            left the sidebar: it stays in Settings → Connected. */}
        <ProjectRepositoryDisconnectedAlert projectId={projectId} />
        <SidebarBalanceWarning accountId={accountId} />
        <DesktopUpdateRow />
        {chat ? null : (
          <ProjectSidebarConnectRows
            projectId={projectId}
            accountId={accountId}
            chrome={chrome}
            onOpenMcp={onOpenMcp}
            onOpenComputer={onOpenComputer}
            onOpenDownloadApp={onOpenDownloadApp}
          />
        )}
        {/* Beside the icon rail the panel has no bottom bar: its icons end the rows. */}
        {rail ? (
          <SidebarMenuItem data-row-wrapper="" className="flex justify-end gap-0.5 py-1 empty:hidden">
            <WorkspaceAlerts projectId={projectId} />
          </SidebarMenuItem>
        ) : null}
      </SidebarMenu>
    </SidebarGroup>
  );
});

/** What waits on the viewer, under the Agents: the open Agent's items, or every Agent's with none open. */
function AgentsNeedYou({ projectId }: { projectId: string }) {
  const botId = botIdFromPath(projectId, useUiPathname());
  return (
    // Its own scroller of at most half the column, so a long Agent list never pushes it out of view.
    <SidebarGroup className="max-h-1/2 shrink-0 gap-2 overflow-y-auto pt-2 pb-0 [scrollbar-width:none] empty:hidden">
      <NeedsYouSection key={botId ?? ''} projectId={projectId} botId={botId} />
    </SidebarGroup>
  );
}

interface ProjectSidebarShellProps {
  projectId: string;
  menu?: ReactNode;
  help?: ReactNode;
  onOpenSearch?: () => void;
  onOpenDownloadApp?: () => void;
  chrome: boolean;
  accountId: string | undefined;
  onOpenMcp: () => void;
  onOpenComputer: () => void;
}

export function ProjectSidebar({
  projectId,
  menu,
  help,
  onOpenSearch,
  onOpenDownloadApp,
  settingsHost,
}: {
  projectId: string;
  /**
   * Which host pages Workspace settings lists (apps/web: the account panes).
   * With the icon rail, the sidebar computes the Customize list itself from
   * it, so hovering Customize on any page shows real rows.
   */
  settingsHost?: WorkspaceSettingsRailHost;
  /**
   * The footer's help control (apps/web passes `HelpMenu`: docs, support,
   * shortcuts, status, what's new). Without it, the sidebar has no footer.
   */
  help?: ReactNode;
  /**
   * Opens the host's download surface. Without it, the promo cards have no desktop or phone app slide.
   */
  onOpenDownloadApp?: () => void;
  /**
   * Opens the host's search (apps/web: its command palette). Without it, the
   * header has no Search button.
   */
  onOpenSearch?: () => void;
  /**
   * The header's first control: who is signed in, the workspace, account
   * actions (apps/web passes `WorkspaceSwitcher`). Without it, the header
   * shows only the sidebar's own buttons.
   */
  menu?: ReactNode;
}) {
  const isMobile = useIsMobile();
  const railFlag = useFeatureFlag(projectId, 'sidebar_rail').enabled;
  const agentRailFlag = useFeatureFlag(projectId, 'agent_rail').enabled;
  const agentRail = !isMobile && agentRailFlag;
  const railed = !isMobile && (railFlag || agentRail);
  const accountId = useBillingAccountId();
  const chrome = useFeatureFlag(projectId, 'chrome').enabled;

  // Mounted outside <Sidebar>: the mobile sheet unmounts its content on close.
  const [computerConnectOpen, setComputerConnectOpen] = useState(false);
  const [connectMcpOpen, setConnectMcpOpen] = useState(false);
  const computerConnectMounted = useMountAfterOpen(computerConnectOpen);
  const connectMcpMounted = useMountAfterOpen(connectMcpOpen);
  const openComputerConnect = useCallback(() => setComputerConnectOpen(true), []);
  const openConnectMcp = useCallback(() => setConnectMcpOpen(true), []);
  // The tips inside a session open the same three.
  const offerSetup = usePromoStore((state) => state.offerSetup);
  useEffect(() => {
    offerSetup((id) => ({ mcp: openConnectMcp, computer: openComputerConnect, chrome: openChromeSettings })[id]());
    return () => offerSetup(null);
  }, [offerSetup, openConnectMcp, openComputerConnect]);

  return (
    // The New agent modal mounts beside <Sidebar>, outside the mobile sheet.
    <NewAgentModalProvider projectId={projectId}>
      {/* The sidebar fills the Customize list itself, on every page and in every
          sidebar mode, so opening Customize draws its rows at once instead of a
          skeleton that only the settings page could end. */}
      {settingsHost ? <WorkspaceSettingsRailPublisher projectId={projectId} host={settingsHost} /> : null}
      {railed ? (
        <RailedProjectSidebar
          projectId={projectId}
          agentRail={agentRail}
          menu={menu}
          help={help}
          onOpenSearch={onOpenSearch}
          onOpenDownloadApp={onOpenDownloadApp}
          chrome={chrome}
          accountId={accountId}
          onOpenMcp={openConnectMcp}
          onOpenComputer={openComputerConnect}
        />
      ) : (
        <StandardProjectSidebar
          projectId={projectId}
          menu={menu}
          help={help}
          onOpenSearch={onOpenSearch}
          onOpenDownloadApp={onOpenDownloadApp}
          chrome={chrome}
          accountId={accountId}
          onOpenMcp={openConnectMcp}
          onOpenComputer={openComputerConnect}
        />
      )}
      <SettingsReturnTracker projectId={projectId} />
      {computerConnectMounted ? (
        <Suspense fallback={null}>
          <ComputerConnectModal
            projectId={projectId}
            open={computerConnectOpen}
            onOpenChange={setComputerConnectOpen}
          />
        </Suspense>
      ) : null}
      {connectMcpMounted ? (
        <Suspense fallback={null}>
          <ConnectMcpModal open={connectMcpOpen} onOpenChange={setConnectMcpOpen} />
        </Suspense>
      ) : null}
    </NewAgentModalProvider>
  );
}

/** Standard sidebar (no icon rail / agent rail): holds zero route hooks so route switches do not re-render the sidebar shell. */
function StandardProjectSidebar({
  projectId,
  menu,
  help,
  onOpenSearch,
  onOpenDownloadApp,
  chrome,
  accountId,
  onOpenMcp,
  onOpenComputer,
}: ProjectSidebarShellProps) {
  const t = useTranslations('sidebar');
  const tCommon = useTranslations('common');
  const tBot = useTranslations('botPage');
  const { state, setOpenMobile, toggleSidebar, peek } = useSidebar();
  const isExpanded = state === 'expanded';
  const isMobile = useIsMobile();
  const desktopShell = useDesktopShell();
  const desktopToolbar = !!desktopShell;
  const sessionsGroupRef = useRef<HTMLDivElement>(null);

  const kortixBotFlag = useFeatureFlag(projectId, 'kortix_v2_ux');
  const kortixBot = kortixBotFlag.enabled === true;
  const chat = chatSidebarLayout({ chat: useFeatureFlag(projectId, 'chat').enabled === true, kortixBot });
  // Sidebar variants on trial (`kortix_v2_ux` only), each a sticky URL toggle.
  // `?sidebar_spaces=1`: Agents · Files · Review tabs. `?agent_switcher=1`: the
  // open Agent top-left, the workspace switcher in the footer. Spaces wins when both are on.
  const spacesParam = useUrlToggle('sidebar_spaces');
  const agentSwitcherParam = useUrlToggle('agent_switcher');
  // The desktop shell ignores both variants: its titlebar header and footer stay as they are.
  const variantsOn = kortixBot && !(desktopToolbar && !isMobile);
  const spaces = variantsOn && spacesParam;
  const agentSwitcher = variantsOn && agentSwitcherParam && !spaces;
  // Agent-centric: the sidebar is the Agents. The workspace's pages and its sessions are in the
  // workspace menu (⌘J still opens a new session), so a host with no menu keeps the rows here.
  const agentsOnly = kortixBot && !spaces && !!menu;
  // Then the header is the logo and New agent; the workspace switcher and search are in the footer.
  const agentsHeader = agentsOnly && !(desktopToolbar && !isMobile);
  const menuInFooter = (spaces || agentSwitcher || agentsHeader) && !!menu;
  const homeHref = uiRoutes().bots?.(projectId) ?? null;

  const handleDrilledNavigate = useCallback(() => {
    if (isMobile) setOpenMobile(false);
  }, [isMobile, setOpenMobile]);
  // One settings page: the gear, last in the footer, opens it, and
  // the Customize row is gone.
  const gear = <SidebarSettingsButton projectId={projectId} onNavigate={handleDrilledNavigate} />;

  const handleOpenSearch = useCallback(() => {
    if (isMobile) setOpenMobile(false);
    onOpenSearch?.();
  }, [isMobile, setOpenMobile, onOpenSearch]);
  const search = onOpenSearch ? (
    <Hint
      side="top"
      label={
        <span className="flex items-center gap-1.5">
          {t('search')}
          <KbdGroup>
            <Kbd>{modSymbol}</Kbd>
            <Kbd>K</Kbd>
          </KbdGroup>
        </span>
      }
    >
      <Button type="button" aria-label={t('search')} variant="ghost" size="icon" onClick={handleOpenSearch} className="text-muted-foreground hover:text-foreground shrink-0">
        <MagnifyingGlassIcon className="size-4" />
      </Button>
    </Hint>
  ) : null;

  // The sidebar of Agents has no Apps row, so Apps is an icon in the bottom bar, for the people the row is for.
  const appsHref = useAppsRowVisible(projectId) ? uiRoutes().apps(projectId) : null;
  const apps =
    agentsOnly && appsHref ? <SidebarAppsButton projectId={projectId} href={appsHref} onNavigate={handleDrilledNavigate} /> : null;

  // The sidebar of Agents has no Artifacts row either: its icon stands in the bottom bar where search was.
  // Search is ⌘K and a row of the workspace menu. A workspace without artifacts keeps the search icon.
  const artifactsHref = useArtifactsRowVisible(projectId) ? uiRoutes().artifacts(projectId) : null;
  const searchOrArtifacts =
    agentsOnly && artifactsHref ? <SidebarArtifactsButton projectId={projectId} href={artifactsHref} onNavigate={handleDrilledNavigate} /> : search;

  // The sidebar of Agents has no Review row, so Review is an icon in the bottom bar.
  // On the Review page the review list stands where the Agents do. The Agents button brings them back over it,
  // with the open review left as it is; Review, or a second click, shows the list again.
  const onReviewPage = useOnReviewPage(projectId);
  const [agentsOverReview, setAgentsOverReview] = useState(false);
  if (agentsOverReview && !onReviewPage) setAgentsOverReview(false);
  const reviewListHidden = onReviewPage && agentsOverReview;
  const review = agentsOnly ? (
    <>
      {onReviewPage && !isMobile ? (
        <Hint side="top" label={t('iconRail.bot')}>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={t('iconRail.bot')}
            aria-pressed={agentsOverReview}
            onClick={() => setAgentsOverReview((shown) => !shown)}
            className={cn('shrink-0', agentsOverReview ? 'text-foreground' : 'text-muted-foreground hover:text-foreground')}
          >
            <AgentIcon />
          </Button>
        </Hint>
      ) : null}
      <SidebarReviewButton
        projectId={projectId}
        onNavigate={handleDrilledNavigate}
        onShowList={reviewListHidden ? () => setAgentsOverReview(false) : undefined}
      />
    </>
  ) : null;

  // What needs a fix: one icon before the gear.
  const alerts = <WorkspaceAlerts projectId={projectId} />;

  // The workspace switcher in the footer keeps its avatar and caret (`basis-16`): in a sidebar
  // dragged too narrow for both, the icons wrap to a second row instead of covering it.
  const footerMenu = menu ? (
    <div className="min-w-0 grow basis-16">
      <div className="w-fit max-w-full">{menu}</div>
    </div>
  ) : null;

  const newSession = useNewProjectSession(projectId);
  const creatingSession = useIsCreatingProjectSession(projectId);
  const handleNewSession = useCallback(() => {
    newSession();
    if (isMobile) setOpenMobile(false);
  }, [newSession, isMobile, setOpenMobile]);
  const handleNewSessionClick = useCallback(() => {
    if (isMobile) setOpenMobile(false);
  }, [isMobile, setOpenMobile]);

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.shiftKey &&
        !event.altKey &&
        (event.key === 'j' || event.key === 'J')
      ) {
        event.preventDefault();
        handleNewSession();
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [handleNewSession]);

  const newSessionRowBody = (
    <>
      <span className="shrink-0">
        {creatingSession ? <Loading className="size-4" /> : <NavigationArrowIcon className="rotate-90" />}
      </span>
      <span>{t('newSession')}</span>
      {!isMobile && (
        <KbdGroup className="absolute top-1/2 right-2 -translate-y-1/2 opacity-0 group-hover/menu-button:opacity-100 group-focus-visible/menu-button:opacity-100">
          <Kbd>{modSymbol}</Kbd>
          <Kbd>J</Kbd>
        </KbdGroup>
      )}
    </>
  );

  return (
    <Sidebar
      collapsible="offcanvas"
      variant="inset"
      className="[scrollbar-width:'none'] [-ms-overflow-style:'none'] [&::-webkit-scrollbar]:hidden"
    >
      <SidebarHeader
        className={cn(
          'kx-project-sidebar-header space-y-2 pr-3',
          desktopToolbar && !isMobile && 'pb-0',
          // The page header's height, with the detail panel's border, so the bars across the window share one line.
          agentsHeader && 'min-h-11 justify-center border-b py-0',
        )}
        data-peek={peek ? '' : undefined}
      >
        {/* The desktop shell ignores the sidebar variants (Spaces, agent switcher): its header and footer stay as they are. */}
        {desktopToolbar && !isMobile ? (
          peek ? null : (
            <div className="kx-titlebar-row kx-titlebar-band-height kx-project-sidebar-titlebar kx-project-sidebar-toolbar -mr-2.5 flex w-[calc(100%+0.625rem)] items-center justify-end">
              <DesktopWindowNav
                toggleLabel={t('collapse')}
                toggleHint={
                  <span className="flex items-center gap-1.5">
                    {t('collapse')}
                    <KbdGroup>
                      <Kbd>{modSymbol}</Kbd>
                      <Kbd>B</Kbd>
                    </KbdGroup>
                  </span>
                }
                onToggle={toggleSidebar}
              />
            </div>
          )
        ) : (
          <div
            className={cn(
              'flex w-full items-center gap-1',
              !peek && 'kx-titlebar-row kx-titlebar-band-height kx-project-sidebar-titlebar',
            )}
          >
            <SidebarHeaderStart projectId={projectId} onNavigate={handleDrilledNavigate}>
              {spaces ? (
                onOpenSearch ? (
                  <SidebarMenu className="min-w-0 flex-1">
                    <SidebarMenuItem>
                      <SidebarMenuButton
                        type="button"
                        onClick={handleOpenSearch}
                        // The content's row inset (`SidebarContent`), so the glyph sits on the rows' icon lane.
                        className="group/menu-button text-muted-foreground hover:text-sidebar-foreground relative pr-2 pl-2"
                      >
                        <MagnifyingGlassIcon />
                        <span className="truncate">{t('search')}</span>
                        {!isMobile && (
                          <KbdGroup className="ml-auto">
                            <Kbd>{modSymbol}</Kbd>
                            <Kbd>K</Kbd>
                          </KbdGroup>
                        )}
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                  </SidebarMenu>
                ) : null
              ) : agentSwitcher ? (
                <div className="min-w-0">
                  <AgentSwitcher projectId={projectId} />
                </div>
              ) : agentsHeader && homeHref ? (
                <Link
                  href={homeHref}
                  prefetch
                  onClick={handleDrilledNavigate}
                  // The rows' inset, so the logo stands on the avatars' line.
                  className="focus-visible:ring-ring hit-area-2 ml-2 flex shrink-0 rounded-md outline-none focus-visible:ring-2"
                  aria-label={tBot('sidebar.allBots')}
                >
                  <KortixLogo size={14} />
                </Link>
              ) : menu ? (
                <div className="min-w-0">{menu}</div>
              ) : null}
            </SidebarHeaderStart>
            <div className="relative ml-auto flex shrink-0 items-center gap-0.5">
              <HiddenInSettings>
                {agentsHeader ? <NewAgentButton projectId={projectId} /> : onOpenSearch && !spaces && (
                  <Hint
                    side="bottom"
                    label={
                      <span className="flex items-center gap-1.5">
                        {t('search')}
                        {!isMobile && (
                          <KbdGroup>
                            <Kbd>{modSymbol}</Kbd>
                            <Kbd>K</Kbd>
                          </KbdGroup>
                        )}
                      </span>
                    }
                  >
                    <Button
                      type="button"
                      aria-label={t('search')}
                      variant="ghost"
                      size="icon"
                      onClick={handleOpenSearch}
                      className="shrink-0 hit-area-y-3"
                    >
                      <MagnifyingGlassIcon className="size-4" />
                    </Button>
                  </Hint>
                )}
              </HiddenInSettings>
              {isMobile && (
                <Button
                  type="button"
                  aria-label={tCommon('close')}
                  variant="ghost"
                  size="icon"
                  onClick={() => setOpenMobile(false)}
                  className="shrink-0 hit-area-y-3"
                >
                  <Close />
                </Button>
              )}
              {!isMobile && !peek && (
                <Hint
                  side="bottom"
                  label={
                    <span className="flex items-center gap-1.5">
                      {isExpanded ? t('collapse') : t('pin')}
                      <KbdGroup>
                        <Kbd>{modSymbol}</Kbd>
                        <Kbd>B</Kbd>
                      </KbdGroup>
                    </span>
                  }
                >
                  <Button
                    type="button"
                    aria-label={isExpanded ? t('collapse') : t('pin')}
                    variant="ghost"
                    size="icon"
                    onClick={toggleSidebar}
                    className="shrink-0"
                  >
                    <PanelLeft className="cn-rtl-flip" />
                  </Button>
                </Hint>
              )}
            </div>
          </div>
        )}
      </SidebarHeader>
      <SidebarContent className="relative min-h-0 flex-1 [scrollbar-width:'none'] overflow-hidden [-ms-overflow-style:'none'] [&::-webkit-scrollbar]:hidden [&_[data-sidebar=menu-button]]:pl-2 [&_[data-sidebar=menu-button]]:pr-2">
        {/* The desktop shell's header holds only the window controls, so Back stays on top of the settings nav there. */}
        <SidebarDrill projectId={projectId} onNavigate={handleDrilledNavigate} hideBack={!desktopToolbar || isMobile}>
          <SidebarGroup className="py-0">
            <SidebarMenu>
              {chat || kortixBotFlag.isLoading || agentsOnly ? null : (
                <SidebarMenuItem>
                  {creatingSession ? (
                    <SidebarMenuButton
                      disabled
                      aria-busy
                      className="group/menu-button text-sidebar-foreground relative"
                    >
                      {newSessionRowBody}
                    </SidebarMenuButton>
                  ) : (
                    <SidebarMenuButton
                      asChild
                      className="group/menu-button text-sidebar-foreground relative"
                    >
                      {/* New session names the composer (`?new=1`), so the link opens it from any workspace page. */}
                      <Link href={newSessionHref(projectId)} prefetch onClick={handleNewSessionClick}>
                        {newSessionRowBody}
                      </Link>
                    </SidebarMenuButton>
                  )}
                </SidebarMenuItem>
              )}

              {chat || kortixBotFlag.isLoading || spaces || agentsOnly ? null : kortixBot ? (
                <ProjectBotNavItems projectId={projectId} />
              ) : (
                <ProjectNavItems projectId={projectId} />
              )}
            </SidebarMenu>
          </SidebarGroup>

          {spaces ? <SidebarSpaces projectId={projectId} /> : null}

          <ReviewPageSidebar projectId={projectId} backHref={homeHref} enabled={agentsOnly && !isMobile} agents={agentsOverReview}>
          {kortixBot && !spaces ? (
            // Many Agents scroll in their own block: the session list below keeps at least 40% of the column.
            <SidebarGroup className={cn('flex-col py-0 pt-0.5', agentsOnly ? 'min-h-0' : 'max-h-3/5 shrink-0')}>
              <FadedScrollArea rootClassName="h-auto min-h-0" fadeSize="8" fadeMode="mask">
                <SidebarMenu className="gap-0.5">
                  <ProjectBotsNavItem projectId={projectId} limit={agentsOnly ? ALL_SIDEBAR_BOTS : undefined} filter={agentsOnly} add={agentsOnly && !agentsHeader} />
                </SidebarMenu>
              </FadedScrollArea>
            </SidebarGroup>
          ) : null}

          {agentsOnly ? <AgentsNeedYou projectId={projectId} /> : null}
          </ReviewPageSidebar>

          {spaces || agentsOnly ? null : (
            <SidebarGroup className="min-h-0 flex-1 flex-col py-0" ref={sessionsGroupRef}>
              {chat ? (
                <>
                  <div className="min-h-0 flex-1">
                    <ProjectSpacesNav projectId={projectId} review />
                  </div>
                  <SidebarMoreGroup
                    projectId={projectId}
                    footer={
                      <SidebarMenu className="gap-1">
                        <ProjectSidebarConnectRows
                          projectId={projectId}
                          accountId={accountId}
                          chrome={chrome}
                          onOpenMcp={onOpenMcp}
                          onOpenComputer={onOpenComputer}
                          onOpenDownloadApp={onOpenDownloadApp}
                        />
                      </SidebarMenu>
                    }
                  />
                </>
              ) : kortixBotFlag.isLoading ? null : (
                // Always the last block: with `kortix_v2_ux` on it follows the Agents.
                <ProjectSessionList projectId={projectId} />
              )}
            </SidebarGroup>
          )}

          <ProjectSidebarFooter
            projectId={projectId}
            accountId={accountId}
            chat={chat}
            chrome={chrome}
            onOpenMcp={onOpenMcp}
            onOpenComputer={onOpenComputer}
            onOpenDownloadApp={onOpenDownloadApp}
          />
        </SidebarDrill>
      </SidebarContent>

      {desktopToolbar && !isMobile && (menu || help) ? (
        <SidebarFooter className="flex-row flex-wrap items-center gap-1 pt-0">
          {footerMenu}
          <div className="ml-auto flex shrink-0 items-center gap-0.5">
            {review}
            {apps}
            {searchOrArtifacts}
            {help}
            {alerts}
            {gear}
          </div>
        </SidebarFooter>
      ) : menuInFooter ? (
        // The agent switcher, Spaces or the Agents: the workspace switcher is here, then Review, Apps, Artifacts, Help and the gear.
        <SidebarFooter className="flex-row flex-wrap items-center gap-1 pt-0">
          {footerMenu}
          {help || gear ? (
            <div className="ml-auto flex shrink-0 items-center gap-0.5">
              {review}
              {apps}
              {agentsHeader ? searchOrArtifacts : null}
              {help}
              {alerts}
              {gear}
            </div>
          ) : null}
        </SidebarFooter>
      ) : help || gear ? (
        <SidebarFooter className="flex-row gap-0.5 pt-0 pl-2.5">
          {help}
          <div className="mr-1 ml-auto flex gap-0.5">
            {alerts}
            {gear}
          </div>
        </SidebarFooter>
      ) : null}

      <SidebarRail aria-label={t('resize')} title={t('resizeHelp')} />
    </Sidebar>
  );
}

/** Railed sidebar (`sidebar_rail` or `agent_rail`, desktop only): route hooks live here so the default sidebar skips them. */
function RailedProjectSidebar({
  projectId,
  agentRail,
  menu,
  help,
  onOpenSearch,
  onOpenDownloadApp,
  chrome,
  accountId,
  onOpenMcp,
  onOpenComputer,
}: ProjectSidebarShellProps & { agentRail: boolean }) {
  const t = useTranslations('sidebar');
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const tArtifacts = useTranslations('artifacts');
  const { state, peek, setPagePanel, setPageTools } = useSidebar();
  const isExpanded = state === 'expanded';
  const pathname = useUiPathname();
  const sessionsGroupRef = useRef<HTMLDivElement>(null);
  const railPlace = useRailPlace(projectId);
  const [peekPlace, setPeekPlace] = useState<RailPlace | null>(null);
  const settingsOpen = isWorkspaceSettingsPath(pathname);
  const [peekSection, setPeekSection] = useState<'review' | 'home' | 'spaces' | 'customize' | RailPanelPage>('home');
  const preview = useRailPreview(isExpanded);
  const peeking = isExpanded ? preview.on : peek;
  const peekOverride = peeking ? peekSection === 'customize' : undefined;
  const showingSettings = peekOverride ?? settingsOpen;
  const groupsOn = useFeatureFlag(projectId, 'session_groups').enabled;
  const spacesHref = groupsOn ? (uiRoutes().sessionSpaces?.(projectId) ?? null) : null;
  const spacesOpen = !!spacesHref && !!pathname && (pathname === spacesHref || pathname.startsWith(`${spacesHref}/`));
  const showingSpaces = !showingSettings && (peeking ? peekSection === 'spaces' : spacesOpen);
  const reviewPath = reviewHref(projectId)?.split('?')[0];
  const kortixBotFlag = useFeatureFlag(projectId, 'kortix_v2_ux');
  const kortixBot = kortixBotFlag.enabled === true;
  // Beside the icon rail (`sidebar_rail`), the sidebar holds the Review list on the Review page, never the sessions.
  const onReview = !agentRail && !!reviewPath && pathname === reviewPath;
  const { standaloneGoalsEnabled } = useUiHostConfig();
  const activePage: RailPanelPage | 'review' | null =
    !showingSettings && !showingSpaces
      ? onReview && (!peeking || peekSection === 'review')
        ? 'review'
        : peeking
        ? isRailPanelPage(peekSection) ? peekSection : null
        : railPanelPageOf(projectId, pathname)
      : null;
  const showingPage = activePage === 'goals' && !standaloneGoalsEnabled ? null : activePage;
  const pageLabel =
    showingPage === 'review' ? t('review') : showingPage === 'bots'
      ? t('iconRail.bot')
      : showingPage === 'apps'
        ? tI18nComplete.raw('text89dd748442c1')
        : showingPage === 'artifacts'
          ? tArtifacts('title')
        : showingPage === 'goals'
          ? t('goals')
          : '';
  const [newSpaceOpen, setNewSpaceOpen] = useState(false);
  const newSpaceMounted = useMountAfterOpen(newSpaceOpen);
  const [chatTab, setChatTab] = useState<'chat' | 'sessions'>('chat');
  const reviewAccess = useCapabilityAccess(projectId);
  const reviewPage = reviewHref(projectId);
  const reviewLink =
    reviewPage && reviewAccess.settled && reviewAccess.tabs.includes('review')
      ? { href: reviewPage, active: !!pathname?.startsWith(reviewPage.split('?')[0]!) }
      : null;
  const [sessionsFilterSlot, setSessionsFilterSlot] = useState<HTMLDivElement | null>(null);
  const router = useUiRouter();
  const openAgentComposer = useAgentComposer(projectId);
  const shownPlace = agentRail && peek && !isExpanded && peekPlace ? peekPlace : railPlace.place;
  const { choose: choosePlace } = railPlace;
  const chat = chatSidebarLayout({ chat: useFeatureFlag(projectId, 'chat').enabled === true, kortixBot });
  const newSessionWith = useCallback(
    (name: string) => {
      openAgentComposer(name);
      router.push(newSessionHref(projectId));
    },
    [openAgentComposer, router, projectId],
  );
  const pickPlace = useCallback(
    (next: RailPlace) => {
      choosePlace(next);
      setPeekPlace(null);
      if (next.kind !== 'agent') return;
      const botHref = kortixBot ? uiRoutes().bots?.(projectId, botIdForAgentChat(next.name) ?? next.name) : null;
      if (botHref) router.push(botHref);
      else newSessionWith(next.name);
    },
    [choosePlace, kortixBot, router, projectId, newSessionWith],
  );
  const onHome = !!pathname && pathname.replace(/\/$/, '').endsWith(`/workspaces/${projectId}`);
  const homeAgent = agentRail && onHome && railPlace.place.kind === 'agent' ? railPlace.place.name : null;
  useEffect(() => {
    if (homeAgent) openAgentComposer(homeAgent);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per agent shown on the home, not per render
  }, [homeAgent]);
  const tGroups = useTranslations('sidebar.sessionGroups');
  const handleDrilledNavigate = useCallback(() => {}, []);

  const newSession = useNewProjectSession(projectId);
  const creatingSession = useIsCreatingProjectSession(projectId);
  const handleNewSession = useCallback(() => {
    newSession();
  }, [newSession]);
  const handleOpenSearch = useCallback(() => {
    onOpenSearch?.();
  }, [onOpenSearch]);

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.shiftKey &&
        !event.altKey &&
        (event.key === 'j' || event.key === 'J')
      ) {
        event.preventDefault();
        handleNewSession();
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [handleNewSession]);

  const newSessionRowBody = (
    <>
      <span className="shrink-0">
        {creatingSession ? <Loading className="size-4" /> : <NavigationArrowIcon className="rotate-90" />}
      </span>
      <span>{t('newSession')}</span>
      <KbdGroup className="absolute top-1/2 right-2 -translate-y-1/2 opacity-0 group-hover/menu-button:opacity-100 group-focus-visible/menu-button:opacity-100">
        <Kbd>{modSymbol}</Kbd>
        <Kbd>J</Kbd>
      </KbdGroup>
    </>
  );

  return (
    <>
      <Sidebar
        collapsible="offcanvas"
        variant="inset"
        rail={
          agentRail ? (
            <AgentRail
              projectId={projectId}
              place={railPlace.place}
              onPick={pickPlace}
              onNewSession={kortixBot ? newSessionWith : undefined}
              onPeek={setPeekPlace}
              onOpenSearch={onOpenSearch ? handleOpenSearch : undefined}
              help={help}
              workspace={menu}
            />
          ) : (
            <ProjectRail
              projectId={projectId}
              onOpenSearch={onOpenSearch ? handleOpenSearch : undefined}
              help={help}
              settingsOpen={settingsOpen}
              onPeek={setPeekSection}
              onPreviewEnter={preview.enter}
              onPreviewLeave={preview.leave}
            />
          )
        }
        className="[scrollbar-width:'none'] [-ms-overflow-style:'none'] [&::-webkit-scrollbar]:hidden"
        {...(isExpanded ? { onPointerEnter: preview.keep, onPointerLeave: preview.leave } : {})}
      >
        {/* No `data-peek`: with a rail the hover panel is the docked box (flush, full height,
            sidebar-panel.tsx), so its header takes the window-control band like the docked one. */}
        <SidebarHeader
          className={cn(
            'kx-project-sidebar-header space-y-2 pr-3',
            // Settings: the header has no title (its search leads the panel), so on the
            // web it, padding included, would be an empty band above the search. The
            // desktop shell keeps it: there it is the titlebar band under the window controls.
            showingSettings &&
              !agentRail &&
              '[html:not([data-desktop-platform=macos]):not([data-desktop-titlebar=overlay])_&]:hidden',
          )}
        >
          <div
            className={cn(
              // `min-h-8`: the row is as tall as the rail's mark whatever it holds.
              'kx-titlebar-row kx-titlebar-band-height kx-project-sidebar-titlebar relative flex min-h-8 w-full items-center gap-1 px-2',
            )}
          >
            {agentRail ? (
              <>
                <PlaceTitle projectId={projectId} place={shownPlace} />
                {shownPlace.kind === 'agent' ? (
                  <div ref={setSessionsFilterSlot} className="-mr-1.75 flex shrink-0 items-center" />
                ) : null}
              </>
            ) : chat && !showingSettings && !showingSpaces && !showingPage ? (
              <Tabs value={chatTab} onValueChange={(value) => setChatTab(value as 'chat' | 'sessions')} className="min-w-0 flex-1">
                <TabsList variant="secondary" size="sm" className="-ml-2.5">
                  <TabsTrigger value="chat" className="w-fit flex-none px-2.5">
                    {t('spaces.chat')}
                  </TabsTrigger>
                  <TabsTrigger value="sessions" className="w-fit flex-none px-2.5">
                    {t('sessions')}
                  </TabsTrigger>
                </TabsList>
              </Tabs>
            ) : (
              <span className={cn('text-foreground truncate text-sm font-medium', showingPage === 'review' ? 'shrink-0' : 'min-w-0 flex-1')}>
                {/* Customize: no title, its search field leads the panel. */}
                {showingSettings ? null : showingSpaces ? tGroups('heading') : showingPage ? pageLabel : t('sessions')}
              </span>
            )}
            {agentRail || showingSettings ? null : showingPage === 'review' ? (
              <div ref={setPageTools} className="-mr-1.75 flex min-w-0 flex-1 items-center gap-1" />
            ) : showingPage ? (
              <RailPageActions projectId={projectId} page={showingPage} label={pageLabel} />
            ) : showingSpaces ? (
              <div className="-mr-1.75 flex shrink-0 items-center gap-0.5">
                {spacesHref ? (
                  <Hint label={tGroups('allSpaces')} side="bottom">
                    <Button asChild variant="ghost" size="icon" className="text-muted-foreground hover:text-foreground">
                      <Link href={spacesHref} prefetch aria-label={tGroups('allSpaces')}>
                        <ArrowUpRightIcon className="cn-rtl-flip size-4" />
                      </Link>
                    </Button>
                  </Hint>
                ) : null}
                <Hint label={tGroups('newGroup')} side="bottom">
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    aria-label={tGroups('newGroup')}
                    onClick={() => setNewSpaceOpen(true)}
                    className="text-muted-foreground hover:text-foreground"
                  >
                    <PlusIcon className="size-4" />
                  </Button>
                </Hint>
              </div>
            ) : chat && chatTab === 'chat' ? (
              reviewLink ? (
                <Hint label={t('spaces.review')} side="bottom">
                  <Button
                    asChild
                    variant="ghost"
                    size="icon"
                    className={cn(
                      'text-muted-foreground hover:text-foreground -mr-1.75',
                      reviewLink.active && 'bg-sidebar-accent text-foreground',
                    )}
                  >
                    <Link
                      href={reviewLink.href}
                      prefetch
                      aria-label={t('spaces.review')}
                      aria-current={reviewLink.active ? 'page' : undefined}
                    >
                      <GitPullRequestIcon className="size-4" />
                    </Link>
                  </Button>
                </Hint>
              ) : null
            ) : (
              <div ref={setSessionsFilterSlot} className="-mr-1.75 flex shrink-0 items-center" />
            )}
          </div>
        </SidebarHeader>
        <SidebarContent className="relative min-h-0 flex-1 [scrollbar-width:'none'] overflow-hidden [-ms-overflow-style:'none'] [&::-webkit-scrollbar]:hidden [&_[data-sidebar=menu-button]]:pl-2 [&_[data-sidebar=menu-button]]:pr-2">
          <SidebarDrill
            projectId={projectId}
            onNavigate={handleDrilledNavigate}
            hideBack
            drilledOverride={agentRail ? shownPlace.kind === 'project' : peekOverride}
            instant
          >
            {agentRail ? (
              shownPlace.kind === 'agent' ? (
                <AgentPlacePanel
                  projectId={projectId}
                  agentName={shownPlace.name}
                  filterSlot={sessionsFilterSlot}
                  onNavigate={handleDrilledNavigate}
                />
              ) : null
            ) : (
              <>
                {/*
                  The rail grid: every panel's first row starts right under the header, on the rail's Home
                  line. The New session group mounts only with its row: empty, it would add the content gap.
                */}
                {chat || showingSpaces || showingPage ? null : (
                <SidebarGroup className="py-0">
                  <SidebarMenu>
                    {chat || showingSpaces || showingPage ? null : (
                      <SidebarMenuItem>
                        {creatingSession ? (
                          <SidebarMenuButton
                            disabled
                            aria-busy
                            className="group/menu-button text-sidebar-foreground relative"
                          >
                            {newSessionRowBody}
                          </SidebarMenuButton>
                        ) : (
                          <SidebarMenuButton
                            asChild
                            className="group/menu-button text-sidebar-foreground relative"
                          >
                            <Link href={newSessionHref(projectId)} prefetch>
                              {newSessionRowBody}
                            </Link>
                          </SidebarMenuButton>
                        )}
                      </SidebarMenuItem>
                    )}
                  </SidebarMenu>
                </SidebarGroup>
                )}

                <SidebarGroup className="min-h-0 flex-1 flex-col py-0" ref={sessionsGroupRef}>
                  {onReview ? (
                    <div ref={setPagePanel} className={cn('-mx-2 min-h-0 flex-1 flex-col', showingPage === 'review' ? 'flex' : 'hidden')} />
                  ) : null}
                  {showingPage === 'review' ? null : showingPage ? (
                    <RailPagePanel projectId={projectId} page={showingPage} />
                  ) : chat ? (
                    chatTab === 'sessions' ? (
                      <ProjectSessionList projectId={projectId} hideSpaces filterSlot={sessionsFilterSlot} />
                    ) : (
                      <div className="min-h-0 flex-1">
                        <ProjectSpacesNav projectId={projectId} review={false} />
                      </div>
                    )
                  ) : (
                    <ProjectSessionList
                      projectId={projectId}
                      hideSpaces={!showingSpaces}
                      spacesOnly={showingSpaces}
                      filterSlot={sessionsFilterSlot}
                    />
                  )}
                </SidebarGroup>
              </>
            )}

            <ProjectSidebarFooter
              rail
              projectId={projectId}
              accountId={accountId}
              chat={chat}
              chrome={chrome}
              onOpenMcp={onOpenMcp}
              onOpenComputer={onOpenComputer}
              onOpenDownloadApp={onOpenDownloadApp}
            />
          </SidebarDrill>
        </SidebarContent>

        {/* `pl-3`: the workspace tile's centre on the list icons' line above it (its row is `px-1`). */}
        {menu && !agentRail ? <SidebarFooter className="pt-0 [&_[data-sidebar=menu-button]]:pl-3">{menu}</SidebarFooter> : null}

        <SidebarRail aria-label={t('resize')} title={t('resizeHelp')} />
      </Sidebar>
      {newSpaceMounted ? (
        <Suspense fallback={null}>
          <SpaceFormModal
            projectId={projectId}
            space={null}
            open={newSpaceOpen}
            onOpenChange={setNewSpaceOpen}
            onSaved={(space) => {
              const href = uiRoutes().sessionSpace?.(projectId, space.group_id);
              if (href) router.push(href);
            }}
          />
        </Suspense>
      ) : null}
    </>
  );
}

/**
 * Docked open, with the rail: a hover on a rail item shows that item's list in
 * the panel. The same hover intent as the collapsed peek: 100 ms to show, so
 * a pointer crossing the rail does not flash lists, and 250 ms to go back to
 * the route's list after the pointer leaves the rail and the panel. While a
 * menu opened from the list is up (it portals outside the panel), the list
 * stays, so the menu's row does not unmount under the pointer.
 */
function useRailPreview(active: boolean) {
  const [on, setOn] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clear = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  }, []);
  useEffect(() => clear, [clear]);
  useEffect(() => {
    if (active) return;
    clear();
    setOn(false);
  }, [active, clear]);

  const enter = useCallback(() => {
    clear();
    if (on) return;
    timer.current = setTimeout(() => setOn(true), SIDEBAR_PEEK_OPEN_DELAY_MS);
  }, [clear, on]);
  const leave = useCallback(() => {
    clear();
    const end = () => {
      timer.current = null;
      if (document.querySelector('[role="menu"]')) {
        timer.current = setTimeout(end, SIDEBAR_PEEK_CLOSE_DELAY_MS);
        return;
      }
      setOn(false);
    };
    timer.current = setTimeout(end, SIDEBAR_PEEK_CLOSE_DELAY_MS);
  }, [clear]);
  // Entering the panel keeps a preview that is up; it never starts one.
  const keep = useCallback(() => {
    if (on) clear();
  }, [clear, on]);

  return { on: active && on, enter, leave, keep };
}
