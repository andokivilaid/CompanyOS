'use client';

/**
 * The session list and session records come from the session log the client already holds (its
 * thread heads, `runtime.log.v1`), never from the box's OpenCode-shaped routes. The rows keep the compatibility `Session` shape the session hooks have always answered.
 */
import type { UseQueryResult } from '@tanstack/react-query';
import type { Session } from '../../core/runtime/runtime-types';
import type { SessionLogState } from '../../core/session-log/store';

const time = (iso: string | null | undefined): number => {
  const ms = iso ? Date.parse(iso) : Number.NaN;
  return Number.isFinite(ms) ? ms : 0;
};

function rowFromHead(log: SessionLogState, head: SessionLogState['threads'][string]): Session {
  const last = log.messages[head.thread_id]?.at(-1);
  const created = time(head.created_at);
  const root = head.parent_thread_id === null;
  return {
    id: head.thread_id,
    slug: head.thread_id,
    projectID: '',
    directory: '',
    version: '',
    title: head.title ?? (root ? (log.session.title ?? '') : ''),
    ...(root ? {} : { parentID: head.parent_thread_id! }),
    ...(head.agent ? { agent: head.agent } : {}),
    time: { created, updated: Math.max(created, time(last?.completed_at ?? last?.created_at)) },
  };
}

/** Every thread the held logs name, as `Session` rows, newest activity first. */
export function logSessionRows(logs: Readonly<Record<string, SessionLogState | undefined>>): Session[] {
  const rows: Session[] = [];
  for (const log of Object.values(logs)) {
    if (!log) continue;
    for (const head of Object.values(log.threads)) {
      rows.push(rowFromHead(log, head));
    }
  }
  return rows.sort((a, b) => b.time.updated - a.time.updated);
}

/** One thread row by `sessionId` across the held logs, or `null` if not held. */
export function logSessionRow(
  logs: Readonly<Record<string, SessionLogState | undefined>>,
  sessionId: string,
): Session | null {
  if (!sessionId) return null;
  for (const log of Object.values(logs)) {
    const head = log?.threads[sessionId];
    if (log && head) return rowFromHead(log, head);
  }
  return null;
}

/** Structural equality for `Session` rows derived from session-log thread heads. */
export function sameSessionRow(a: Session | null | undefined, b: Session | null | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.id === b.id &&
    a.title === b.title &&
    a.parentID === b.parentID &&
    (a as { agent?: string }).agent === (b as { agent?: string }).agent &&
    a.time.created === b.time.created &&
    a.time.updated === b.time.updated
  );
}

/** Structural equality for `logSessionRows` arrays so token deltas keep array identity stable. */
export function sameSessionRows(
  a: readonly Session[] | null | undefined,
  b: readonly Session[] | null | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (!sameSessionRow(a[i], b[i])) return false;
  }
  return true;
}

/** A query result that answers `data` as a settled success: the log is already in the client. */
export function settledFromLog<T>(query: UseQueryResult<T>, data: T): UseQueryResult<T> {
  return {
    ...query,
    data,
    error: null,
    status: 'success',
    fetchStatus: 'idle',
    isSuccess: true,
    isError: false,
    isPending: false,
    isLoading: false,
    isLoadingError: false,
    isRefetchError: false,
    isFetched: true,
    isFetchedAfterMount: true,
    isFetching: false,
    isRefetching: false,
    isPlaceholderData: false,
  } as UseQueryResult<T>;
}
