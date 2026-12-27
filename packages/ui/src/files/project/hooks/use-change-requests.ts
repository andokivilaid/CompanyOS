'use client';

import { ApiError } from '@kortix/sdk';
import { gitStatusKeys } from '../../runtime/hooks/use-git-status';
import { qk } from '@kortix/sdk/react';
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type InfiniteData,
  type QueryClient,
} from '@tanstack/react-query';
import { useCallback } from 'react';
import {
  createChangeRequest,
  fetchChangeRequest,
  fetchChangeRequestDiffWithRevision,
  fetchChangeRequestMergePreview,
  fetchChangeRequests,
  fetchVersionDiff,
  performClose,
  performMerge,
  performReopen,
  performRequestChanges,
  performRevert,
  type ChangeRequest,
  type ChangeRequestDetailResponse,
  type ChangeRequestDiffResponse,
  type ChangeRequestDiffWithRevision,
  type ChangeRequestMergePreview,
  type ChangeRequestMergeResponse,
  type ChangeRequestRevertResponse,
  type ChangeRequestStatus,
  type VersionDiffPreview,
} from '../api/change-requests';
import { changeRequestKeys } from '../../../internal/lib/change-request-keys';
import { useProjectContext } from '../context';
import { branchKeys } from './use-branches';
import { commitKeys } from './use-commits';

export { changeRequestKeys };

/**
 * `useVersionDiff`'s key family — kept local (not exported elsewhere) since
 * this is its only reader/invalidator.
 */
const versionDiffKeys = {
  project: (projectId: string) => ['project-files', 'version-diff', projectId] as const,
  diff: (projectId: string, from: string, into: string) =>
    ['project-files', 'version-diff', projectId, from, into] as const,
  idle: ['project-files', 'version-diff', 'idle'] as const,
};

/**
 * The `ChangeRequest` for `crId` already sitting in a cached LIST response.
 *
 * `ChangeRequestDetailResponse` is `{ change_request: ChangeRequest }` and the
 * list endpoint returns those very objects — same server, same shape, one
 * request earlier. So a CR opened from a loaded list needs no round trip to
 * paint; the detail fetch becomes a background refresh instead of a gate.
 *
 * Scans every status bucket (`open` / `merged` / `closed` / `all`), because the
 * panel's filter decides which list is populated and a CR can be reached from
 * more than one of them. The panel's own entry is paged (`useChangeRequestPages`,
 * `{ pages, pageParams }`) and sits in the same scope, so both shapes count.
 */
export type ChangeRequestList = { change_requests: ChangeRequest[] };
export type CachedListEntry = readonly [
  readonly unknown[],
  ChangeRequestList | InfiniteData<ChangeRequestList> | undefined,
];

/**
 * Find `crId` in a set of cached list responses, and say WHICH list it came
 * from.
 *
 * Pure so the lookup can be tested without a QueryClient. The key matters as
 * much as the hit: the seed's `initialDataUpdatedAt` has to be that list's
 * timestamp (see the caller), so the function that finds the row is the one
 * that must report where it found it.
 */
export function findCachedChangeRequest(
  entries: readonly CachedListEntry[],
  crId: string,
): { cr: ChangeRequest; key: readonly unknown[] } | undefined {
  if (!crId) return undefined;
  for (const [key, data] of entries) {
    const rows = !data
      ? []
      : 'pages' in data
        ? data.pages.flatMap((page) => page.change_requests)
        : data.change_requests;
    // This only saves a wait: a list in another shape is a miss, never a crash of the page.
    const cr = rows?.find((row) => row.cr_id === crId);
    if (cr) return { cr, key };
  }
  return undefined;
}

function cachedChangeRequest(
  qc: ReturnType<typeof useQueryClient>,
  projectId: string,
  crId: string,
): { data: ChangeRequestDetailResponse; updatedAt: number } | undefined {
  if (!projectId || !crId) return undefined;
  const hit = findCachedChangeRequest(
    qc.getQueriesData<CachedListEntry[1]>({
      queryKey: changeRequestKeys.listScope(projectId),
    }),
    crId,
  );
  if (!hit) return undefined;
  return {
    data: { change_request: hit.cr },
    // The LIST's timestamp, not `Date.now()`. Passing "fresh right now" would
    // suppress the background refetch for `staleTime`, so a CR whose status
    // changed server-side would show the stale row until the poll caught up.
    updatedAt: qc.getQueryState(hit.key)?.dataUpdatedAt ?? 0,
  };
}

/**
 * Warm a change request's detail + diff before it is opened.
 *
 * The diff is the expensive half and the only thing the dialog genuinely has
 * to wait for, so starting it on pointer-enter buys the ~150-300ms of hover
 * before the click lands. Both are plain `prefetchQuery` calls: they respect
 * `staleTime`, so re-hovering the same row costs nothing.
 */
export function usePrefetchChangeRequest() {
  const qc = useQueryClient();
  const ctx = useProjectContext();
  const projectId = ctx?.projectId ?? '';
  return (crId: string, options?: { mergePreview?: boolean; headRef?: string }) => {
    if (!projectId || !crId) return;
    void qc.prefetchQuery({
      queryKey: changeRequestKeys.detail(projectId, crId),
      queryFn: () => fetchChangeRequest(projectId, crId),
      staleTime: 5_000,
    });
    void qc.prefetchQuery({
      queryKey: changeRequestKeys.diff(projectId, crId),
      queryFn: () => readDiffWithRevision(qc, projectId, crId, options?.headRef),
      staleTime: DIFF_STALE_MS,
    });
    // Review's Merge waits on this check: an open change asks for it too.
    if (options?.mergePreview) {
      void qc.prefetchQuery({
        queryKey: changeRequestKeys.preview(projectId, crId),
        queryFn: () => fetchChangeRequestMergePreview(projectId, crId),
        staleTime: 10_000,
      });
    }
  };
}

/**
 * How many open change requests the count badge and the command palette read
 * (one shared entry). `CountBadge` shows 99+ above 99, so 100 rows keep the
 * badge exact while the read stays bounded (KRTX-2316).
 */
export const OPEN_CHANGE_REQUESTS_LIMIT = 100;

/** The key and read of that shared entry. Every reader spreads this: a reader
 *  with its own `queryFn` and no limit writes a 50-row page over the others. */
export const openChangeRequestListQuery = (projectId: string) => ({
  queryKey: changeRequestKeys.list(projectId, 'open'),
  queryFn: () => fetchChangeRequests(projectId, 'open', { limit: OPEN_CHANGE_REQUESTS_LIMIT }),
});

/** The open change requests the count badge reads (`OPEN_CHANGE_REQUESTS_LIMIT`). */
export function useOpenChangeRequestList(options?: { refetchInterval?: number }) {
  const ctx = useProjectContext();
  const projectId = ctx?.projectId ?? '';
  return useQuery<{ change_requests: ChangeRequest[] }>({
    ...openChangeRequestListQuery(projectId),
    enabled: Boolean(projectId),
    staleTime: 5_000,
    refetchInterval: options?.refetchInterval,
  });
}

/**
 * One status of the project's change requests, a page (50) at a time: the
 * panel loads the next with `fetchNextPage` while `hasNextPage` is true.
 */
export function useChangeRequestPages(
  status: ChangeRequestStatus | 'all' = 'all',
  options?: { enabled?: boolean; refetchInterval?: number },
) {
  const ctx = useProjectContext();
  const projectId = ctx?.projectId ?? '';
  return useInfiniteQuery({
    queryKey: [...changeRequestKeys.list(projectId, status), 'pages'],
    queryFn: ({ pageParam }) => fetchChangeRequests(projectId, status, { cursor: pageParam }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.next_cursor ?? undefined,
    enabled: Boolean(projectId) && options?.enabled !== false,
    staleTime: 5_000,
    refetchInterval: options?.refetchInterval,
  });
}

/**
 * The change requests ONE session opened, filtered by the server. A session's
 * outcome cards poll this every 60 s per open thread; the unfiltered project
 * list they used to poll measured 565 KB on prod.
 */
export function useSessionChangeRequests(
  sessionId: string | undefined,
  options?: { refetchInterval?: number; enabled?: boolean },
) {
  const ctx = useProjectContext();
  const projectId = ctx?.projectId ?? '';
  return useQuery<{ change_requests: ChangeRequest[] }>({
    queryKey: changeRequestKeys.sessionList(projectId, sessionId ?? ''),
    queryFn: async () => {
      const change_requests: ChangeRequest[] = [];
      let cursor: string | undefined;
      do {
        const page = await fetchChangeRequests(projectId, 'all', { originSessionId: sessionId, cursor });
        change_requests.push(...page.change_requests);
        cursor = page.next_cursor ?? undefined;
      } while (cursor);
      return { change_requests };
    },
    enabled: Boolean(projectId) && Boolean(sessionId) && options?.enabled !== false,
    staleTime: 5_000,
    refetchInterval: options?.refetchInterval,
  });
}

/**
 * How often an open detail reads its change request again by itself. Web
 * turns refetch-on-focus off, so this is how a card sees a change made
 * elsewhere.
 *
 * - No data yet (the first read has not answered, or it failed): 8 s.
 * - Open: 8 s. A push, a conflict or an auto-merge run changes it often.
 * - Merged and not reverted: 60 s. Another person or an agent can revert it
 *   from another client; that is rare, so a slow read is enough.
 * - Closed: 60 s. Another client can reopen it (the reopen route takes only
 *   a closed request).
 * - Reverted: never. A revert happens once, and nothing reopens a merged
 *   request.
 */
function changeRequestPollMs(cr: ChangeRequest | undefined): number | false {
  if (!cr || cr.status === 'open') return 8_000;
  if (cr.status === 'merged' && cr.revert) return false;
  return 60_000;
}

/** How long a read diff stays fresh. */
const DIFF_STALE_MS = 10_000;

/**
 * The diff of `crId` and the revision an accept of it names (Drive-style
 * Access Plan A6.9). The SDK reads the change request BEFORE the diff, so the
 * revision is never newer than the diff on screen: a merge that names it
 * accepts what the person reviewed, or answers 409 `suggestion_changed`.
 *
 * A cached record (a detail, or a list row of any age) gives the `head_ref`:
 * a git change request never becomes held, so its diff reads alone and pairs
 * no revision. With no cached record, a git `headRef` (the caller's Review
 * item carries it) gives it instead: the diff starts at once, beside the
 * record read, which joins the pane's own detail query (one request). A failed
 * record read still fails the diff, as when the record was read first. A held
 * change, one with neither, or one whose record read failed (a retry of this
 * query: the detail query already spent its own retries) reads its record
 * first. A refetch of this query reads both again, as one pair.
 */
async function readDiffWithRevision(
  qc: QueryClient,
  projectId: string,
  crId: string,
  headRef?: string,
): Promise<ChangeRequestDiffWithRevision> {
  const detailKey = changeRequestKeys.detail(projectId, crId);
  const cached =
    qc.getQueryData<ChangeRequestDetailResponse>(detailKey)?.change_request ??
    cachedChangeRequest(qc, projectId, crId)?.data.change_request;
  if (cached || !headRef || headRef.startsWith('held:') || qc.getQueryState(detailKey)?.status === 'error') {
    return fetchChangeRequestDiffWithRevision(projectId, crId, cached?.head_ref);
  }
  const [read] = await Promise.all([
    fetchChangeRequestDiffWithRevision(projectId, crId, headRef),
    qc.fetchQuery({
      queryKey: detailKey,
      queryFn: () => fetchChangeRequest(projectId, crId),
      staleTime: 5_000,
    }),
  ]);
  return read;
}

/**
 * The revision paired with the diff on screen for `crId`: the one an accept
 * names. Read from the diff the person sees, never fetched at the click.
 * Undefined before the diff is read, and for a change request with none.
 */
export function reviewedRevision(qc: QueryClient, projectId: string, crId: string): number | undefined {
  return qc.getQueryData<ChangeRequestDiffWithRevision>(changeRequestKeys.diff(projectId, crId))?.revision;
}

/**
 * `reviewedRevision` for this project, as a reader: a control that sends its
 * verdict later (the swipe deck's Undo window) captures the revision when the
 * person decides, and merges with it (`ReviewedMerge`).
 */
export function useReviewedRevision(): (crId: string) => number | undefined {
  const ctx = useProjectContext();
  const qc = useQueryClient();
  const projectId = ctx?.projectId ?? '';
  return useCallback((crId: string) => reviewedRevision(qc, projectId, crId), [qc, projectId]);
}

/**
 * A merge that names the revision captured when the person decided. Undefined
 * sends `{}`: the cache is not read again.
 */
export interface ReviewedMerge {
  crId: string;
  expectedRevision: number | undefined;
}

/**
 * A file read at `ref` failed with `error`. A 404 at a held change's
 * `files_ref` means a later write changed it: read the change and its diff
 * again, which name the new ref. Any other failure reads nothing.
 */
export function rereadMovedHeldChange(qc: QueryClient, projectId: string, ref: string, error: unknown): void {
  const crId = /^held:([^:]+):/.exec(ref)?.[1];
  if (crId && error instanceof ApiError && error.status === 404) void qc.invalidateQueries({ queryKey: changeRequestKeys.detail(projectId, crId) });
}

/** `useChangeRequestDiff` hands its readers the diff; the revision stays in the cache entry. */
const selectDiff = (read: ChangeRequestDiffWithRevision): ChangeRequestDiffResponse => read.diff;

/**
 * `poll: false` stops the reads `changeRequestPollMs` would make by itself (a
 * card off screen); the first read and every invalidation still read.
 */
export function useChangeRequest(crId: string | null, options?: { enabled?: boolean; poll?: boolean }) {
  const ctx = useProjectContext();
  const qc = useQueryClient();
  const projectId = ctx?.projectId ?? '';
  const seed = crId ? cachedChangeRequest(qc, projectId, crId) : undefined;
  return useQuery<ChangeRequestDetailResponse>({
    queryKey: crId
      ? changeRequestKeys.detail(projectId, crId)
      : ['project-files', 'change-requests', 'idle'],
    queryFn: () => fetchChangeRequest(projectId, crId as string),
    enabled: Boolean(projectId && crId) && options?.enabled !== false,
    staleTime: 5_000,
    refetchInterval: (query) => (options?.poll === false ? false : changeRequestPollMs(query.state.data?.change_request)),
    // Opening a CR from the panel paints its header on the click frame. The
    // dialog's merge-preview query is gated on `status === 'open'`, so this
    // also breaks a detail -> preview waterfall into two parallel requests.
    initialData: seed?.data,
    initialDataUpdatedAt: seed?.updatedAt,
  });
}

/**
 * The diff of `crId`. Its cache entry also holds the revision an accept names
 * (`readDiffWithRevision`); `useMergeChangeRequest` reads it from there.
 * `headRef`: the change request's `head_ref` when the caller already knows it
 * (a Review item); a git one lets a cold diff skip reading the record first.
 */
export function useChangeRequestDiff(crId: string | null, headRef?: string, options?: { enabled?: boolean }) {
  const ctx = useProjectContext();
  const qc = useQueryClient();
  const projectId = ctx?.projectId ?? '';
  return useQuery<ChangeRequestDiffWithRevision, Error, ChangeRequestDiffResponse>({
    queryKey: crId
      ? changeRequestKeys.diff(projectId, crId)
      : ['project-files', 'change-requests', 'diff', 'idle'],
    queryFn: () => readDiffWithRevision(qc, projectId, crId as string, headRef),
    enabled: Boolean(projectId && crId) && options?.enabled !== false,
    staleTime: DIFF_STALE_MS,
    select: selectDiff,
  });
}

/**
 * Live diff preview between two refs — used by the Open-CR dialog so the
 * user sees "X files changed" (or "no changes") before submitting. Cheap
 * server-side query that does NOT create a CR.
 */
export function useVersionDiff(
  input: { from: string; into: string } | null,
  options?: { enabled?: boolean; projectId?: string },
) {
  const ctx = useProjectContext();
  const projectId = options?.projectId ?? ctx?.projectId ?? '';
  const canRun = Boolean(projectId && input?.from && input?.into);
  return useQuery<VersionDiffPreview>({
    queryKey: canRun
      ? versionDiffKeys.diff(projectId, input!.from, input!.into)
      : versionDiffKeys.idle,
    queryFn: () => fetchVersionDiff(projectId, input!),
    enabled: canRun && options?.enabled !== false,
    staleTime: 10_000,
  });
}

/**
 * Whether `crId` merges now. While it conflicts it is read again every 8 s: the
 * agent resolves it in its session, and nothing else tells this page.
 * `poll: false` stops that (a card off screen).
 */
export function useChangeRequestMergePreview(crId: string | null, enabled = true, poll = true) {
  const ctx = useProjectContext();
  const projectId = ctx?.projectId ?? '';
  return useQuery<ChangeRequestMergePreview>({
    queryKey: crId
      ? changeRequestKeys.preview(projectId, crId)
      : ['project-files', 'change-requests', 'preview', 'idle'],
    queryFn: () => fetchChangeRequestMergePreview(projectId, crId as string),
    enabled: Boolean(projectId && crId) && enabled,
    staleTime: 10_000,
    refetchInterval: ({ state: { data } }) => (poll && data && !data.is_up_to_date && !data.can_merge ? 8_000 : false),
  });
}

/**
 * Marks every change-request read of one project stale: each list (the
 * session's outcome cards, the sidebar brief), each detail, and the review
 * summary behind the sidebar's "Needs you" count. Called at turn end, because
 * an agent opens and closes change requests from its sandbox through the REST
 * API and the browser is not told (KRTX-3009, KRTX-3010).
 */
export function invalidateChangeRequestReads(qc: QueryClient, projectId: string): void {
  if (!projectId) return;
  qc.invalidateQueries({ queryKey: changeRequestKeys.project(projectId) });
  qc.invalidateQueries({ queryKey: qk.project.reviewSummary(projectId) });
}

/**
 * What one session's turn can change: that session's change requests (its
 * outcome cards), the sidebar's recent list and the review summary. Not the
 * project's other lists, details or diffs: a turn-end read of the whole
 * project prefix, twice per busy -> idle edge, read the sidebar's 36 KB list
 * 12-17 times a turn.
 */
export function invalidateTurnChangeRequestReads(qc: QueryClient, projectId: string, sessionId: string | undefined): void {
  if (!projectId) return;
  if (sessionId) qc.invalidateQueries({ queryKey: changeRequestKeys.sessionList(projectId, sessionId), exact: true });
  qc.invalidateQueries({ queryKey: changeRequestKeys.sidebarRecent(projectId), exact: true });
  qc.invalidateQueries({ queryKey: qk.project.reviewSummary(projectId) });
}

/**
 * Invalidates every CR query for the active project — used after open / merge
 * / close / reopen so all panels and detail views re-fetch.
 */
export function invalidateAfterChangeRequestWrite(qc: QueryClient, projectId: string): void {
  invalidateChangeRequestReads(qc, projectId);
  // The Review lists and what waits on each person name it too.
  qc.invalidateQueries({ queryKey: qk.project.reviewItemsScope(projectId) });
  qc.invalidateQueries({ queryKey: qk.project.needsYou(projectId) });
  // Branches list shows ahead/behind that may shift after a merge.
  qc.invalidateQueries({ queryKey: branchKeys.list(projectId) });
  // The merge commit lands on the default branch — commit list goes stale.
  qc.invalidateQueries({ queryKey: commitKeys.project(projectId) });
  // Whether this version still differs from its base changes the moment a CR
  // merges — refresh the "Alternate version of main · N changes" banner
  // (git-status, which is otherwise sticky and never re-fetches on its own),
  // the live version-diff preview, and the cached session row (base_ref etc.).
  qc.invalidateQueries({ queryKey: gitStatusKeys.all });
  qc.invalidateQueries({ queryKey: versionDiffKeys.project(projectId) });
  // Every individual git-connected session under this project — a CR
  // landing on the base ref can change what `getProjectSession` returns
  // (base_ref etc.) for any of them. sessionsScope is the shared prefix
  // that reaches the sessions list AND every qk.project.session(id, sid)
  // entry in one call; there is no "every session, not the list" prefix to
  // narrow to, so this deliberately also refreshes the sessions list.
  qc.invalidateQueries({ queryKey: qk.project.sessionsScope(projectId) });
  // Landing a CR on the base ref is the one thing that happens INSIDE the app
  // that can make an open session's compiled agent config stale. The
  // freshness query is deliberately not polled — this is what tells it to
  // look again, so the chip appears on merge rather than on next focus.
  qc.invalidateQueries({ queryKey: ['session-config', projectId] });
  // A merged CR can rewrite kortix.yaml: add or remove agents and change
  // `default_agent`. Both live in the project detail entry, and the composer's
  // agent list sits under it (`[...detail, 'agents']`), so New session kept
  // offering removed agents until a reload (KRTX-3012).
  qc.invalidateQueries({ queryKey: qk.project.detail(projectId) });
}

function useInvalidateAll(projectIdArg?: string) {
  const qc = useQueryClient();
  const ctx = useProjectContext();
  const projectId = projectIdArg ?? ctx?.projectId ?? '';
  return () => invalidateAfterChangeRequestWrite(qc, projectId);
}

export function useOpenChangeRequest(options?: { projectId?: string }) {
  const ctx = useProjectContext();
  const projectId = options?.projectId ?? ctx?.projectId ?? '';
  const invalidate = useInvalidateAll(projectId);
  return useMutation<
    ChangeRequest,
    Error,
    {
      title: string;
      description?: string;
      head_ref: string;
      base_ref?: string;
      session_id?: string;
    }
  >({
    mutationFn: (input) => createChangeRequest(projectId, input),
    onSuccess: invalidate,
  });
}

/**
 * Merge a change request; for a held change, accept it. The merge names the
 * revision paired with the diff on screen (`reviewedRevision`), never one read
 * at the click; a change request with none sends `{}`, as before. A
 * `ReviewedMerge` names the revision its caller captured instead.
 *
 * A refusal means the change is not what the page shows (a conflict, another
 * merge, a newer revision: `isSuggestionReviewStale`): every change request
 * read of the project is read again, the record before its diff, so the next
 * accept names the revision the new diff shows. Each caller says why.
 * The handler also keeps the QueryClient's default mutation `onError` from
 * adding a second, generic toast: every caller shows its own.
 */
export function useMergeChangeRequest() {
  const ctx = useProjectContext();
  const qc = useQueryClient();
  const projectId = ctx?.projectId ?? '';
  const invalidate = useInvalidateAll();
  return useMutation<ChangeRequestMergeResponse, Error, string | ReviewedMerge>({
    mutationFn: (target) =>
      typeof target === 'string'
        ? performMerge(projectId, target, reviewedRevision(qc, projectId, target))
        : performMerge(projectId, target.crId, target.expectedRevision),
    onSuccess: invalidate,
    onError: () => invalidateChangeRequestReads(qc, projectId),
  });
}

/**
 * Revert a merged change request (`POST …/revert`). The answer carries the
 * request with its `revert` record: it replaces the cached detail at once, so
 * the open card says "Reverted" before the refetch lands; then every change
 * request read of the project refetches, as after a merge.
 */
export function useRevertChangeRequest() {
  const ctx = useProjectContext();
  const qc = useQueryClient();
  const projectId = ctx?.projectId ?? '';
  return useMutation<ChangeRequestRevertResponse, Error, string>({
    mutationFn: (crId) => performRevert(projectId, crId),
    onSuccess: (data, crId) => {
      qc.setQueryData<ChangeRequestDetailResponse>(changeRequestKeys.detail(projectId, crId), {
        change_request: data.change_request,
      });
      invalidateAfterChangeRequestWrite(qc, projectId);
    },
    // The revert dialog shows the refusal (409/403) itself. A handler here
    // also keeps the QueryClient's default mutation `onError` from adding a
    // second, generic "Failed to perform action: …" toast. A refusal can mean
    // the request changed (another person reverted it), so read it again.
    onError: () => invalidateChangeRequestReads(qc, projectId),
  });
}

export function useCloseChangeRequest() {
  const ctx = useProjectContext();
  const projectId = ctx?.projectId ?? '';
  const invalidate = useInvalidateAll();
  return useMutation<ChangeRequest, Error, string>({
    mutationFn: (crId) => performClose(projectId, crId),
    onSuccess: invalidate,
  });
}

export function useReopenChangeRequest() {
  const ctx = useProjectContext();
  const projectId = ctx?.projectId ?? '';
  const invalidate = useInvalidateAll();
  return useMutation<ChangeRequest, Error, string>({
    mutationFn: (crId) => performReopen(projectId, crId),
    onSuccess: invalidate,
  });
}

export function useRequestChangesOnChangeRequest() {
  const ctx = useProjectContext();
  const projectId = ctx?.projectId ?? '';
  const invalidate = useInvalidateAll();
  return useMutation<
    { change_request: ChangeRequest; delivering: boolean },
    Error,
    { crId: string; feedback: string }
  >({
    mutationFn: ({ crId, feedback }) => performRequestChanges(projectId, crId, feedback),
    onSuccess: invalidate,
  });
}
