/**
 * SessionActionsSheet — the shared "session ···" sheet: Rename, Share, Pin,
 * Archive, Restart sandbox, Stop (running only), and Delete for one session.
 *
 * Extracted from the Sessions page's long-press sheet (COR-140 Task 5) so the
 * thread header's `···` (`ProjectHeaderActions`, via `SessionPage`) and the
 * project drawer's session-row long-press open the exact same sheet, instead
 * of three copies of the same logic.
 *
 * Layout (board 11b): the `KortixBottomSheetModal` title row, titled with
 * the session, close at the far left (Back while Rename or Share shows); one untitled
 * group of Rename · Share (everyone: a member who may not change access reads
 * who has it and still gets Copy link / Share…, web's Share button) · Pin or
 * Unpin · Archive or Unarchive · Restart sandbox · Stop (running only, both
 * need `can_manage_lifecycle !== false`);
 * then Delete session alone in its own group, destructive. Rename and Share
 * push in place of the options (`sheet-push`), one sheet for the whole flow.
 * Delete confirms in `PendingConfirmDialog` (native alert on iOS) that opens only after the sheet has
 * closed — never two overlays at once.
 *
 * COR-148 (Jay, 2026-09-24): four rows sit above Rename, in their own
 * untitled group — Open change request · View changes · Files · Compact.
 * Subagents (KRTX-5564) leads that group while the open thread's project
 * session has sub-agents, also with a runtime sub-session of it on screen:
 * the count the thread header's chip used to show. It closes the sheet, then
 * opens the sub-agent list (`onOpenSubAgents`).
 * Files (KRTX-1636) closes the sheet, then opens the project's Files page
 * as a sub-page over the thread (`onOpenFiles`), so back returns to that
 * thread; it shows for the open thread even when the sandbox is asleep. Open change
 * request is web's "Propose changes": shown while the session has changes, it
 * closes the sheet and sends web's prompt to the thread (the agent commits and
 * runs `kortix cr open` into the session's base), queued if the agent works.
 * View changes pushes the
 * session's changed files in place (`SessionChangesList`), and a file pushes
 * its diff (`SessionChangeFileView`); disabled with "No changes" when the
 * runtime reports none. Compact confirms (`useConfirmDialog`) after the sheet
 * has closed, then calls `useSummarizeRuntimeSession`; the thread's compaction divider
 * is the progress, and only a failure toasts (web `compact-modal.tsx`).
 * Disabled while the session works, hidden when the runtime does not serve
 * `session.compact` (pi). View changes and Compact need the live
 * runtime, so they show only for the thread on screen; a drawer long press on
 * another session shows none of the four. Rules:
 * `lib/session/session-actions.ts`.
 *
 * Pin and Archive (KRTX-2418) change only the viewer's own list, so every
 * viewer who can open the session gets them, whatever its lifecycle
 * permission; a row without `pinned_at` (no list state for this caller)
 * shows neither. Each closes the sheet and runs at once: every cached list
 * shows the change (`writeListState`), the server answers, then the lists
 * refetch, so the drawer's Pinned section and the Sessions page's Archived
 * view follow. Archived offers Undo in its toast. A failure puts the rows
 * back and toasts, like Rename.
 *
 * Controlled by an imperative ref (`present(session)`), so a caller needs no
 * state of its own: mount one instance and call `ref.current?.present(session)`
 * from a tap or a long press.
 *
 * The mutations live in `useSessionActions` (owner, 2026-12-08): on iOS the
 * thread's `···` and a row's long press open the system menus instead, which
 * run the same actions, and open this sheet only for its pages —
 * `present(session, 'share')` or `present(session, { page: 'changes' })`.
 * This sheet stays the whole menu on Android and on a binary without the
 * native modules.
 */
import * as React from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { BottomSheetModal } from '@gorhom/bottom-sheet';
import { SheetScrollView } from '@/components/kortix/sheet-parts';
import Animated from 'react-native-reanimated';
import { Platform, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import {
  ArchiveIcon,
  FolderOpenIcon,
  MagnifyingGlassIcon,
  GitDiffIcon,
  GitPullRequestIcon,
  PencilIcon as Pencil,
  PushPinIcon,
  PushPinSlashIcon,
  ArrowCounterClockwiseIcon as RotateCcw,
  ShareNetworkIcon,
  SquareIcon as Square,
  StackIcon,
  TrashIcon as Trash2,
  TreeStructureIcon,
} from '@/lib/icons';

import { PendingConfirmDialog } from '@/components/kortix/pending-confirm-dialog';
import { SettingsGroup, SettingsRow } from '@/components/kortix/settings-list';
import { KortixBottomSheetModal, useCloseThen, useContentSheetBottomInset } from '@/components/kortix/sheet';
import { POP_IN, PUSH_IN, SheetBackButton } from '@/components/kortix/sheet-push';
import { useConfirmDialog } from '@/components/kortix/confirm-dialog';
import { SessionChangeFileView, SessionChangesList } from '@/components/session/SessionChangesView';
import { SessionRenameForm } from '@/components/session/SessionRenameForm';
import { SessionShareForm } from '@/components/session/SessionShareForm';
import { haptics } from '@/lib/haptics';
import { useSessionChanges } from '@/hooks/useSessionChanges';
import { useSessionRuntime } from '@/components/session/SessionRuntime';
import {
  NO_SESSION_ACTIONS_LIVE,
  SESSION_DELETE_MESSAGE,
  CRITICAL_CONFIRM,
  useSessionActionsContext,
  useSessionMenuSnapshot,
  type SessionActions,
} from '@/components/session/use-session-actions';
import {
  isOpenThreadSession,
  sessionActionRows,
  sessionListActions,
  subAgentCountFor,
  type ChangedFile,
  type SessionListAction,
} from '@/lib/session/session-actions';
import { cachedSessionRow } from '@/lib/projects/hooks';
import type { ProjectSession } from '@/lib/projects/projects-client';
import { sessionDisplayStatus, sessionDisplayTitle } from '@/lib/session/session-list';

/** The sheet's view: its actions, or a form pushed over them. */
type SheetView = 'options' | 'rename' | 'share' | 'changes' | 'change-file';
const PUSHED_VIEW_TITLE: Record<Exclude<SheetView, 'options'>, string> = {
  rename: 'Rename session',
  share: 'Share session',
  changes: 'Changes',
  // The pushed file's name replaces this while one shows.
  'change-file': 'Changes',
};
/** The view Back returns to from each pushed view. */
const PARENT_VIEW: Record<Exclude<SheetView, 'options'>, SheetView> = {
  rename: 'options',
  share: 'options',
  changes: 'options',
  'change-file': 'changes',
};
/** What runs once the sheet has closed: a follow-up overlay, never two at once. */
type AfterClose = 'delete' | 'open-cr' | 'compact' | 'find' | 'files' | 'subagents' | 'archive' | 'restart' | 'stop' | null;

/** A view `present` can open straight to, skipping the options. */
export type SessionActionsInitialView = 'rename' | 'share' | 'changes';

export interface SessionActionsSheetRef {
  /**
   * Open the sheet for this session. `initialView: 'rename'` (COR-140),
   * `'share'` (the People sheet's Add people, the iOS menu's Share) or
   * `'changes'` (the iOS menu's View changes) opens straight to that view
   * instead of the options list, so each has exactly one implementation.
   * The string form: Back returns to the options, same as a normal push →
   * Back. `{ page }` (the iOS menus): that page is the sheet's root, so it
   * shows the close button, never Back to the options.
   */
  present: (
    session: ProjectSession,
    initialView?: SessionActionsInitialView | { page: SessionActionsInitialView }
  ) => void;
  /** Dismiss the sheet if currently presented. */
  dismiss: () => void;
}

export interface SessionActionsSheetProps {
  projectId: string;
  /**
   * ProjectScreen's one `useSessionActions` instance, shared with the iOS
   * menus: one delete guard, one undo mutation.
   */
  actions: SessionActions;
  /**
   * The Files row, after the sheet has closed: push the project's Files page
   * over the thread (ProjectScreen, `openSubPage('page:files-nav')`).
   */
  onOpenFiles?: () => void;
  /** The Subagents row, after the sheet has closed: open the sub-agent list. */
  onOpenSubAgents?: () => void;
  /**
   * Android: the open thread's session, whose sheet is built ahead of the tap
   * (`KortixBottomSheetModal`'s `warm`). `null` while no thread is open.
   */
  warmSession?: ProjectSession | null;
}

/** The thread settles first: its first paint never competes with a hidden sheet. */
const WARM_DELAY_MS = 1200;

type InitialViewArg = SessionActionsInitialView | { page: SessionActionsInitialView } | undefined;

interface OpenSheetRequest {
  id: number;
  session: ProjectSession;
  initial: InitialViewArg;
  /** Built ahead of the tap and not opened yet. */
  warm?: boolean;
}

function resolveInitialViews(initial: InitialViewArg): { view: SheetView; root: SheetView } {
  const view = typeof initial === 'string' ? initial : (initial?.page ?? 'options');
  const root = typeof initial === 'object' && initial ? initial.page : 'options';
  return { view, root };
}

/**
 * Heavy open body — mounted ONLY while `menuSession !== null`.
 * Keeping query cache and `useSessionMenuSnapshot` subscriptions inside this
 * gated child ensures a closed sheet pays zero subscriptions or re-renders on
 * session polls, streaming busy flips, or diff updates.
 */
function SessionActionsSheetOpen({
  projectId,
  actions,
  request,
  presentRef,
  dismissRef,
  onClosed,
}: {
  projectId: string;
  actions: SessionActions;
  request: OpenSheetRequest;
  presentRef: React.MutableRefObject<(() => void) | null>;
  dismissRef: React.MutableRefObject<(() => void) | null>;
  onClosed: (
    session: ProjectSession,
    next: Exclude<AfterClose, null> | null,
    compactTarget: { sessionId: string } | null
  ) => void;
}) {
  const { session: menuSession, initial, id: requestId, warm = false } = request;
  const sheetBottomInset = useContentSheetBottomInset();
  const queryClient = useQueryClient();
  const { t } = useTranslation();
  // The mutations, shared with the iOS menus (`actions`). The open
  // thread's runtime state comes from the provider's store
  // (`SessionActionsLiveBridge`): the rows below read it for that thread only.
  const live = useSessionMenuSnapshot(useSessionActionsContext())?.live ?? NO_SESSION_ACTIONS_LIVE;

  // The freshest copy of the session: a caller may have long-pressed a row
  // from a list that has since refetched, and Rename/Share should never
  // seed from a stale title or a stale sharing state. The row comes from
  // whichever cached list holds it (the drawer's sections, the Sessions
  // page, a parent's children), and the sheet re-renders on any list write
  // so a rename shows at once. No query of its own.
  const [, bumpLists] = React.useReducer((n: number) => n + 1, 0);
  React.useEffect(() => {
    // Structural sharing hands back the same data when a refetch changed
    // nothing: that write must not re-render the sheet.
    const seen = new WeakMap<object, unknown>();
    return queryClient.getQueryCache().subscribe((event) => {
      // Data writes only (a fetch result, `setQueryData`). Observer events
      // fire while ProjectScreen and the drawer render, and every poll
      // tick emits several: a bump on those re-rendered this sheet on each
      // and set state during another component's render.
      if (event.type !== 'updated' || event.action.type !== 'success') return;
      if (event.query.queryKey[0] !== 'project-sessions') return;
      const data = event.query.state.data;
      if (seen.has(event.query) && seen.get(event.query) === data) return;
      seen.set(event.query, data);
      bumpLists();
    });
  }, [queryClient]);
  const liveRow = (session: ProjectSession) =>
    cachedSessionRow(queryClient, projectId, session.session_id) ?? session;

  const actionSheetRef = React.useRef<BottomSheetModal>(null);
  const initialViews = resolveInitialViews(initial);
  const [sheetView, setSheetView] = React.useState<SheetView>(initialViews.view);
  // The view the sheet opened on: the options, or a page a native menu
  // opened directly (`present(session, { page })`). Back never leaves it.
  const [rootView, setRootView] = React.useState<SheetView>(initialViews.root);
  // True once the user came back from Rename: only then the options slide in.
  const [returning, setReturning] = React.useState(false);
  // The file pushed over the changes list (View changes → a file).
  const [changeFile, setChangeFile] = React.useState<ChangedFile | null>(null);
  // Delete and Compact confirm in a dialog, and Open change request is its
  // own sheet: each opens only after this sheet has closed (`useCloseThen`,
  // the shared slot — set before the sheet closes, taken when it has).
  const { deferAfterClose, takeAfterClose } = useCloseThen<Exclude<AfterClose, null>>();
  // The session a Compact tap was for, handed up to the outer gate on dismiss.
  const compactTargetRef = React.useRef<{ sessionId: string } | null>(null);

  // ── COR-148: Open change request · View changes · Compact ──
  // The thread on screen, keyed by its runtime session id (SessionPage's `sessionId`).
  const activeSessionId = live.activeSessionId;
  const sandboxUrl = live.sandboxUrl;
  const isOpenThread = isOpenThreadSession(menuSession, activeSessionId);
  const liveSessionId = isOpenThread ? activeSessionId : null;
  // The bound session's runtime: the branch diff is read from it, so it waits for it.
  const runtime = useSessionRuntime();
  const changesQuery = useSessionChanges(isOpenThread && !!runtime?.switched);
  const isBusy = isOpenThread && live.busy;
  const isCompacting = isOpenThread && live.compacting;
  const canCompact = live.canCompact;

  React.useEffect(() => {
    presentRef.current = () => actionSheetRef.current?.present();
    dismissRef.current = () => actionSheetRef.current?.dismiss();
    return () => {
      presentRef.current = null;
      dismissRef.current = null;
    };
  }, [presentRef, dismissRef]);

  const mountedRequestIdRef = React.useRef(requestId);
  const pendingFullSnapRef = React.useRef(false);
  React.useEffect(() => {
    const resolved = resolveInitialViews(initial);
    if (mountedRequestIdRef.current !== requestId) {
      mountedRequestIdRef.current = requestId;
      setSheetView(resolved.view);
      setRootView(resolved.root);
      setReturning(false);
      setChangeFile(null);
      compactTargetRef.current = null;
    }
    if (warm) return;
    actionSheetRef.current?.present();
    // Mirrors `pushView`'s own snap: Rename opens at full height so the
    // field sits clear of the keyboard. Defer past `present()`'s mount frame
    // (with an `onChange` backup) so gorhom/NativeSheet do not drop the snap.
    pendingFullSnapRef.current = resolved.view === 'rename';
    if (resolved.view === 'rename') {
      const frame = requestAnimationFrame(() => {
        if (pendingFullSnapRef.current) {
          actionSheetRef.current?.snapToPosition('100%');
        }
      });
      return () => cancelAnimationFrame(frame);
    }
    // Deliberately keyed on `requestId` alone: `sheetView` changing on its own
    // (Back, a normal push) must not re-trigger `.present()`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestId]);

  const handleSheetChange = React.useCallback((index: number) => {
    if (index < 0 || !pendingFullSnapRef.current) return;
    pendingFullSnapRef.current = false;
    if (index === 0) actionSheetRef.current?.snapToPosition('100%');
  }, []);

  const handleSheetDismiss = React.useCallback(() => {
    pendingFullSnapRef.current = false;
    const next = takeAfterClose();
    const compactTarget = compactTargetRef.current;
    compactTargetRef.current = null;
    onClosed(menuSession, next, compactTarget);
  }, [menuSession, takeAfterClose, onClosed]);

  const pushView = React.useCallback((view: Exclude<SheetView, 'options'>) => {
    haptics.tap();
    pendingFullSnapRef.current = false;
    setReturning(false);
    setSheetView(view);
    // Rename goes to full height (Jay, 2026-09-22): the field sits at the top,
    // clear of the keyboard, and the sheet does not resize as the keyboard moves.
    // A file's diff is long and wide: it reads at full height too.
    if (view === 'rename' || view === 'change-file') actionSheetRef.current?.snapToPosition('100%');
  }, []);
  const popView = React.useCallback(() => {
    haptics.tap();
    pendingFullSnapRef.current = false;
    setReturning(true);
    // Each pushed view goes back to its parent (`PARENT_VIEW`).
    setSheetView((view) => (view === 'options' ? view : PARENT_VIEW[view]));
    // Back to the content height: index 0, the stop under the full-height one.
    actionSheetRef.current?.snapToIndex(0);
  }, []);
  const handleBackPress = React.useCallback(() => {
    if (sheetView === rootView) return false;
    popView();
    return true;
  }, [sheetView, rootView, popView]);
  const openChangeFile = React.useCallback(
    (file: ChangedFile) => {
      setChangeFile(file);
      pushView('change-file');
    },
    [pushView]
  );
  const closeThen = React.useCallback(
    (next: Exclude<AfterClose, null>) => {
      deferAfterClose(next);
      actionSheetRef.current?.dismiss();
    },
    [deferAfterClose]
  );
  const closeSheet = React.useCallback(() => actionSheetRef.current?.dismiss(), []);

  // Restart, Stop and Archive close the sheet, then ask (`closeThen` → the
  // after-close confirm). Pin, Unpin and Unarchive run at once.
  const handleRestart = React.useCallback(() => {
    haptics.tap();
    closeThen('restart');
  }, [closeThen]);

  const handleStop = React.useCallback(() => {
    haptics.tap();
    closeThen('stop');
  }, [closeThen]);

  // KRTX-2418: the viewer's own list only.
  const runListAction = (action: SessionListAction) => {
    haptics.tap();
    if (action === 'archive') {
      closeThen('archive');
      return;
    }
    actionSheetRef.current?.dismiss();
    actions.runListAction(menuSession, action);
  };

  const menuStatus = sessionDisplayStatus(menuSession);
  const canManageLifecycle = menuSession.can_manage_lifecycle !== false;
  const canOpenChangeRequest = live.canOpenChangeRequest;
  const listActions = sessionListActions(liveRow(menuSession));
  const topRows = sessionActionRows({
    isOpenThread,
    hasRuntime: !!sandboxUrl,
    canManageLifecycle,
    canOpenChangeRequest,
    canCompact,
    changes: {
      pending: changesQuery.isPending,
      error: changesQuery.isError,
      count: changesQuery.data?.count ?? 0,
    },
    busy: isBusy,
    compacting: isCompacting,
    subAgents: subAgentCountFor(menuSession, live.subAgents),
  });
  const hasTopRows =
    topRows.subAgents.visible ||
    topRows.openChangeRequest.visible ||
    topRows.viewChanges.visible ||
    topRows.find.visible ||
    topRows.files.visible ||
    topRows.compact.visible;

  return (
    /* `KortixBottomSheetModal` directly, never the `Sheet` wrapper: it
       opens at its content height and drags up to full height (the
       `100%` stop and the safe-area top inset are the component's own
       defaults). Rename and Share push in place of the options
       (`sheet-push`). */
    <KortixBottomSheetModal
      ref={actionSheetRef}
      // The shared title row in the handle area, like every titled sheet:
      // the X, and no second handle gap above an in-content title.
      title={
        sheetView !== 'options'
          ? sheetView === 'change-file' && changeFile
            ? changeFile.name
            : PUSHED_VIEW_TITLE[sheetView]
          : sessionDisplayTitle(menuSession)
      }
      // The root view shows the close button: on a page opened directly,
      // Back would reveal the options the user never asked for.
      titleLeading={sheetView !== rootView ? <SheetBackButton onPress={popView} /> : undefined}
      onBackPress={handleBackPress}
      warm={warm}
      enableDynamicSizing
      enablePanDownToClose
      onChange={handleSheetChange}
      onDismiss={handleSheetDismiss}
      keyboardBehavior="interactive"
      keyboardBlurBehavior="restore">
      {/* One scrollable child: dynamic sizing needs it, and Share's member
          list can be taller than the screen. */}
      <SheetScrollView
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        contentContainerStyle={{ paddingBottom: Math.max(sheetBottomInset, 16) + 8 }}>
        {sheetView === 'options' ? (
          <Animated.View key="options" entering={returning ? POP_IN : undefined}>
            {/* Board 11b: one group of Rename/Share/Pin/Archive/Restart/Stop, then
                Delete alone in its own group, destructive. The 16pt
                project edge matches the title row's inset; 18pt between
                the two groups, the settings screens' gap. */}
            <View className="px-4" style={{ gap: 18 }}>
              {/* COR-148: the session's work first — Subagents · Open change
                  request · View changes · Compact — in their own group on top. */}
              {hasTopRows ? (
                <SettingsGroup>
                  {topRows.find.visible ? (
                    <SettingsRow
                      icon={MagnifyingGlassIcon}
                      label={t('findInChat.title')}
                      right={null}
                      onPress={() => {
                        haptics.tap();
                        closeThen('find');
                      }}
                    />
                  ) : null}
                  {topRows.subAgents.visible ? (
                    <SettingsRow
                      icon={TreeStructureIcon}
                      label="Subagents"
                      value={topRows.subAgents.value}
                      right={null}
                      onPress={() => {
                        haptics.tap();
                        closeThen('subagents');
                      }}
                    />
                  ) : null}
                  {topRows.openChangeRequest.visible ? (
                    <SettingsRow
                      icon={GitPullRequestIcon}
                      label="Open change request"
                      onPress={() => {
                        haptics.tap();
                        closeThen('open-cr');
                      }}
                    />
                  ) : null}
                  {topRows.viewChanges.visible ? (
                    <SettingsRow
                      icon={GitDiffIcon}
                      label="View changes"
                      value={topRows.viewChanges.value}
                      disabled={!topRows.viewChanges.enabled}
                      right={topRows.viewChanges.enabled ? undefined : null}
                      onPress={() => pushView('changes')}
                    />
                  ) : null}
                  {topRows.files.visible ? (
                    <SettingsRow
                      icon={FolderOpenIcon}
                      label="Files"
                      right={null}
                      onPress={() => {
                        haptics.tap();
                        closeThen('files');
                      }}
                    />
                  ) : null}
                  {topRows.compact.visible ? (
                    <SettingsRow
                      icon={StackIcon}
                      label="Compact"
                      value={topRows.compact.value}
                      disabled={!topRows.compact.enabled}
                      right={null}
                      onPress={() => {
                        if (!liveSessionId || !sandboxUrl) return;
                        haptics.tap();
                        compactTargetRef.current = { sessionId: liveSessionId };
                        closeThen('compact');
                      }}
                    />
                  ) : null}
                </SettingsGroup>
              ) : null}
              <SettingsGroup>
                <SettingsRow icon={Pencil} label="Rename" onPress={() => pushView('rename')} />
                <SettingsRow icon={ShareNetworkIcon} label="Share" onPress={() => pushView('share')} />
                {/* KRTX-2418: the viewer's own list, so no permission gate. */}
                {listActions ? (
                  <SettingsRow
                    icon={listActions.pin === 'pin' ? PushPinIcon : PushPinSlashIcon}
                    label={t(`sessions.${listActions.pin}`)}
                    right={null}
                    onPress={() => runListAction(listActions.pin)}
                  />
                ) : null}
                {listActions ? (
                  <SettingsRow
                    icon={ArchiveIcon}
                    label={t(`sessions.${listActions.archive}`)}
                    right={null}
                    onPress={() => runListAction(listActions.archive)}
                  />
                ) : null}
                {canManageLifecycle ? (
                  <SettingsRow
                    icon={RotateCcw}
                    label="Restart sandbox"
                    right={null}
                    onPress={handleRestart}
                  />
                ) : null}
                {canManageLifecycle && menuStatus === 'running' ? (
                  <SettingsRow icon={Square} label="Stop" right={null} onPress={handleStop} />
                ) : null}
              </SettingsGroup>
              {canManageLifecycle ? (
                <SettingsGroup>
                  <SettingsRow
                    icon={Trash2}
                    label="Delete session"
                    destructive
                    right={null}
                    onPress={() => {
                      haptics.warning();
                      closeThen('delete');
                    }}
                  />
                </SettingsGroup>
              ) : null}
            </View>
          </Animated.View>
        ) : sheetView === 'changes' ? (
          // View changes: the file list. Back from a file slides it back in.
          <Animated.View key="changes" entering={returning ? POP_IN : PUSH_IN}>
            <SessionChangesList
              summary={changesQuery.data}
              isLoading={changesQuery.isPending}
              isError={changesQuery.isError}
              onRetry={() => void changesQuery.refetch()}
              onOpenFile={openChangeFile}
            />
          </Animated.View>
        ) : sheetView === 'change-file' ? (
          <Animated.View key="change-file" entering={PUSH_IN}>
            {changeFile ? <SessionChangeFileView file={changeFile} /> : null}
          </Animated.View>
        ) : sheetView === 'rename' ? (
          <Animated.View key="rename" entering={PUSH_IN}>
            <SessionRenameForm
              projectId={projectId}
              session={liveRow(menuSession)}
              onDone={closeSheet}
            />
          </Animated.View>
        ) : (
          // Share pushes in place of the options.
          <Animated.View key="share" entering={PUSH_IN}>
            <SessionShareForm projectId={projectId} session={liveRow(menuSession)} onDone={closeSheet} />
          </Animated.View>
        )}
      </SheetScrollView>
    </KortixBottomSheetModal>
  );
}

export const SessionActionsSheet = React.forwardRef<SessionActionsSheetRef, SessionActionsSheetProps>(
  function SessionActionsSheet({ projectId, actions, onOpenFiles, onOpenSubAgents, warmSession = null }, ref) {
    const [openRequest, setOpenRequest] = React.useState<OpenSheetRequest | null>(null);
    const innerPresentRef = React.useRef<(() => void) | null>(null);
    const innerDismissRef = React.useRef<(() => void) | null>(null);
    // The session of a sheet built ahead and not opened yet.
    const warmIdRef = React.useRef<string | null>(null);
    const { confirm, dialog: confirmDialog } = useConfirmDialog();

    const [confirmDelete, setConfirmDelete] = React.useState<ProjectSession | null>(null);
    // The title of the last delete target. It is not cleared on close, so the
    // dialog keeps its text while its close animation runs.
    const [deleteTitle, setDeleteTitle] = React.useState('');
    const [deleteFailed, setDeleteFailed] = React.useState(false);

    const present = React.useCallback<SessionActionsSheetRef['present']>((session, initial) => {
      haptics.medium();
      const ready = warmIdRef.current === session.session_id && !initial && innerPresentRef.current;
      warmIdRef.current = null;
      // Built already: the slide starts now, with no render of the rows.
      if (ready) ready();
      else setOpenRequest((prev) => ({ id: (prev?.id ?? 0) + 1, session, initial }));
    }, []);

    // Build the open thread's sheet once the thread rests, again after each
    // close, and keep its row fresh. An opened sheet is never touched.
    const hasRequest = openRequest !== null;
    React.useEffect(() => {
      if (Platform.OS !== 'android') return;
      if (warmIdRef.current !== null) {
        if (warmIdRef.current === warmSession?.session_id) {
          setOpenRequest((prev) => (prev?.warm && prev.session !== warmSession ? { ...prev, session: warmSession } : prev));
          return;
        }
        warmIdRef.current = null;
        setOpenRequest(null);
        return;
      }
      if (!warmSession || hasRequest) return;
      const timer = setTimeout(() => {
        warmIdRef.current = warmSession.session_id;
        setOpenRequest((prev) => prev ?? { id: 1, session: warmSession, initial: undefined, warm: true });
      }, WARM_DELAY_MS);
      return () => clearTimeout(timer);
    }, [warmSession, hasRequest]);
    const dismiss = React.useCallback<SessionActionsSheetRef['dismiss']>(() => {
      innerDismissRef.current?.();
    }, []);
    React.useImperativeHandle(ref, () => ({ present, dismiss }), [present, dismiss]);

    const { compact, deleteSession } = actions;

    const handleClosed = React.useCallback(
      (
        session: ProjectSession,
        next: Exclude<AfterClose, null> | null,
        compactTarget: { sessionId: string } | null
      ) => {
        warmIdRef.current = null;
        setOpenRequest(null);
        if (!next) return;
        if (next === 'delete') {
          // A delete still runs: keep its target, so its answer shows under its own title.
          if (actions.deletePending) return;
          setDeleteFailed(false);
          setDeleteTitle(sessionDisplayTitle(session));
          setConfirmDelete(session);
        } else if (next === 'open-cr') {
          actions.requestChangeRequest(session);
        } else if (next === 'find') {
          // Opened only now: a closing sheet would take the keyboard away again.
          actions.run(session, 'find');
        } else if (next === 'files') {
          // Pushed only now, so the page animates over the thread, not under the sheet.
          onOpenFiles?.();
        } else if (next === 'subagents') {
          onOpenSubAgents?.();
        } else if (next === 'archive' || next === 'restart' || next === 'stop') {
          // Asks first (owner, 2026-12-08): the native alert on iOS, AlertDialog on Android.
          const copy = CRITICAL_CONFIRM[next];
          confirm({
            title: copy.title(sessionDisplayTitle(session)),
            description: copy.message,
            confirmLabel: copy.button,
            destructive: true,
            onConfirm: () =>
              next === 'archive' ? actions.runListAction(session, 'archive') : actions.runLifecycle(session, next),
          });
        } else if (next === 'compact') {
          confirm({
            title: 'Compact session',
            description:
              'Older messages are summarized into a short recap to free up context. Recent messages stay as they are.',
            confirmLabel: 'Compact',
            onConfirm: () => {
              // No progress or success toast: the thread's compaction divider mounts
              // at once (the SDK marks the session compacting) and becomes the
              // server's compaction turn.
              if (compactTarget) compact(compactTarget.sessionId);
            },
          });
        }
      },
      [actions, compact, confirm, onOpenFiles, onOpenSubAgents]
    );

    // ── Delete: the dialog confirms, `useSessionActions` deletes ──
    const confirmDeleteSession = React.useCallback(async () => {
      if (!confirmDelete) return;
      haptics.medium();
      setDeleteFailed(false);
      const deleted = await deleteSession(confirmDelete);
      // `null`: a delete already runs (a second tap); that delete's own confirm reports it.
      if (deleted === true || deleted === null) setConfirmDelete(null);
      else if (deleted === false) setDeleteFailed(true);
    }, [confirmDelete, deleteSession]);

    return (
      <>
        {openRequest ? (
          <SessionActionsSheetOpen
            projectId={projectId}
            actions={actions}
            request={openRequest}
            presentRef={innerPresentRef}
            dismissRef={innerDismissRef}
            onClosed={handleClosed}
          />
        ) : null}

        <PendingConfirmDialog
          open={!!confirmDelete}
          onOpenChange={(open) => {
            if (!open) setConfirmDelete(null);
          }}
          pending={actions.deletePending}
          title={`Delete “${deleteTitle}”?`}
          description={
            deleteFailed ? 'Unable to delete. Check your connection and try again.' : SESSION_DELETE_MESSAGE
          }
          descriptionError={deleteFailed}
          confirmLabel="Delete"
          confirmVariant="destructive"
          onConfirm={() => void confirmDeleteSession()}
        />

        {/* Compact's confirm. */}
        {confirmDialog}
      </>
    );
  }
);
