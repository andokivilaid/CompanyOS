import type React from 'react';
import { useState, useCallback, useRef, useEffect } from 'react';
import { useSandboxContext } from '@/contexts/SandboxContext';
import { useTabStore } from '@/stores/tab-store';
import { useWhenBackOnline } from '@/lib/network/use-when-back-online';
import { haptics } from '@/lib/haptics';
import { log } from '@/lib/logger';
import { useQueryClient } from '@tanstack/react-query';
import { cachedSessionRow, projectKeys, useCreateProjectSession, useProjectSession } from '@/lib/projects/hooks';
import { getSessionHealth, projectSessionForRuntimeId, sessionStartKey } from '@kortix/sdk';
import { mapSandboxHealth, type SandboxHealth } from './project-health';
import { getUpgradeGate } from '@/lib/billing/upgrade-gate';
import { useUpgradeSheetStore } from '@/stores/upgrade-sheet-store';
import { useToast } from '@/components/kortix/toast-provider';
import { getSandboxUrl, type SandboxProviderName } from '@/lib/platform/client';
import { deleteProjectSession, recoverProjectSession, startProjectSession, restartProjectSession, type ProjectSession, type SessionStartResult } from '@/lib/projects/projects-client';
import {
  connectStepFromRequestError,
  connectStepFromStart,
  MAX_START_WAIT_MS,
  sessionImageStep,
  shouldAwaitHealthProbe,
  startPollDelayMs,
  startWaitDeadline,
  STOPPED_RESUME_WAIT_MS,
  wakeProgressKey,
  type SessionImageStep,
} from '@/lib/session/connect-step';
import {
  firstPromptSeed,
  rememberSeededPrompt,
  SEED_BUSY_WATCHDOG_MS,
  seedUndelivered,
} from '@/lib/session/first-prompt-seed';
import {
  addOptimisticMessage,
  markSeededPrompt,
  sessionMessageIds,
  sessionStatus,
  setLocalSessionStatus,
} from '@/lib/session/session-store';
import { threadOpenTarget, returnThreadForPage, type PendingThreadFocus } from '@/lib/session/project-stack';
import { usablePrestart, type Prestart } from '@/lib/session/prestart';
import { resolveSessionTitle } from '@/lib/session/session-list';
import type { OpenedThread } from '@/lib/session/session-sandbox';
import type { AttachedFile } from '@/lib/session/attachments';
import type { SessionConnectError } from '@/lib/session/session-issue';
import { useFocusEffect } from 'expo-router/react-navigation';
import { leaveSandboxOnFocus, showsSessionContent as showsSessionContentFor } from '@/lib/session/session-sandbox';

/**
 * No draft waits for the composer. One object: a new one per render made
 * project home render again with every render of the project screen.
 */
const NO_DRAFT: { text: string; files: AttachedFile[] } = { text: '', files: [] };

export function useProjectSessionConnect(projectId: string, projectSessions: ProjectSession[], activeSessionId: string | null, activePageId: string | null, setHomeKey: React.Dispatch<React.SetStateAction<number>>) {
  const { switchSandbox, clearSandbox } = useSandboxContext();
  const navigateToSession = useTabStore((s) => s.navigateToSession);
  const queryClient = useQueryClient();
  const createProjectSession = useCreateProjectSession(projectId);
  const openUpgradeSheet = useUpgradeSheetStore((state) => state.openUpgradeSheet);
  const toast = useToast();
  // A project session that's provisioning — the middle pane shows a connecting
  // state and the project-sessions poll opens it once its sandbox is ready.
  const [connectingProjectSessionId, setConnectingProjectSessionId] = useState<string | null>(null);
  // The same id, current for callbacks that closed over an older render
  // (`goHome` runs from navigation listeners).
  const connectingIdRef = useRef<string | null>(null);
  connectingIdRef.current = connectingProjectSessionId;
  // Inline runtime-failure state for the connecting screen (web parity).
  const [connectError, setConnectError] = useState<SessionConnectError | null>(null);
  // The sandbox image step a connecting session waits on (`/start`'s
  // `boot.image`), for the connecting screen's status card. Keyed by session,
  // so a loop that another open superseded never shows its step there.
  const [imageAnswer, setImageAnswer] = useState<{ sessionId: string; step: SessionImageStep | null } | null>(null);
  const connectImage =
    imageAnswer && imageAnswer.sessionId === connectingProjectSessionId ? imageAnswer.step : null;
  const [restartingSession, setRestartingSession] = useState(false);
  // Sessions whose connect loop ended in an error — guards the auto-connect
  // effect from immediately re-driving (and re-looping) a known-failed session.
  const erroredSessionRef = useRef<string | null>(null);
  // The session id THIS screen just created (New session / a project-home
  // send) — not one reopened from the sessions list. Cancel deletes a fresh
  // session server-side; a reopened session may hold real history the user
  // still wants, so Cancel there only leaves the connect loop client-side
  // (see handleCancelConnect).
  const freshSessionIdRef = useRef<string | null>(null);
  // True while the store is on project home. Assigned on every render (below,
  // once `isHome` is computed) and set at once by `goHome`, so a callback that
  // fires between a state update and its render still reads the new value.
  const isHomeRef = useRef(true);
  // The typed text and picked files of a fresh dashboard send, keyed by the
  // session id it created — shown as the loading page's first message and
  // file tiles (the text is also its title until the session has one) and,
  // acknowledged after commit, restored into the composer if the user leaves a
  // failed start ("Back to project", `ProjectHome`'s `initialDraft`).
  // Cleared once the session connects.
  const firstPromptRef = useRef<Record<string, { text: string; files: AttachedFile[] }>>({});
  const pendingDraftRef = useRef<{ text: string; files: AttachedFile[] }>(NO_DRAFT);
  const consumeInitialDraft = useCallback((draft: { text: string; files: AttachedFile[] }) => {
    if (pendingDraftRef.current === draft) pendingDraftRef.current = NO_DRAFT;
  }, []);
  const showUpgradeForError = useCallback(
    (error: unknown) => {
      const gate = getUpgradeGate(error);
      if (!gate) return false;
      openUpgradeSheet(gate);
      return true;
    },
    [openUpgradeSheet]
  );
  // The thread the connect flow opened and the exact sandbox URL it switched
  // in. A ref: the thread (zustand) can commit before the sandbox (React
  // state), and that render must already see the expected URL.
  const openedThreadRef = useRef<OpenedThread | null>(null);
  // The thread a tool page was opened over (its runtime session id), for the
  // way back. Every opener is covered: the project sheet's rows, and a thread's
  // own links (Connect provider). Read by `returnToThread`, cleared by `goHome`.
  const returnThreadRef = useRef<string | null>(null);
  useEffect(
    () =>
      useTabStore.subscribe((state, previous) => {
        if (!state.activePageId || state.activePageId === previous.activePageId) return;
        returnThreadRef.current = returnThreadForPage({
          activeSessionId: previous.activeSessionId,
          activePageId: previous.activePageId,
          current: returnThreadRef.current,
        });
      }),
    []
  );
  // The busy watchdog of each seeded root (COR-185), keyed by runtime session id.
  const seedWatchdogsRef = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  useEffect(() => {
    const watchdogs = seedWatchdogsRef.current;
    return () => {
      for (const timer of Object.values(watchdogs)) clearTimeout(timer);
    };
  }, []);

  // Write a dashboard send's first prompt into the session store as an optimistic
  // user message, plus a busy status, BEFORE the thread mounts (COR-185).
  // SessionPage then opens with the prompt and the busy row on its first
  // frame, instead of the empty hero until the echo lands. The echo replaces
  // the seed through the ordinary optimistic swap. Always under the runtime's
  // root session, never the Kortix session id. The server holds this prompt, so the
  // seed never offers "Try again" (a client re-send would run it twice): the
  // watchdog only clears a busy row that saw no sign of the prompt in 30 s,
  // and the seed stays optimistic so a late echo still replaces it.
  const seedFirstPrompt = useCallback(
    (root: string, first: { text: string; files: AttachedFile[] } | undefined) => {
      if (!first) return;
      const seed = firstPromptSeed({
        ...first,
        runtimeSessionId: root,
        knownMessageIds: sessionMessageIds(root),
        nowMs: Date.now(),
      });
      if (!seed) return;
      addOptimisticMessage(root, seed);
      // The server holds the prompt under an id this device never sees: the
      // first user message the runtime reports is its echo and replaces it.
      markSeededPrompt(root, seed.info.id);
      // The thread retires it when the log holds the echo (`seedEchoed`).
      rememberSeededPrompt(root, { id: seed.info.id, text: first.text.trim() });
      setLocalSessionStatus(root, { type: 'busy' });
      clearTimeout(seedWatchdogsRef.current[root]);
      seedWatchdogsRef.current[root] = setTimeout(() => {
        delete seedWatchdogsRef.current[root];
        if (seedUndelivered(sessionMessageIds(root), seed.info.id) && sessionStatus(root)?.type === 'busy') {
          log.warn(`⏱️ [connect] first prompt not seen in ${SEED_BUSY_WATCHDOG_MS} ms; clearing busy`);
          setLocalSessionStatus(root, { type: 'idle' });
        }
      }, SEED_BUSY_WATCHDOG_MS);
    },
    []
  );

  // The Kortix `session_id` of each thread this screen opened, keyed by its
  // runtime root session id. The thread's `projectSessionId` falls back to it while
  // the sessions list has not caught up with a just-created session, so a
  // new thread takes photos from its first frame (COR-185).
  const openedProjectSessionIdsRef = useRef<Record<string, string>>({});
  // The Kortix `session_id` whose sandbox the last connect switched in. Every
  // runtime session a thread shows runs in that sandbox, so it names the row
  // of a sub-session no snapshot lists yet. Cleared by `goHome`.
  const connectedSessionIdRef = useRef<string | null>(null);
  // A sub-session to show once its project session's thread connects: a
  // sub-session row tapped while its parent was not open (or still
  // connecting). `connectToProjectSession` opens the thread on it instead of
  // the root, then clears it. Any other open replaces or clears it.
  const pendingThreadFocusRef = useRef<PendingThreadFocus | null>(null);
  // Refetch both session lists (the drawer's and the paged Sessions page).
  const refreshSessionLists = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: projectKeys.projectSessions(projectId) });
    void queryClient.invalidateQueries({ queryKey: projectKeys.projectSessionsPaged(projectId) });
  }, [queryClient, projectId]);

  // Switch the SandboxContext to a session's sandbox and render its chat. Needs
  // both the sandbox URL and the runtime's root session (`runtime_session_id`).
  const connectToProjectSession = useCallback(
    (ps: ProjectSession) => {
      const rootId = ps.runtime_session_id;
      if (!ps.sandbox_url || !rootId) return false;
      const externalId =
        ps.sandbox_url.match(/\/p\/([^/]+)\//)?.[1] || ps.sandbox_id || ps.session_id;
      // The root, or a pending sub-session of this session. The sandbox gate
      // (openedThreadRef) records the id the store is about to show.
      const threadId = threadOpenTarget(pendingThreadFocusRef.current, ps.session_id, rootId);
      pendingThreadFocusRef.current = null;
      // The same value switchSandbox derives from `external_id`.
      openedThreadRef.current = {
        sessionId: threadId,
        sandboxUrl: getSandboxUrl(externalId),
      };
      switchSandbox(
        {
          sandbox_id: ps.sandbox_id || ps.session_id,
          external_id: externalId,
          name: ps.name || 'Session',
          provider: (ps.sandbox_provider as SandboxProviderName) || 'platinum',
          base_url: ps.sandbox_url,
          status: 'running',
          created_at: ps.created_at,
          updated_at: ps.updated_at,
        },
        // The SDK binds to this session: its live stream and runtime calls.
        { projectId, sessionId: ps.session_id },
      );
      if (freshSessionIdRef.current === ps.session_id) freshSessionIdRef.current = null;
      seedFirstPrompt(rootId, firstPromptRef.current[ps.session_id]);
      delete firstPromptRef.current[ps.session_id];
      openedProjectSessionIdsRef.current[rootId] = ps.session_id;
      openedProjectSessionIdsRef.current[threadId] = ps.session_id;
      connectedSessionIdRef.current = ps.session_id;
      // The thread first, the connecting state cleared after. Every render in
      // between must see one of them: `isHome` is "no page, no thread, not
      // connecting", and the view route pops itself and resets the project
      // the moment it reads true. Cleared first, a render forced in between
      // (`seedFirstPrompt` writes the sync store) read home, and a session
      // that opened at once landed back on project home.
      navigateToSession(threadId);
      setConnectingProjectSessionId(null);
      setConnectError(null);
      erroredSessionRef.current = null;
      // The row may be missing from the lists yet (a just-created session):
      // refetch them, so the thread's title and `···` menu appear.
      refreshSessionLists();
      return true;
    },
    [projectId, switchSandbox, navigateToSession, seedFirstPrompt, refreshSessionLists]
  );

  // Resolve the session's canonical runtime through the unified /start endpoint,
  // then open the chat. The sandbox can still be warming, so retry patiently.
  const ensuringRef = useRef<string | null>(null);
  // Monotonic attempt token: prevents an ABA race (A -> B -> A) where an older
  // in-flight loop for session A wakes up after A was re-opened and races the
  // new attempt for A.
  const attemptIdRef = useRef(0);
  // The tap's /start (`prestart`): sent when an open is requested, not after
  // the connecting view's render commits and the effect below runs.
  const prestartRef = useRef<Prestart<SessionStartResult> | null>(null);
  const prestart = useCallback(
    (sessionId: string) => {
      // Already connecting this session: its loop has sent /start.
      if (!projectId || connectingIdRef.current === sessionId) return;
      const start = startProjectSession(projectId, sessionId);
      // The connect loop reads a failure; an unused prestart must not warn.
      start.catch(() => {});
      prestartRef.current = { sessionId, at: Date.now(), start };
    },
    [projectId]
  );
  // End a connect loop in the inline failure state (web parity: InlineSessionError).
  const failConnect = useCallback((sessionId: string, err: SessionConnectError) => {
    erroredSessionRef.current = sessionId;
    // The screen says it in plain words; the raw cause is only here.
    if (err.detail) log.warn(`[connect] ${err.issue}: ${err.detail}`);
    setConnectError(err);
  }, []);
  // Bring a project session online and open it. POST /start is the only open
  // driver: it provisions/resumes runtime, resolves the runtime's root session,
  // and returns a readiness payload. The client only polls that one contract.
  const ensureAndOpen = useCallback(
    async (sessionId: string) => {
      const early = usablePrestart(prestartRef.current, sessionId, Date.now());
      prestartRef.current = null;
      if (!projectId || ensuringRef.current === sessionId) return;
      const attemptId = ++attemptIdRef.current;
      ensuringRef.current = sessionId;
      const isSuperseded = () => attemptIdRef.current !== attemptId || ensuringRef.current !== sessionId;
      // An image build or wake progress advances this deadline (`startWaitDeadline`).
      let deadline = Date.now() + MAX_START_WAIT_MS;
      let stoppedSince: number | null = null;
      let lastWakeKey: string | null = null;
      let runtimeWakeProgressAt: number | null = null;
      try {
        let attempt = 0;
        let requestFailures = 0;
        while (Date.now() < deadline) {
          if (isSuperseded()) return; // superseded by another open or goHome
          attempt += 1;

          // ONE server call: POST /start idempotently provisions/resumes the
          // sandbox AND resolves the runtime's root session server-side.
          let start: SessionStartResult;
          try {
            // The first attempt takes the tap's /start when there is one.
            start = await (attempt === 1 && early ? early : startProjectSession(projectId, sessionId));
            requestFailures = 0;
          } catch (err) {
            if (getUpgradeGate(err)) throw err; // the outer catch opens the upgrade sheet
            if (isSuperseded()) return;
            requestFailures += 1;
            const step = connectStepFromRequestError(err, requestFailures);
            if (step.kind === 'fail') {
              failConnect(sessionId, step.failure);
              return;
            }
            log.log(`💓 [connect] attempt ${attempt}: /start failed (${requestFailures}), retrying`);
            await new Promise((r) => setTimeout(r, 1_500));
            if (isSuperseded()) return;
            continue;
          }
          if (isSuperseded()) return; // back on project home or superseded (ABA)

          const now = Date.now();
          const image = sessionImageStep(start);
          setImageAnswer({ sessionId, step: image });

          const progressKey = wakeProgressKey(start);
          if (lastWakeKey !== null && progressKey !== lastWakeKey) {
            runtimeWakeProgressAt = now;
          }
          lastWakeKey = progressKey;
          deadline = startWaitDeadline(deadline, now, image, runtimeWakeProgressAt);

          const step = connectStepFromStart(start);
          if (step.kind === 'fail') {
            failConnect(sessionId, step.failure);
            return;
          }

          // Track how long a resumable hibernated `stopped` sandbox stays in
          // `stopped`. Auto-resume polls up to STOPPED_RESUME_WAIT_MS (90s),
          // then fails cleanly instead of looping for the full 4 min budget.
          if (start.stage === 'stopped') {
            if (stoppedSince === null) stoppedSince = now;
            if (now - stoppedSince >= STOPPED_RESUME_WAIT_MS) {
              failConnect(sessionId, { issue: 'stopped', detail: start.failure?.message });
              return;
            }
          } else {
            stoppedSince = null;
          }

          const sandbox = start.sandbox;
          if (step.kind === 'open' && sandbox?.external_id) {
            const sandboxUrl = getSandboxUrl(sandbox.external_id);
            const rootId = start.runtime_session_id;
            const openSession = (runtimeSessionId: string) => {
              // The SDK's own `/start` read (`useSession`, bound by the switch
              // below) starts from this answer instead of asking again.
              if (start.stage === 'ready') queryClient.setQueryData(sessionStartKey(projectId, sessionId), start);
              return connectToProjectSession({
                session_id: sessionId,
                sandbox_id: sandbox.sandbox_id,
                sandbox_url: sandboxUrl,
                runtime_session_id: runtimeSessionId,
                sandbox_provider: sandbox.provider ?? 'platinum',
                created_at: sandbox.created_at,
                updated_at: sandbox.updated_at,
              } as ProjectSession);
            };

            // `/start` already reports the runtime ready with its pin: open
            // the thread now (COR-185). The probe still runs, unawaited, as
            // it keeps the proxy route warm.
            if (!shouldAwaitHealthProbe(start) && rootId) {
              log.log(`💓 [connect] attempt ${attempt}: stage=ready pin=ok, opening without the health wait`);
              openSession(rootId);
              void getSessionHealth(sandboxUrl, { signal: AbortSignal.timeout(15_000) }).catch(() => {});
              return;
            }

            const health = await getSessionHealth(sandboxUrl, { signal: AbortSignal.timeout(15_000) })
              .then(mapSandboxHealth, (): SandboxHealth => ({ status: 'unreachable' }));
            if (isSuperseded()) return; // back on project home or superseded

            // Fatal runtime boot failure — stop waiting and surface it with a
            // Restart button (web parity with "Session runtime is not ready").
            if (health.bootError) {
              failConnect(sessionId, { issue: 'start', detail: health.bootError });
              return;
            }

            log.log(
              `💓 [connect] attempt ${attempt}: stage=${start.stage} health=${health.status} pin=${rootId ? 'ok' : '-'}`
            );

            if (start.stage === 'ready' && rootId) {
              openSession(rootId);
              return;
            }
          } else {
            log.log(`💓 [connect] attempt ${attempt}: stage=${start.stage}`);
          }

          // Not ready yet: 300 ms, 700 ms, 1.5 s, or server `next_retry_at` cooldown.
          await new Promise((r) => setTimeout(r, startPollDelayMs(attempt, start)));
          if (isSuperseded()) return;
        }
        if (isSuperseded()) return;
        failConnect(sessionId, { issue: 'slow' });
      } catch (err) {
        if (isSuperseded()) return;
        if (showUpgradeForError(err)) {
          setConnectingProjectSessionId(null);
          return;
        }
        failConnect(sessionId, { issue: 'start', detail: err instanceof Error ? err.message : undefined });
      } finally {
        if (attemptIdRef.current === attemptId) {
          if (ensuringRef.current === sessionId) ensuringRef.current = null;
          // Opened, failed or left: the session waits on no image any more.
          setImageAnswer((current) => (current?.sessionId === sessionId ? null : current));
        }
      }
    },
    [projectId, queryClient, connectToProjectSession, failConnect, showUpgradeForError]
  );

  // Open a project session from the list. Always enter the connecting state —
  // ensureAndOpen polls the sandbox endpoint (re-provisioning/waking as needed)
  // before opening, so even a previously-idle session comes back cleanly.
  // `focusRuntimeSessionId` (a sub-session row): the thread opens on that
  // sub-session instead of the root once it connects.
  const handleOpenProjectSession = useCallback(
    (ps: ProjectSession, focusRuntimeSessionId?: string) => {
      pendingThreadFocusRef.current = focusRuntimeSessionId
        ? { sessionId: ps.session_id, runtimeId: focusRuntimeSessionId }
        : null;
      haptics.tap();
      if (connectingIdRef.current !== ps.session_id) {
        attemptIdRef.current += 1;
        ensuringRef.current = null;
      }
      prestart(ps.session_id);
      setConnectError(null);
      erroredSessionRef.current = null;
      // A reopened session, never a fresh one: Cancel must not stop it server-side.
      freshSessionIdRef.current = null;
      // Connecting first, the open thread cleared after: never a render that
      // reads project home (see connectToProjectSession).
      setConnectingProjectSessionId(ps.session_id);
      navigateToSession(null);
    },
    [navigateToSession, prestart]
  );

  // Open a session by raw id (e.g. Fix-with-agent returns a new session).
  const handleOpenSessionById = useCallback(
    (sessionId: string) => {
      if (connectingIdRef.current !== sessionId) {
        attemptIdRef.current += 1;
        ensuringRef.current = null;
      }
      prestart(sessionId);
      pendingThreadFocusRef.current = null;
      setConnectError(null);
      erroredSessionRef.current = null;
      freshSessionIdRef.current = null;
      setConnectingProjectSessionId(sessionId);
      navigateToSession(null);
    },
    [navigateToSession, prestart]
  );

  // The active tab's project-session row. The tab store's activeSessionId is a
  // RUNTIME session id — the root (connectToProjectSession navigates with
  // the row's `runtime_session_id`), or a sub-session of it (a drawer
  // sub-session row, a task tool's View) — so resolve back to the Kortix id:
  // the first page's pin or `runtime_sessions` snapshot, else the thread this
  // screen opened, else the session whose sandbox is switched in (a thread
  // only ever shows a runtime session of that sandbox). That last fallback
  // names the row only: ProjectScreen reads any id other than the row's root
  // pin as a sub-session. Every /projects/:id/sessions/:sid API call needs
  // the Kortix UUID.
  const activeProjectSessionId = activeSessionId
    ? (projectSessionForRuntimeId(projectSessions, activeSessionId)?.session_id ??
      openedProjectSessionIdsRef.current[activeSessionId] ??
      connectedSessionIdRef.current)
    : null;
  // The row itself is read by id (KRTX-2316): the first page (50 rows) does
  // not hold an older session, and without its row the thread lost its
  // title, "···", rename, drawer highlight and saved copy.
  const activeProjectSession = useProjectSession(projectId, activeProjectSessionId).data ?? null;
  // The loading page's header title and first message, so it reads as the
  // thread it becomes: the session's own title once it has one, else the
  // just-sent prompt, else "New session".
  const connectingSessionRow = useProjectSession(projectId, connectingProjectSessionId).data ?? null;
  // The single read has no row after it fails (offline): the list the reader
  // tapped still knows the session's name and what the reader may do.
  const connectingRow = connectingProjectSessionId
    ? (connectingSessionRow ?? cachedSessionRow(queryClient, projectId, connectingProjectSessionId))
    : activeProjectSession;
  const canManageLifecycle = connectingRow?.can_manage_lifecycle !== false;

  // Restart a session whose runtime failed to boot (web parity:
  // restartProjectSession). Tears down + re-provisions the sandbox, clears the
  // error/guard, and re-drives the connect loop. A lost computer cannot
  // restart: it continues on a new one from its saved conversation
  // (recoverProjectSession, KRTX-2419), then the same loop boots it.
  // Non-owners without `can_manage_lifecycle` never invoke the restart endpoint
  // (avoids 403).
  const reopen = useCallback(
    (sid: string) => {
      erroredSessionRef.current = null;
      attemptIdRef.current += 1;
      ensuringRef.current = null;
      setConnectError(null);
      void ensureAndOpen(sid);
    },
    [ensureAndOpen]
  );
  // The phone was offline, the session was not: open it again as it is. A
  // restart would stop work that still runs, and only a manager may do it.
  const lostConnection = connectError?.issue === 'offline';
  const retryConnect = useCallback(() => {
    if (connectingProjectSessionId) reopen(connectingProjectSessionId);
  }, [connectingProjectSessionId, reopen]);
  useWhenBackOnline(lostConnection, retryConnect);
  const handleRetryConnect = lostConnection ? retryConnect : undefined;
  const handleRestartSessionImpl = useCallback(async () => {
    const sid = connectingProjectSessionId;
    if (!sid || restartingSession || !canManageLifecycle) return;
    const lost = connectError?.issue === 'lost';
    haptics.tap();
    setRestartingSession(true);
    try {
      await (lost ? recoverProjectSession : restartProjectSession)(projectId, sid);
      reopen(sid);
    } catch (err: any) {
      const detail = err?.message;
      if (detail) log.warn(`[connect] restart failed: ${detail}`);
      setConnectError({ issue: lost ? 'lost' : 'start', detail });
    } finally {
      setRestartingSession(false);
    }
  }, [connectingProjectSessionId, restartingSession, canManageLifecycle, connectError, projectId, reopen]);
  const handleRestartSession = canManageLifecycle ? handleRestartSessionImpl : undefined;
  const connectingFirstPrompt = connectingProjectSessionId
    ? firstPromptRef.current[connectingProjectSessionId]
    : undefined;
  const connectingTitle = (connectingRow ? resolveSessionTitle(connectingRow) : null) ?? 'New session';

  // Drive the connecting state. ensureAndOpen polls /start and opens the chat.
  // It guards against concurrent runs, so re-firing on re-render is harmless. A
  // session that ended in an error is skipped so we don't immediately re-loop it;
  // recovery is the explicit Restart button.
  useEffect(() => {
    if (!connectingProjectSessionId) return;
    if (erroredSessionRef.current === connectingProjectSessionId) return;
    void ensureAndOpen(connectingProjectSessionId);
  }, [connectingProjectSessionId, ensureAndOpen]);
  // No thread or page is on screen: the thread closed (deleted or
  // archived), another session is connecting, or
  // this project just opened on project home (setScope). Leave the previous
  // session's sandbox, so the live stream never stays on it while the next
  // session connects or after its connect fails. A page opened from a thread
  // keeps the sandbox, as the page reads it (lib/session/session-sandbox).
  const showsSessionContent = showsSessionContentFor({
    activeSessionId,
    activePageId,
  });
  useEffect(() => {
    if (!showsSessionContent) clearSandbox();
  }, [showsSessionContent, clearSandbox]);

  // Back from a root screen (Settings → Instances switches a sandbox in) to
  // project home: leave that sandbox. The tab store is read at focus time, and
  // a session open in progress (ensuringRef) switches its own sandbox in.
  useFocusEffect(
    useCallback(() => {
      const tabs = useTabStore.getState();
      if (
        leaveSandboxOnFocus({
          activeSessionId: tabs.activeSessionId,
          activePageId: tabs.activePageId,
          connectInProgress: ensuringRef.current !== null,
        })
      ) {
        clearSandbox();
      }
    }, [clearSandbox])
  );
  // Back from a tool page, a thread, or a connecting session → project home.
  // The view route pops once the store is on project home (ProjectRoutes), and
  // it calls this when Android back, New session, or a drawer route removes
  // it. Stops a running connect loop, so a session that boots later does not
  // reopen the view.
  const goHome = useCallback(() => {
    // A connecting session's first prompt belongs to that attempt only:
    // reopening the session later must not show it again with a busy row.
    // `handleCancelConnect` reads the entry before it calls this.
    const connectingId = connectingIdRef.current;
    if (connectingId) delete firstPromptRef.current[connectingId];
    isHomeRef.current = true;
    returnThreadRef.current = null;
    attemptIdRef.current += 1;
    ensuringRef.current = null;
    openedThreadRef.current = null;
    connectedSessionIdRef.current = null;
    setConnectingProjectSessionId(null);
    setConnectError(null);
    clearSandbox();
    const tabs = useTabStore.getState();
    if (tabs.activeSessionId || tabs.activePageId) tabs.navigateToSession(null);
  }, [clearSandbox]);
  // Leave a connecting session (COR-146). `SessionConnecting` offers this only
  // in its error state, as "Back to project" (Jay, 2026-09-24: no Cancel bar
  // while it loads); Android back and the drawer leave through `goHome`.
  // Stops the client-side connect loop and returns home immediately — never
  // blocked on the network call below. A session THIS screen just created
  // (freshSessionIdRef) is DELETED server-side (the same call as the actions
  // sheet's Delete), so no stopped session keeps the cancelled prompt and a
  // re-send of the restored draft cannot run it twice. A session reopened
  // from the list is never deleted or stopped: it may hold real history the
  // user still wants. If the text and files that started this attempt are
  // still known (a dashboard send), they are restored into the project-home
  // composer (`ProjectHome`'s `initialDraft`, consumed once); the
  // restored files upload again there, as the deleted session held the old
  // uploads.
  const handleCancelConnect = useCallback(() => {
    const sid = connectingProjectSessionId;
    haptics.tap();
    const restore = sid ? firstPromptRef.current[sid] : undefined;
    const wasFresh = sid !== null && freshSessionIdRef.current === sid;
    if (sid) delete firstPromptRef.current[sid];
    freshSessionIdRef.current = null;
    if (restore && (restore.text || restore.files.length > 0)) {
      pendingDraftRef.current = { text: restore.text, files: restore.files };
      setHomeKey((key) => key + 1);
    }
    goHome();
    if (wasFresh && sid) {
      // One retry after 2 s: a dropped request must not leave an orphan
      // session holding the cancelled prompt.
      deleteProjectSession(projectId, sid)
        .catch(() => new Promise((resolve) => setTimeout(resolve, 2_000)).then(() => deleteProjectSession(projectId, sid)))
        .catch((err) => {
          log.warn('⚠️ [connect] Cancel: could not delete the just-created session:', err?.message || err);
        })
        .finally(refreshSessionLists);
    }
  }, [connectingProjectSessionId, goHome, projectId, refreshSessionLists]);
  return {
    connectingProjectSessionId, connectError, connectImage, restartingSession, canManageLifecycle,
    connectingRow, connectingFirstPrompt, connectingTitle, activeProjectSession,
    openedThreadRef, openedProjectSessionIdsRef, pendingThreadFocusRef, returnThreadRef,
    isHomeRef, ensuringRef, navigateToSession, goHome, refreshSessionLists,
    firstPromptRef, freshSessionIdRef, erroredSessionRef, setConnectError, setConnectingProjectSessionId, showUpgradeForError,
    handleOpenProjectSession, handleOpenSessionById, handleRestartSession, handleRetryConnect,
    handleCancelConnect, initialDraft: pendingDraftRef.current, consumeInitialDraft,
  };
}
