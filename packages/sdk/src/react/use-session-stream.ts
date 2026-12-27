'use client';

/**
 * The session view's ONE live connection (R5.3), applied to the caches and
 * stores the rest of the SDK already reads.
 *
 * `useSession` mounts it. It joins the shared `GET .../events` stream with the
 * runtime channel (`openSessionStream`) and writes each server fact where its
 * poll used to land it:
 *
 *  - `kortix.control.turn`    → the `/turn` cache entry, with the server's
 *    `working` verdict (`useSessionWorking` reads it; its poll stands down);
 *  - `kortix.control.session` → the session title in the list and detail
 *    caches (no title ladder), and a provider refresh when the project's
 *    secrets version moves (no provider poll);
 *  - `kortix.control.runtime` → `qk.project.sessionRuntimeControl` (the box
 *    and the server wake ladder), and a `/start` re-read when the box row
 *    changes (no 1.5-60 s `/start` timer);
 *  - `kortix.control.audit`  → `qk.project.sessionAuditWatermark`, which a
 *    host's audit list re-reads on change (no 5-15 s audit poll);
 *  - `kortix.runtime.status` / `.health` → the connection store (no
 *    `/kortix/health` probe).
 *
 * Runtime events reach the reducers through `useRuntimeEventStream`, which
 * joins the same connection.
 */

import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useEffect, useSyncExternalStore } from 'react';
import {
  markInitialCheckDone,
  sandboxConnectionAccepts,
  sandboxConnectionKey,
  setConnectionStreamDriven,
  setRuntimeCapabilities,
  setRuntimeHealth,
  setSandboxStatus,
  subscribeSandboxConnectionOwner,
} from '../browser/stores/sandbox-connection-store';
import { useSessionWorkingStore } from '../browser/stores/session-working-store';
import { sameValue } from '../browser/stores/sync-store/keep-unchanged';
import { noteSessionStopped } from '../core/http/session-stopped';
import { sessionStartKey } from '../core/rest/projects-client';
import {
  openSessionStream,
  sessionStreamConnected,
  sessionStreamEnded,
  subscribeSessionStreamConnections,
  type SessionControlFrame,
  type SessionStreamEnd,
} from '../core/session/control-stream';
import type { SessionWorkingVerdict } from '../core/session/working-server';
import {
  SESSION_CONTROL_FRAME_TYPES,
  isParkedRuntimeDownReason,
  type SessionControlFrameType,
} from '../core/wire-values';
import { sessionWorkState, type ProjectSession } from '../core/rest/projects-client/sessions';
import { invalidateWorkspaceProviderQueries } from './provider-refresh';
import { qk } from './query-keys';
import { applyToCachedSessionShape, updateCachedWorkspaceSessions } from './session-cache-write';
import type { SessionTurnObservation } from './use-session-working';

/** `sessionStreamConnected` as a hook. Re-renders when that answer moves. */
export function useSessionStreamConnected(projectId: string, sessionId: string): boolean {
  return useSyncExternalStore(
    subscribeSessionStreamConnections,
    () => !!projectId && !!sessionId && sessionStreamConnected(projectId, sessionId),
    () => false,
  );
}

/**
 * Why this session's stream ended for good, or null while it runs: access was
 * revoked mid-stream (`kortix.stream.revoked`), or the server refused it with
 * `403`/`404` (or `401` five times in a row). The SDK does not reconnect it. A
 * host shows that the session is no longer available to this viewer.
 */
export function useSessionStreamEnded(projectId: string, sessionId: string): SessionStreamEnd | null {
  return useSyncExternalStore(
    subscribeSessionStreamConnections,
    () => (projectId && sessionId ? sessionStreamEnded(projectId, sessionId) : null),
    () => null,
  );
}

export type { SessionStreamEnd, SessionStreamEndReason } from '../core/session/control-stream';

/**
 * Why the reducer does what it does with each control frame type: the appliers
 * below are the whole dispatch. A type added to `SESSION_CONTROL_FRAME_TYPES`
 * fails the typecheck here until it is handled.
 */
type FrameMemory = { secretsRev?: string; runtimeKey?: string; modelRev?: string; title?: string };
type ControlFrameApplier = (queryClient: QueryClient, projectId: string, sessionId: string, frame: SessionControlFrame, memory: FrameMemory, nowMs: number) => void;

const TURN_AT_REFRESH_MARGIN_MS = 15_000;

function sameTurnObservationPayload(a: SessionTurnObservation, b: SessionTurnObservation): boolean {
  return (
    a.can_stop === b.can_stop &&
    sameValue(a.working, b.working) &&
    sameValue(a.turns, b.turns) &&
    sameValue(a.last_ended, b.last_ended) &&
    sameValue(a.recent_failures, b.recent_failures)
  );
}

const CONTROL_FRAME_APPLIERS: Record<SessionControlFrameType, ControlFrameApplier> = {
  'kortix.control.turn': (queryClient, projectId, sessionId, frame, memory, nowMs) => {
    const payload = frame.payload as TurnPayload;
    if (!payload?.known || !Array.isArray(payload.turns)) return;
    const key = qk.project.sessionTurn(projectId, sessionId);
    // The stream is one broadcast per session, so a frame may carry no
    // per-caller `can_stop`. The last `/turn` answer still holds while the
    // SAME turns are open; once they change it is about another run.
    const previous = queryClient.getQueryData<SessionTurnObservation>(key);
    const canStop =
      typeof payload.can_stop === 'boolean'
        ? payload.can_stop
        : previous && openTurnsKey(previous.turns) === openTurnsKey(payload.turns)
          ? previous.can_stop
          : undefined;
    const nextAtMs = frame.receivedAtMs ?? nowMs;
    const observation: SessionTurnObservation = {
      turns: payload.turns,
      ...(payload.last_ended ? { last_ended: payload.last_ended } : {}),
      ...(payload.recent_failures ? { recent_failures: payload.recent_failures } : {}),
      ...(canStop !== undefined ? { can_stop: canStop } : {}),
      ...(payload.working ? { working: payload.working } : {}),
      // This tab's clock at arrival. The server re-publishes an unchanged frame
      // every 20 s, so a live stream keeps the entry fresh. A frame replayed to
      // a late joiner keeps the instant it first arrived.
      atMs: nextAtMs,
    };
    const workingState = useSessionWorkingStore.getState();
    const hasLocalReceipt = Boolean(workingState.receipts[sessionId] || workingState.aborts[sessionId]);
    const unchangedAndFresh =
      !hasLocalReceipt &&
      previous !== undefined &&
      sameTurnObservationPayload(previous, observation) &&
      nextAtMs >= previous.atMs &&
      nextAtMs - previous.atMs < TURN_AT_REFRESH_MARGIN_MS;
    if (!unchangedAndFresh) {
      queryClient.setQueryData(key, observation);
    }
    // The server knows of this send now, so its verdict decides from here on.
    const sendId = workingState.receipts[sessionId]?.messageId;
    if (sendId && frameKnowsSend(payload, sendId)) workingState.clearSendReceipt(sessionId, sendId);
    // The same verdict is `ProjectSession.working`, which the session list
    // reads for its status (`sessionListStatus`). Those caches refresh on a
    // 60 s poll, so without this the row said "Working" well after the turn
    // ended (F-025).
    if (payload.working) patchCachedSessionWorking(queryClient, projectId, sessionId, payload.working, payload.last_ended);
  },
  'kortix.control.session': (queryClient, projectId, sessionId, frame, memory) => {
    const payload = frame.payload as SessionPayload;
    if (!payload?.known) return;
    if (typeof payload.title === 'string' && payload.title && memory.title !== payload.title) {
      memory.title = payload.title;
      patchCachedSessionTitle(queryClient, projectId, sessionId, payload.title);
    }
    if (typeof payload.secrets_rev === 'string') {
      // The first frame only records the version: the caches were read just now.
      if (memory.secretsRev !== undefined && memory.secretsRev !== payload.secrets_rev) {
        invalidateWorkspaceProviderQueries(queryClient, projectId);
      }
      memory.secretsRev = payload.secrets_rev;
    }
    // The model pin moved (a fallback took the session over, or handed it
    // back): re-read the row so the composer shows and sends the new model.
    if (typeof payload.model_rev === 'string') {
      if (memory.modelRev !== undefined && memory.modelRev !== payload.model_rev) {
        void queryClient.invalidateQueries({ queryKey: qk.project.session(projectId, sessionId) });
      }
      memory.modelRev = payload.model_rev;
    }
  },
  // The stream hands the queue to `onQueue` (`useSessionQueue` and the inbox read it).
  'kortix.control.queue': () => {},
  'kortix.control.audit': (queryClient, projectId, sessionId, frame) =>
    queryClient.setQueryData(qk.project.sessionAuditWatermark(projectId, sessionId), frame.payload),
  'kortix.control.runtime': (queryClient, projectId, sessionId, frame, memory) => {
    const payload = frame.payload as RuntimePayload;
    queryClient.setQueryData(qk.project.sessionRuntimeControl(projectId, sessionId), payload);
    // A change to the box row is what moves `/start`'s stage. Re-read it then,
    // instead of on a timer. The first frame only records the row.
    const runtimeKey = JSON.stringify([
      payload?.sandbox_status ?? null,
      payload?.external_id ?? null,
      payload?.waking ?? false,
      payload?.stop_reason ?? null,
    ]);
    if (memory.runtimeKey !== undefined && memory.runtimeKey !== runtimeKey) {
      // A user Stop made elsewhere (another tab, the API) reaches this tab
      // here. It counts as this tab's own Stop: from now on its `/start`
      // polls report the stop instead of waking the box again.
      if (payload?.sandbox_status === 'stopped' && payload?.stop_reason === 'manual') {
        noteSessionStopped(sessionId);
      }
      // A box on its way up leaves the in-flight `/start` long-poll running:
      // it answers when the box is ready. Cancelling it on every row change
      // sent a new `/start` per frame (4 in 1.6 s for a new session). A stop
      // must be seen now, so it still yields the in-flight read.
      void queryClient.invalidateQueries(
        { queryKey: sessionStartKey(projectId, sessionId) },
        { cancelRefetch: payload?.sandbox_status === 'stopped' },
      );
    }
    memory.runtimeKey = runtimeKey;
  },
  // The deprecated OpenCode `/kortix/opencode/state` projection. A pi box has
  // none; the session log and `/kortix/runtime/pending` carry what it held.
  'kortix.control.runtime_state': () => {},
};

interface TurnPayload {
  known?: boolean;
  turns?: SessionTurnObservation['turns'];
  last_ended?: SessionTurnObservation['last_ended'];
  recent_failures?: SessionTurnObservation['recent_failures'];
  can_stop?: boolean;
  working?: SessionWorkingVerdict;
}

/**
 * Did the runtime take the prompt sent under `messageId`, by this frame? Its turn is active, or it
 * ran to its end. Not while it is `delivering`, and not for an `abandoned`, `runtime_gone` or
 * `unknown` end: the server may deliver that prompt again.
 */
function frameKnowsSend(payload: TurnPayload, messageId: string): boolean {
  const ended = payload.last_ended;
  return (
    !!payload.turns?.some((turn) => turn.message_id === messageId && turn.state === 'active') ||
    (ended?.message_id === messageId && (ended.end_reason === 'completed' || ended.end_reason === 'failed'))
  );
}

/** The open turns, as one comparable key: which run a `can_stop` answer is about. */
function openTurnsKey(turns: SessionTurnObservation['turns'] | undefined): string {
  return (turns ?? []).map((turn) => turn.turn_token).sort().join(',');
}

interface SessionPayload {
  known?: boolean;
  title?: string | null;
  secrets_rev?: string;
  model_rev?: string;
}

interface RuntimePayload {
  sandbox_status?: string | null;
  external_id?: string | null;
  waking?: boolean;
  stop_reason?: string | null;
}

/** Is this a control type this SDK knows? A newer API may send one it does not. */
const isKnownControlFrameType = (type: string): type is SessionControlFrameType =>
  (SESSION_CONTROL_FRAME_TYPES as readonly string[]).includes(type);

/** Write one control frame where its poll used to land. Exported for tests. */
export function applySessionControlFrame(
  queryClient: QueryClient,
  projectId: string,
  sessionId: string,
  frame: SessionControlFrame,
  memory: FrameMemory,
  nowMs: number = Date.now(),
): void {
  // An unknown type comes from a newer API: ignored, as before.
  if (!isKnownControlFrameType(frame.type)) return;
  CONTROL_FRAME_APPLIERS[frame.type](queryClient, projectId, sessionId, frame, memory, nowMs);
}

function sameWorking(a: ProjectSession['working'], b: SessionWorkingVerdict): boolean {
  return (
    !!a &&
    a.state === b.state &&
    a.since === b.since &&
    a.turn_token === b.turn_token &&
    a.pending_delivery === b.pending_delivery
  );
}

/**
 * The board state that goes with a new working verdict, as the server derives
 * it (`apps/api/src/projects/lib/session-board.ts`) from what the frame says.
 * A row that waits for its person keeps `needs_input`; a settled row keeps its
 * state; a row that worked and stopped working reads how its turn ended, or
 * `idle` when the frame does not say. The next read of the row has the rest.
 */
function boardStateFor(
  row: ProjectSession,
  working: SessionWorkingVerdict,
  lastEnded: SessionTurnObservation['last_ended'],
): ProjectSession['board_state'] {
  const board = row.board_state;
  if (!board || board === 'needs_input') return board;
  if (working.state === 'working') return 'working';
  if (board !== 'working') return board;
  if (lastEnded?.end_reason === 'completed') return 'completed';
  if (lastEnded?.end_reason === 'failed' || lastEnded?.end_reason === 'runtime_gone') return 'failed';
  return 'idle';
}

/** Put the server's working verdict on every cached row of this session, with the board state that goes with it. No request. */
function patchCachedSessionWorking(
  queryClient: QueryClient,
  projectId: string,
  sessionId: string,
  working: SessionWorkingVerdict,
  lastEnded?: SessionTurnObservation['last_ended'],
): void {
  updateCachedWorkspaceSessions(queryClient, projectId, (rows) => {
    let changed = false;
    const next = rows.map((row) => {
      if (row.session_id !== sessionId) return row;
      const board = boardStateFor(row, working, lastEnded);
      if (sameWorking(row.working, working) && board === row.board_state) return row;
      changed = true;
      const patched: ProjectSession = { ...row, working: { ...working }, board_state: board };
      if (board === undefined) delete patched.board_state;
      if (row.work_state) patched.work_state = sessionWorkState({ board_state: board, working, status: row.status });
      return patched;
    });
    return changed ? next : rows;
  });
}

/** Put a server title on every cached row of this session. No request. */
export function patchCachedSessionTitle(
  queryClient: QueryClient,
  projectId: string,
  sessionId: string,
  title: string,
): void {
  const patchRow = <T,>(row: T): T => {
    if (!row || typeof row !== 'object') return row;
    const id = 'session_id' in row && typeof row.session_id === 'string' ? row.session_id : 'sessionId' in row ? row.sessionId : undefined;
    if (id !== sessionId) return row;
    // A user's own name for the session is the title; never overwrite it.
    if ('custom_name' in row && typeof row.custom_name === 'string' && row.custom_name.trim()) return row;
    return 'name' in row && row.name === title ? row : { ...row, name: title };
  };
  const update = (rows: ProjectSession[]): ProjectSession[] => {
    if (!Array.isArray(rows)) return rows;
    const next = rows.map(patchRow);
    return next.some((row, i) => row !== rows[i]) ? next : rows;
  };
  updateCachedWorkspaceSessions(queryClient, projectId, update);
  // Compatibility only: nested entries and legacy sessionId-only detail rows were
  // title targets before the canonical session-key filter existed. Do not widen it.
  for (const [key, data] of queryClient.getQueriesData({ queryKey: qk.project.sessionsScope(projectId) })) {
    const shaped = applyToCachedSessionShape(data, update);
    const next = shaped === data ? patchRow(data) : shaped;
    if (next !== data) queryClient.setQueryData(key, next);
  }
}

/** Feed the connection store from the server's frames. Exported for tests. */
export function applyRuntimeStatus(status: { state: 'up' | 'down'; reason: string | null; parked?: boolean }): void {
  if (status.state === 'down') {
    // Parked: the box is not running, and only a send resumes it. Anything
    // else is a transient attach failure the server retries on its own ladder.
    // The API decides it (`parked`); an older API sends only the reason.
    const parked = status.parked ?? isParkedRuntimeDownReason(status.reason);
    setSandboxStatus('connecting');
    setRuntimeHealth(false, undefined, status.reason, { parked });
    markInitialCheckDone();
  }
}

/** Is the runtime ready, by a pushed `/kortix/health` document? */
function runtimeHealthReady(health: Record<string, unknown>): boolean {
  const harness = health.harness as { ready?: unknown } | undefined;
  return health.status !== 'starting' && health.status !== 'down' && health.status !== 'error' && harness?.ready !== false;
}

export function applyRuntimeHealth(health: Record<string, unknown>): boolean {
  const harness = health.harness as { ready?: unknown; version?: unknown } | undefined;
  const ready = runtimeHealthReady(health);
  const version =
    typeof health.version === 'string'
      ? health.version
      : typeof harness?.version === 'string'
        ? harness.version
        : undefined;
  if (Array.isArray(health.capabilities)) {
    setRuntimeCapabilities(health.capabilities.filter((entry): entry is string => typeof entry === 'string'));
  }
  setRuntimeHealth(ready, version, ready ? null : typeof health.reason === 'string' ? health.reason : null);
  if (ready) setSandboxStatus('connected');
  markInitialCheckDone();
  return ready;
}

/** Mount the session's stream and apply what it says. See the module header. */
export function useSessionStream(
  projectId: string,
  sessionId: string,
  options: { enabled?: boolean; tabId?: string } = {},
): boolean {
  const queryClient = useQueryClient();
  const enabled = options.enabled !== false && !!projectId && !!sessionId;
  useEffect(() => {
    if (!enabled) return;
    const memory: { secretsRev?: string; runtimeKey?: string; runtimeReady?: boolean; modelRev?: string } = {};
    // The connection store is one per tab and describes the session that owns
    // it. Another mounted session's stream must not write its own box's state there.
    const key = sandboxConnectionKey(projectId, sessionId);
    const owns = () => sandboxConnectionAccepts(key);
    const syncStreamDriven = () => {
      if (owns()) setConnectionStreamDriven(sessionStreamConnected(projectId, sessionId));
    };
    // A change of channels keeps the connection: `onConnectionChange` stays quiet.
    const unsubscribe = subscribeSessionStreamConnections(syncStreamDriven);
    // A session that becomes the owner states its own stream at once.
    const unsubscribeOwner = subscribeSandboxConnectionOwner(syncStreamDriven);
    const stream = openSessionStream({
      projectId,
      sessionId,
      runtime: true,
      ...(options.tabId ? { tabId: options.tabId } : {}),
      onControl: (frame) => {
        applySessionControlFrame(queryClient, projectId, sessionId, frame, memory);
        syncStreamDriven();
      },
      onRuntimeStatus: (status) => {
        if (status.state === 'down') memory.runtimeReady = false;
        if (owns()) applyRuntimeStatus(status);
      },
      onRuntimeHealth: (health) => {
        const ready = owns() ? applyRuntimeHealth(health) : runtimeHealthReady(health);
        // The runtime answering is what moves `/start` to `ready`: re-read it
        // now instead of waiting on its long-poll.
        if (ready && memory.runtimeReady === false) {
          void queryClient.invalidateQueries({ queryKey: sessionStartKey(projectId, sessionId) });
        }
        memory.runtimeReady = ready;
      },
      onConnectionChange: syncStreamDriven,
    });
    return () => {
      unsubscribe();
      unsubscribeOwner();
      stream.close();
      if (owns()) setConnectionStreamDriven(false);
    };
  }, [enabled, projectId, sessionId, queryClient, options.tabId]);
  return useSessionStreamConnected(projectId, sessionId);
}
