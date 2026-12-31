/**
 * SessionRuntime — the open session's runtime, from `@kortix/sdk`.
 *
 * `useSession` binds the SDK to one session: it confirms the runtime is ready
 * (`/start`), points every runtime call at that session's computer, and keeps
 * the live event stream open. The transcript, the pending questions and the
 * runtime's status then live in the SDK's stores (`lib/session/session-store.ts`).
 *
 * ONE instance per app, mounted by `SandboxProvider` for the session whose
 * computer is switched in: two would apply every stream event twice. A screen
 * reads it with `useSessionRuntime()`; `null` means no session is bound.
 *
 * `chatEngine: false`: the thread reads its own transcript (`useSessionSync`),
 * for the root and for a sub-agent alike, so this hook does not also read it.
 */
import React, { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { SessionLogThread } from '@kortix/sdk';
import {
  useSession,
  useSessionLogThread,
  useSessionStreamEnded,
  type SessionStreamEnd,
  type UseSessionResult,
} from '@kortix/sdk/react';

export interface BoundSession {
  projectId: string;
  /** The Kortix session id (never the runtime's own id). */
  sessionId: string;
}

const SessionRuntimeContext = createContext<UseSessionResult | null>(null);
const SessionReopenContext = createContext<() => void>(() => {});

function shallowEqualRecord(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const aObj = a as Record<string, unknown>;
  const bObj = b as Record<string, unknown>;
  const aKeys = Object.keys(aObj);
  const bKeys = Object.keys(bObj);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!Object.is(aObj[key], bObj[key])) return false;
  }
  return true;
}

function sameArrayShallow(a: readonly unknown[], b: readonly unknown[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (!Object.is(a[i], b[i])) return false;
  }
  return true;
}

function samePicks(a: UseSessionResult['picks'], b: UseSessionResult['picks']): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.agent === b.agent &&
    a.variant === b.variant &&
    a.model?.providerID === b.model?.providerID &&
    a.model?.modelID === b.model?.modelID
  );
}

function sameRuntimeState(prev: UseSessionResult, next: UseSessionResult): boolean {
  return (
    prev.projectId === next.projectId &&
    prev.sessionId === next.sessionId &&
    prev.runtimeSessionId === next.runtimeSessionId &&
    prev.runtimeUrl === next.runtimeUrl &&
    prev.switched === next.switched &&
    prev.phase === next.phase &&
    prev.stage === next.stage &&
    prev.runtimePhase === next.runtimePhase &&
    prev.isBusy === next.isBusy &&
    prev.canStop === next.canStop &&
    prev.isCompacting === next.isCompacting &&
    prev.isError === next.isError &&
    prev.retriable === next.retriable &&
    prev.activelyStarting === next.activelyStarting &&
    prev.reason === next.reason &&
    prev.startError === next.startError &&
    prev.runtimeError === next.runtimeError &&
    prev.isLoading === next.isLoading &&
    prev.freshness === next.freshness &&
    prev.savedTranscript === next.savedTranscript &&
    prev.conversationEmpty === next.conversationEmpty &&
    prev.hasPending === next.hasPending &&
    prev.agentName === next.agentName &&
    prev.isSending === next.isSending &&
    prev.sendError === next.sendError &&
    prev.pending === next.pending &&
    prev.rewindMessageId === next.rewindMessageId &&
    prev.rewindPending === next.rewindPending &&
    prev.rewindError === next.rewindError &&
    prev.hasOlder === next.hasOlder &&
    prev.isLoadingOlder === next.isLoadingOlder &&
    prev.runtimeSessionsLoading === next.runtimeSessionsLoading &&
    prev.runtimeSessionsListed === next.runtimeSessionsListed &&
    prev.defaultAgent === next.defaultAgent &&
    shallowEqualRecord(prev.working, next.working) &&
    shallowEqualRecord(prev.status, next.status) &&
    shallowEqualRecord(prev.bootImage, next.bootImage) &&
    shallowEqualRecord(prev.presenceAwake, next.presenceAwake) &&
    shallowEqualRecord(prev.failure, next.failure) &&
    shallowEqualRecord(prev.failure?.evidence, next.failure?.evidence) &&
    prev.sandbox?.sandbox_id === next.sandbox?.sandbox_id &&
    prev.sandbox?.external_id === next.sandbox?.external_id &&
    prev.sandbox?.status === next.sandbox?.status &&
    prev.sandbox?.base_url === next.sandbox?.base_url &&
    prev.sandbox?.updated_at === next.sandbox?.updated_at &&
    sameArrayShallow(prev.messages, next.messages) &&
    sameArrayShallow(prev.questions, next.questions) &&
    sameArrayShallow(prev.permissions, next.permissions) &&
    sameArrayShallow(prev.diffs, next.diffs) &&
    sameArrayShallow(prev.todos, next.todos) &&
    sameArrayShallow(prev.runtimeSessions, next.runtimeSessions) &&
    sameArrayShallow(prev.models, next.models) &&
    sameArrayShallow(prev.agents, next.agents) &&
    sameArrayShallow(prev.commands, next.commands) &&
    samePicks(prev.picks, next.picks)
  );
}

/**
 * Headless binder mounted ONLY while a session is bound, keyed by
 * `${projectId}/${sessionId}`. Unmounting cleanly tears down `useSession`
 * (resetting SDK refs and clearing module-level `currentRuntime`) without
 * unmounting the app navigation tree under `SessionRuntimeProvider`.
 * Wrapped in `React.memo` with primitive `projectId`/`sessionId` props so
 * updating `SessionRuntimeProvider`'s context state never re-renders the binder.
 */
const SessionRuntimeInner = React.memo(function SessionRuntimeInner({
  projectId,
  sessionId,
  onChange,
  onRuntimeUrlChange,
}: {
  projectId: string;
  sessionId: string;
  onChange: React.Dispatch<React.SetStateAction<UseSessionResult | null>>;
  onRuntimeUrlChange?: (url: string | null, sandbox: UseSessionResult['sandbox']) => void;
}) {
  const runtime = useSession(projectId, sessionId, {
    enabled: true,
    chatEngine: false,
    // The project home hands its first prompt to the server at create.
    replayStartStash: false,
  });

  const latestRef = useRef(runtime);
  latestRef.current = runtime;

  const stableActions = useMemo(
    () => ({
      send: ((...args: Parameters<UseSessionResult['send']>) => latestRef.current.send(...args)) as UseSessionResult['send'],
      sendParts: ((...args: Parameters<UseSessionResult['sendParts']>) => latestRef.current.sendParts(...args)) as UseSessionResult['sendParts'],
      rewind: ((...args: Parameters<UseSessionResult['rewind']>) => latestRef.current.rewind(...args)) as UseSessionResult['rewind'],
      restoreRewind: ((...args: Parameters<UseSessionResult['restoreRewind']>) => latestRef.current.restoreRewind(...args)) as UseSessionResult['restoreRewind'],
      cancel: ((...args: Parameters<UseSessionResult['cancel']>) => latestRef.current.cancel(...args)) as UseSessionResult['cancel'],
      runCommand: ((...args: Parameters<UseSessionResult['runCommand']>) => latestRef.current.runCommand(...args)) as UseSessionResult['runCommand'],
      answerQuestion: ((...args: Parameters<UseSessionResult['answerQuestion']>) => latestRef.current.answerQuestion(...args)) as UseSessionResult['answerQuestion'],
      rejectQuestion: ((...args: Parameters<UseSessionResult['rejectQuestion']>) => latestRef.current.rejectQuestion(...args)) as UseSessionResult['rejectQuestion'],
      answerPermission: ((...args: Parameters<UseSessionResult['answerPermission']>) => latestRef.current.answerPermission(...args)) as UseSessionResult['answerPermission'],
      removeQuestion: ((...args: Parameters<UseSessionResult['removeQuestion']>) => latestRef.current.removeQuestion(...args)) as UseSessionResult['removeQuestion'],
      removePermission: ((...args: Parameters<UseSessionResult['removePermission']>) => latestRef.current.removePermission(...args)) as UseSessionResult['removePermission'],
      retry: () => latestRef.current.retry(),
      retryTranscript: () => latestRef.current.retryTranscript(),
      loadOlder: () => latestRef.current.loadOlder(),
    }),
    [],
  );

  // Preserve the emitted context object across /start poll ticks when no
  // meaningful field changed so downstream consumers do not cascade-rerender.
  const memoizedRef = useRef<UseSessionResult | null>(null);
  const memoized = useMemo<UseSessionResult>(() => {
    const prev = memoizedRef.current;
    if (prev && sameRuntimeState(prev, runtime)) return prev;
    const next: UseSessionResult = { ...runtime, ...stableActions };
    memoizedRef.current = next;
    return next;
  }, [runtime, stableActions]);

  useLayoutEffect(() => {
    onChange((current) => (current === memoized ? current : memoized));
  }, [memoized, onChange]);

  useEffect(() => {
    return () => {
      onChange((current) =>
        current && current.projectId === projectId && current.sessionId === sessionId
          ? null
          : current,
      );
    };
  }, [onChange, projectId, sessionId]);

  const runtimeUrl = memoized.runtimeUrl;
  const sandbox = memoized.sandbox;
  const sandboxExternalId = sandbox?.external_id ?? null;
  const sandboxId = sandbox?.sandbox_id ?? null;
  useEffect(() => {
    onRuntimeUrlChange?.(runtimeUrl, sandbox);
  }, [onRuntimeUrlChange, runtimeUrl, sandboxExternalId, sandboxId]);

  return null;
});

export function SessionRuntimeProvider({
  session,
  onRuntimeUrlChange,
  children,
}: {
  session: BoundSession | null;
  /** Called whenever the bound session's live runtime URL or sandbox identity changes. */
  onRuntimeUrlChange?: (url: string | null, sandbox: UseSessionResult['sandbox']) => void;
  children: React.ReactNode;
}) {
  const [runtime, setRuntime] = useState<UseSessionResult | null>(null);
  // A stream that ended for good (signed out) opens again only with a new binder.
  const [opening, setOpening] = useState(0);
  const reopen = useCallback(() => setOpening((count) => count + 1), []);
  const exposed =
    session && runtime && runtime.projectId === session.projectId && runtime.sessionId === session.sessionId
      ? runtime
      : null;

  return (
    <>
      {session ? (
        <SessionRuntimeInner
          key={`${session.projectId}/${session.sessionId}/${opening}`}
          projectId={session.projectId}
          sessionId={session.sessionId}
          onChange={setRuntime}
          onRuntimeUrlChange={onRuntimeUrlChange}
        />
      ) : null}
      <SessionReopenContext.Provider value={reopen}>
        <SessionRuntimeContext.Provider value={exposed}>{children}</SessionRuntimeContext.Provider>
      </SessionReopenContext.Provider>
    </>
  );
}

/** The bound session's runtime, or `null` when none is bound. */
export function useSessionRuntime(): UseSessionResult | null {
  return useContext(SessionRuntimeContext);
}

/** Binds the session again from scratch: a new live stream, whatever ended the last one. */
export function useReopenSessionRuntime(): () => void {
  return useContext(SessionReopenContext);
}

/** Terminal stream-end reason for `(projectId, sessionId)`, or `null` while active. */
export function useSessionStreamEnd(projectId: string, sessionId: string): SessionStreamEnd | null {
  return useSessionStreamEnded(projectId, sessionId);
}

/**
 * One runtime session's thread of the bound session, from the session log
 * (`useSessionLogThread`): the root thread for the root runtime id, a
 * sub-agent's thread by its runtime id. On v2 the API's log holds it; on v1 it
 * is the `fromV1` view of that runtime session's rows. `null` without an id or
 * a bound session, and while nothing is loaded.
 */
export function useRuntimeThread(runtimeSessionId: string | null | undefined): SessionLogThread | null {
  const runtime = useSessionRuntime();
  const projectId = runtime?.projectId ?? '';
  const sessionId = runtime?.sessionId ?? '';
  const root = runtime?.runtimeSessionId ?? null;
  const source = useMemo(() => ({ projectId, sessionId, runtimeSessionId: root }), [projectId, sessionId, root]);
  const thread = useSessionLogThread(source, runtimeSessionId === root ? undefined : (runtimeSessionId ?? null));
  return runtimeSessionId && thread && thread.messages.length > 0 ? thread : null;
}
