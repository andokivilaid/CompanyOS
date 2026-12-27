'use client';

/**
 * The session's outcomes, computed ONCE.
 *
 * Not a per-turn hook, deliberately. `session-chat.tsx` carries an explicit
 * warning that its turn component re-renders ~60×/second while a response
 * streams, and that ~28 `useMemo`s hang off each render. A `useChangeRequests`
 * call inside the turn would multiply one network cache read by every turn in
 * the transcript, on every frame.
 *
 * So: one query here, one anchor pass here, and `useTurnOutcomes` returns a
 * slice by key. The slice identity is stable while the outcome set is
 * unchanged, so a turn that has no outcomes re-renders no differently than it
 * does today.
 *
 * ## Why this hook and not the SDK's
 *
 * Two hooks named `useChangeRequests` exist, and they populate DIFFERENT React
 * Query caches:
 *
 * - `@kortix/sdk/react` keys on `['project-change-requests', projectId, status]`
 * - `@/features/project-files/hooks/use-change-requests` keys on
 *   `['project-files', 'change-requests', projectId, 'list', status]`
 *
 * `ChangeRequestDetailDialog` — the modal this card opens — mutates through the
 * project-files hook, and its `useInvalidateAll` (use-change-requests.ts:237)
 * invalidates `changeRequestKeys.project(projectId)` and nothing under
 * `project-change-requests`. Read the SDK cache here and a card would still
 * say "Waiting for you" after the user merged the change request in the dialog
 * two inches above it.
 *
 * That is exactly the failure this whole feature exists to prevent — "the
 * status is a lie the moment it is written" is the first line of the spec's
 * problem statement. So the provider reads the cache the mutations invalidate.
 *
 * The consequence: this provider must sit inside a `ProjectFilesProvider`,
 * because the hook takes its project id from that context rather than a
 * parameter. Task 5 mounts it.
 */

import { useQueryClient } from '@tanstack/react-query';
import { useTranslations } from '../../i18n';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from 'react';

import type { ChangeRequest } from '@kortix/sdk';

import { useProjectContext } from '../../files/project/context';
// NOT `@kortix/sdk/react`'s change-request hook. See the note above — this is
// a cache-coherence requirement, not a style preference.
import {
  changeRequestKeys,
  invalidateTurnChangeRequestReads,
  useSessionChangeRequests,
} from '../../files/project/hooks/use-change-requests';

import { usePublishSessionChangeRequests } from './session-outcomes-bridge';
import { useProjectCan } from '../../internal/lib/use-project-can';
import { PROJECT_ACTIONS } from '../../internal/lib/project-actions';
import { anchorOutcomes, type TurnSpan } from './anchor-outcomes';
import { changeRequestOutcomes } from './change-request-outcomes';
import { changeRequestsAwaitingPerson } from './change-requests-awaiting-person';
import type { Outcome } from '../../internal/outcomes/outcome-types';

interface OutcomesStore {
  get: (turnKey: string) => Outcome[];
  subscribe: (listener: () => void) => () => void;
  onOpen: (outcome: Outcome) => void;
}

const EMPTY: Outcome[] = [];
const OutcomesContext = createContext<OutcomesStore | null>(null);

function sameOutcomeSlice(a: Outcome[], b: Outcome[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/** A change request the agent opens as its turn closes can land after the
 *  turn-end read: read once more after this delay. */
const CHANGE_REQUEST_SETTLE_MS = 2_500;

export function SessionOutcomesProvider({
  projectSessionId,
  turnSpans,
  busy,
  onOpen,
  children,
  onJump,
  jumping,
  onAwaitingPersonChange,
}: {
  /** The git session id a change request records as `origin_session_id`. */
  projectSessionId: string | undefined;
  turnSpans: TurnSpan[];
  /** The session is working. Its end re-reads the change requests. */
  busy: boolean;
  onOpen: (outcome: Outcome) => void;
  children: ReactNode;
  onJump: (resolveTurn: () => string | undefined, createdAt: number) => Promise<void>;
  jumping: boolean;
  /** The requests that wait on a person, for the card docked on the chat input,
   *  which sits outside this provider. A stable array while nothing changed. */
  onAwaitingPersonChange?: (requests: ChangeRequest[]) => void;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  // No `projectId` argument: this hook reads it from `ProjectFilesProvider`,
  // which is what keeps it on the same cache entry the dialog invalidates.
  // `'all'` because a merged or closed change request is still an outcome of
  // the turn that produced it — it just reads "Applied" or "Closed".
  // Only THIS session's change requests, filtered by the server; the key sits
  // under the project-files list scope the dialog's mutations invalidate.
  const projectId = useProjectContext()?.projectId;
  const { allowed } = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_GITOPS_READ);
  const { data } = useSessionChangeRequests(projectSessionId, { refetchInterval: busy ? 5_000 : 60_000, enabled: allowed });
  const requests = useMemo(() => allowed ? (data?.change_requests ?? []) : [], [allowed, data?.change_requests]);
  useRefreshChangeRequestsOnTurnEnd(busy, projectSessionId);

  const awaitingPerson = useMemo(
    () => changeRequestsAwaitingPerson(requests, projectSessionId),
    [requests, projectSessionId],
  );
  useEffect(() => {
    onAwaitingPersonChange?.(awaitingPerson);
  }, [awaitingPerson, onAwaitingPersonChange]);

  const all = useMemo(
    // Change requests are the only outcome a turn produces. The derived
    // pipeline (files, schedules, background tasks, connector links) was built
    // and removed — see `OutcomeKind` for why each one could not be tied to the
    // turn that showed it.
    () => changeRequestOutcomes(requests, projectSessionId, tI18nComplete),
    [requests, projectSessionId, tI18nComplete],
  );

  const byTurn = useMemo(() => anchorOutcomes(all, turnSpans), [all, turnSpans]);

  const anchorsRef = useRef(byTurn);
  const stableSlicesRef = useRef<Map<string, Outcome[]>>(new Map());
  const listenersRef = useRef<Set<() => void>>(new Set());
  const onOpenRef = useRef(onOpen);
  onOpenRef.current = onOpen;

  // Synchronize external store slices so every turn subscribes strictly to its
  // own `turnKey` via `useSyncExternalStore` — turns with no change (including
  // all turns with `EMPTY`) experience 0 re-renders when `turnSpans` or change
  // requests update.
  useLayoutEffect(() => {
    anchorsRef.current = byTurn;
    const prevSlices = stableSlicesRef.current;
    const nextSlices = new Map<string, Outcome[]>();
    let anyChanged = false;
    for (const [key, list] of byTurn) {
      const prev = prevSlices.get(key);
      if (prev && sameOutcomeSlice(prev, list)) {
        nextSlices.set(key, prev);
      } else {
        nextSlices.set(key, list);
        anyChanged = true;
      }
    }
    if (!anyChanged && prevSlices.size !== nextSlices.size) anyChanged = true;
    stableSlicesRef.current = nextSlices;
    if (anyChanged) {
      for (const listener of listenersRef.current) listener();
    }
  }, [byTurn]);

  const publish = usePublishSessionChangeRequests();
  const panelValue = useMemo(() => ({
    requests,
    onOpen: (crId: string) => {
      const outcome = all.find((item) => item.id === `cr:${crId}`);
      // Rows open this request, not a superseding request's detail.
      if (outcome) onOpen({ ...outcome, action: { ...outcome.action, target: crId } });
    },
    onJump: (crId: string) => onJump(() => {
      for (const [key, outcomes] of anchorsRef.current) {
        if (outcomes.some((item) => item.id === `cr:${crId}`)) return key;
      }
      return undefined;
    }, Date.parse(requests.find((cr) => cr.cr_id === crId)?.created_at ?? '')),
    jumping,
  }), [requests, all, onOpen, onJump, jumping]);
  useEffect(() => {
    publish?.(panelValue);
    return () => publish?.(null);
  }, [publish, panelValue]);

  const store = useMemo<OutcomesStore>(
    () => ({
      get: (turnKey: string) => stableSlicesRef.current.get(turnKey) ?? anchorsRef.current.get(turnKey) ?? EMPTY,
      subscribe: (listener: () => void) => {
        listenersRef.current.add(listener);
        return () => {
          listenersRef.current.delete(listener);
        };
      },
      onOpen: (outcome: Outcome) => onOpenRef.current(outcome),
    }),
    [],
  );

  return <OutcomesContext.Provider value={store}>{children}</OutcomesContext.Provider>;
}

/**
 * The agent opens and closes change requests from its sandbox, and nothing
 * tells the browser. Without this, the cards and the sidebar kept a closed
 * proposal as "Review" and missed a new one until the 60 s poll or a reload
 * (KRTX-3009, KRTX-3010). Only the busy -> idle edge reads: mounting an idle
 * session already fetches.
 */
function useRefreshChangeRequestsOnTurnEnd(busy: boolean, sessionId: string | undefined): void {
  const qc = useQueryClient();
  const projectId = useProjectContext()?.projectId ?? '';
  // Now: this session's cards. After the settle delay, once, while the session
  // stays idle: the cards again, the sidebar list and the review summary. A
  // busy flicker cancels the settle read, so it costs only the cards' read.
  const refreshCards = useCallback(() => {
    if (projectId && sessionId) void qc.invalidateQueries({ queryKey: changeRequestKeys.sessionList(projectId, sessionId), exact: true });
  }, [qc, projectId, sessionId]);
  const refreshAll = useCallback(
    () => invalidateTurnChangeRequestReads(qc, projectId, sessionId),
    [qc, projectId, sessionId],
  );
  const wasBusy = useRef(busy);
  useEffect(() => {
    const ended = wasBusy.current && !busy;
    wasBusy.current = busy;
    if (!ended) return;
    refreshCards();
    const timer = setTimeout(refreshAll, CHANGE_REQUEST_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [busy, refreshCards, refreshAll]);
}

const noopSubscribe = () => () => {};

/** A turn's outcomes, oldest first. Subscribes only to this turn's slice so
 *  other turns never re-render when turnSpans or change requests update. */
export function useTurnOutcomes(turnKey: string): Outcome[] {
  const store = useContext(OutcomesContext);
  const read = () => (store ? store.get(turnKey) : EMPTY);
  // The server render reads the same slice: a server render must draw the outcome card as before.
  return useSyncExternalStore(store ? store.subscribe : noopSubscribe, read, read);
}

export function useOutcomeOpen(): (outcome: Outcome) => void {
  const store = useContext(OutcomesContext);
  return store?.onOpen ?? noop;
}

const noop = () => {};
