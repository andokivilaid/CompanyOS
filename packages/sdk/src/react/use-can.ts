'use client';

/**
 * `useCan` / `useCans` — the ONLY client-side authorization read.
 *
 * Relocated from `packages/ui/src/internal/lib/use-permission.ts` + `use-project-can.ts`.
 * They were host-local, so every other host (the whitelabel demo, mobile) had
 * no probe at all and fell back to reading a role literal off a row — which is
 * exactly the bug the canonical model deletes: a member holding a custom role
 * that grants `project.members.manage` is invisible to `role === 'manager'`.
 *
 * Ask for the LEAF the route asserts (`project.gitops.push`), never for a role.
 * The engine answers; the client renders the answer.
 *
 * NOT a security boundary — the API re-checks every mutating route. This only
 * decides what to show and enable.
 *
 * ### Cache contract
 *
 * A verdict is cached for 5 minutes. That is only safe because every
 * assignment write calls `invalidatePermissionProbes`, so a revoke is visible
 * on the next render rather than up to five minutes later. If you add a write
 * path that changes an assignment, it calls that function. No exceptions.
 */

import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import {
  getProject,
  probeEffectivePermission,
  type PermissionProbeResult,
  validateToken,
  type PermissionProbeInput,
  type ResourceType,
} from '../core/rest/projects-client';
import { contract } from './query-contracts';
import { qk } from './query-keys';

/** A probe verdict. `allowed` is true only when the engine said so — loading
 *  and error both read false, so a gate defaults to hidden/disabled. */
export interface CanResult {
  allowed: boolean;
  /** The engine's reason, e.g. `super_admin`, `role`, `not_a_member`,
   *  `agent_scope_insufficient`. Drives "why can Alice do this?" tooltips. */
  reason: string | null;
  isLoading: boolean;
  isError: boolean;
}

/**
 * What the action is being asked about.
 *
 *  - `{ accountId }` — an account-scope action (`member.update`, `role.create`).
 *  - `{ accountId, resource }` — narrowed to one account object (a group, a member).
 *  - `{ projectId }` — a project-scope action. The owning account is resolved
 *    from the shared project cache; pass `accountId` when you already hold it
 *    and the probe runs on the FIRST render instead of after a second fetch.
 */
export type CanTarget =
  | {
      accountId: string | undefined;
      projectId?: undefined;
      resource?: { type: Exclude<ResourceType, 'account'>; id: string };
    }
  | { projectId: string | undefined; accountId?: string; resource?: undefined };

export interface CanOptions {
  /** Probe as this user instead of the caller. A host with its own auth
   *  context passes it here rather than making the SDK depend on that context;
   *  omitted, the SDK resolves the caller from `GET /accounts/me`. */
  userId?: string;
}

const PROBE_STALE_MS = 5 * 60_000;

/** The single-probe cache key. Kept as a flat literal (not under `qk`) because
 *  it predates that factory and both `apps/web` and its tests address it. */
export const permissionProbeKey = (
  accountId: string | undefined,
  userId: string | undefined,
  action: string,
  target?: { resourceType?: string; resourceId?: string },
) =>
  [
    'iam-permission',
    accountId,
    userId,
    action,
    target?.resourceType ?? null,
    target?.resourceId ?? null,
  ] as const;

/** The batch cache key. Keyed on the probe LIST so adding or removing a probe
 *  refetches; the signature is action+target per probe, never object identity,
 *  which React swaps every render. */
export const permissionProbeBatchKey = (
  accountId: string | undefined,
  userId: string | undefined,
  probes: readonly PermissionProbeInput[],
) =>
  [
    'iam-permission-batch',
    accountId,
    userId,
    probes.map((p) => `${p.action}|${p.resourceType ?? ''}|${p.resourceId ?? ''}`).join(','),
  ] as const;

/**
 * Answer a list of probes, in order, one probe at a time through its
 * single-probe cache entry (`permissionProbeKey`). An answer already cached and
 * fresh is reused; a probe already in flight is shared; every other probe goes
 * through the coalescer (`probeEffectivePermission`), so gates that mount
 * together send ONE `effective:batch`. A workspace home sent 6 to 12 batches
 * on its first load before this. `invalidatePermissionProbes` marks the
 * entries stale, so a permission change still reaches the next read.
 */
function probeThroughCache(
  queryClient: QueryClient,
  accountId: string,
  userId: string,
  probes: readonly PermissionProbeInput[],
): Promise<PermissionProbeResult[]> {
  return Promise.all(
    probes.map((probe) =>
      queryClient.fetchQuery({
        queryKey: permissionProbeKey(
          accountId,
          userId,
          probe.action,
          probe.resourceType ? { resourceType: probe.resourceType, resourceId: probe.resourceId } : undefined,
        ),
        queryFn: () => probeEffectivePermission(accountId, userId, probe),
        staleTime: PROBE_STALE_MS,
      }),
    ),
  );
}

/** Identity of the calling principal, for hosts that do not inject one. */
const identityKey = ['iam-identity', 'me'] as const;

function useProbeUserId(explicit: string | undefined): string | undefined {
  const query = useQuery({
    queryKey: identityKey,
    queryFn: async () => (await validateToken()).identity ?? null,
    enabled: !explicit,
    staleTime: Infinity,
  });
  return explicit ?? query.data?.user_id;
}

/**
 * Resolve the account that owns a project. A DISABLED react-query query reports
 * `isLoading === false` in v5, so callers must not read the unresolved window
 * as a denial — `pending()` below converts it to "still loading".
 */
function useOwningAccountId(
  projectId: string | undefined,
  accountIdHint: string | undefined,
): string | undefined {
  const { data } = useQuery({
    queryKey: qk.project.summary(projectId ?? ''),
    queryFn: () => getProject(projectId as string),
    enabled: !!projectId && !accountIdHint,
    ...contract('config'),
  });
  return projectId ? (accountIdHint ?? data?.account_id) : undefined;
}

const PENDING_RESULT: CanResult = Object.freeze({
  allowed: false,
  reason: null,
  isLoading: true,
  isError: false,
});

const EMPTY_DATA_RESULTS: Record<string, CanResult> = {
  '00': Object.freeze({ allowed: false, reason: null, isLoading: false, isError: false }),
  '10': PENDING_RESULT,
  '01': Object.freeze({ allowed: false, reason: null, isLoading: false, isError: true }),
  '11': Object.freeze({ allowed: false, reason: null, isLoading: true, isError: true }),
};

const pending = (): CanResult => PENDING_RESULT;

const canResultByData = new WeakMap<
  PermissionProbeResult,
  { isLoading: boolean; isError: boolean; result: CanResult }
>();

const cansMapByData = new WeakMap<
  PermissionProbeResult[],
  { actionsKey: string; isLoading: boolean; isError: boolean; map: Record<string, CanResult> }
>();

const permsByData = new WeakMap<
  PermissionProbeResult[],
  { count: number; isLoading: boolean; isError: boolean; results: CanResult[] }
>();

const MAX_FALLBACK_CACHE = 64;
const cansFallbackCache = new Map<string, Record<string, CanResult>>();
const permsFallbackCache = new Map<string, CanResult[]>();

function cacheFallback<V>(map: Map<string, V>, key: string, value: V): V {
  if (map.size >= MAX_FALLBACK_CACHE) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
  return value;
}

/** Everything a target resolves to: the account to ask, and the probe target. */
function useResolvedTarget(target: CanTarget) {
  const isProject = 'projectId' in target && target.projectId !== undefined;
  const projectId = 'projectId' in target ? target.projectId : undefined;
  const owningAccountId = useOwningAccountId(projectId, target.accountId);
  const accountId = isProject ? owningAccountId : target.accountId;
  const probeTarget: { resourceType?: string; resourceId?: string } | undefined = isProject
    ? { resourceType: 'project', resourceId: projectId as string }
    : target.resource
      ? { resourceType: target.resource.type, resourceId: target.resource.id }
      : undefined;
  return { accountId, probeTarget, resolved: !!accountId && (!isProject || !!projectId) };
}

/** Can this principal perform `action` on this target? */
export function useCan(target: CanTarget, action: string, options?: CanOptions): CanResult {
  const userId = useProbeUserId(options?.userId);
  const { accountId, probeTarget, resolved } = useResolvedTarget(target);
  const enabled = resolved && !!userId;

  const query = useQuery({
    queryKey: permissionProbeKey(accountId, userId, action, probeTarget),
    queryFn: () =>
      probeEffectivePermission(
        accountId as string,
        userId as string,
        (probeTarget ? { action, ...probeTarget } : { action }) as PermissionProbeInput,
      ),
    enabled,
    staleTime: PROBE_STALE_MS,
  });

  if (!enabled) return pending();
  const hit = query.data;
  if (!hit) {
    return EMPTY_DATA_RESULTS[`${query.isLoading ? 1 : 0}${query.isError ? 1 : 0}`]!;
  }
  const cached = canResultByData.get(hit);
  if (cached && cached.isLoading === query.isLoading && cached.isError === query.isError) {
    return cached.result;
  }
  const result: CanResult = {
    allowed: hit.allowed === true,
    reason: hit.reason ?? null,
    isLoading: query.isLoading,
    isError: query.isError,
  };
  canResultByData.set(hit, { isLoading: query.isLoading, isError: query.isError, result });
  return result;
}

function batchStaleTime(
  queryClient: QueryClient,
  accountId: string | undefined,
  userId: string | undefined,
  probes: readonly PermissionProbeInput[],
) {
  return (q: { state: { dataUpdatedAt: number } }) => {
    if (!accountId || !userId || q.state.dataUpdatedAt === 0) return PROBE_STALE_MS;
    let oldest = q.state.dataUpdatedAt;
    for (const probe of probes) {
      const entry = queryClient.getQueryState(
        permissionProbeKey(
          accountId,
          userId,
          probe.action,
          probe.resourceType ? { resourceType: probe.resourceType, resourceId: probe.resourceId } : undefined,
        ),
      );
      if (!entry || entry.isInvalidated || entry.dataUpdatedAt === 0) return 0;
      if (entry.dataUpdatedAt < oldest) oldest = entry.dataUpdatedAt;
    }
    return Math.max(0, PROBE_STALE_MS - (q.state.dataUpdatedAt - oldest));
  };
}

/**
 * Batch variant — ONE roundtrip for N actions on the same target. Returns a map
 * keyed by action, so a caller reads `caps[ACTION].allowed`.
 *
 * `actions` must be stable across renders (module-level or memoized): the query
 * key is derived from the list.
 */
export function useCans(
  target: CanTarget,
  actions: readonly string[],
  options?: CanOptions,
): Record<string, CanResult> {
  const userId = useProbeUserId(options?.userId);
  const { accountId, probeTarget, resolved } = useResolvedTarget(target);
  const probes: PermissionProbeInput[] = actions.map(
    (action) => (probeTarget ? { action, ...probeTarget } : { action }) as PermissionProbeInput,
  );
  const enabled = resolved && !!userId && probes.length > 0;

  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: permissionProbeBatchKey(accountId, userId, probes),
    queryFn: () => probeThroughCache(queryClient, accountId as string, userId as string, probes),
    enabled,
    // Up to PROBE_STALE_MS (5 min), bounded by the oldest underlying single-probe
    // entry so a batch never keeps a verdict past its single-probe freshness window.
    staleTime: batchStaleTime(queryClient, accountId, userId, probes),
  });

  const actionsKey = actions.join('\0');
  const data = query.data;
  const isLoading = query.isLoading;
  const isError = query.isError;
  if (!enabled || !data) {
    const fallbackKey = `${enabled ? 1 : 0}|${isLoading ? 1 : 0}|${isError ? 1 : 0}|${actionsKey}`;
    const cached = cansFallbackCache.get(fallbackKey);
    if (cached) return cached;
    const entry = !enabled
      ? pending()
      : EMPTY_DATA_RESULTS[`${isLoading ? 1 : 0}${isError ? 1 : 0}`]!;
    const map: Record<string, CanResult> = {};
    for (let i = 0; i < actions.length; i++) map[actions[i]!] = entry;
    return cacheFallback(cansFallbackCache, fallbackKey, map);
  }
  const cached = cansMapByData.get(data);
  if (cached && cached.actionsKey === actionsKey && cached.isLoading === isLoading && cached.isError === isError) {
    return cached.map;
  }
  const map: Record<string, CanResult> = {};
  for (let i = 0; i < actions.length; i++) {
    const hit = data[i];
    map[actions[i]!] = {
      allowed: hit?.allowed === true,
      reason: hit?.reason ?? null,
      isLoading,
      isError,
    };
  }
  cansMapByData.set(data, { actionsKey, isLoading, isError, map });
  return map;
}

/**
 * Probe on behalf of ANOTHER member — the "what can this person actually do"
 * admin panels. Returns one result per input, in order. The caller needs
 * `member.read` on the account; the server enforces it.
 *
 * Kept probe-shaped (not action-shaped like `useCans`) because these panels mix
 * account and project targets in one request.
 */
export function usePermissionsFor(
  accountId: string | undefined,
  memberUserId: string | undefined,
  probes: PermissionProbeInput[],
): CanResult[] {
  const enabled = !!accountId && !!memberUserId && probes.length > 0;
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: permissionProbeBatchKey(accountId, memberUserId, probes),
    queryFn: () => probeThroughCache(queryClient, accountId as string, memberUserId as string, probes),
    enabled,
    staleTime: batchStaleTime(queryClient, accountId, memberUserId, probes),
  });

  const count = probes.length;
  const data = query.data;
  const isLoading = query.isLoading;
  const isError = query.isError;
  if (!enabled || !data) {
    const fallbackKey = `${enabled ? 1 : 0}|${isLoading ? 1 : 0}|${isError ? 1 : 0}|${count}`;
    const cached = permsFallbackCache.get(fallbackKey);
    if (cached) return cached;
    const entry = !enabled
      ? pending()
      : EMPTY_DATA_RESULTS[`${isLoading ? 1 : 0}${isError ? 1 : 0}`]!;
    const results = Array.from({ length: count }, () => entry);
    return cacheFallback(permsFallbackCache, fallbackKey, results);
  }
  const cached = permsByData.get(data);
  if (cached && cached.count === count && cached.isLoading === isLoading && cached.isError === isError) {
    return cached.results;
  }
  const results = probes.map((_, i) => {
    const hit = data[i];
    return {
      allowed: hit?.allowed === true,
      reason: hit?.reason ?? null,
      isLoading,
      isError,
    };
  });
  permsByData.set(data, { count, isLoading, isError, results });
  return results;
}

/**
 * Bust the probe cache after an assignment write. **Every** write that creates,
 * changes or revokes an assignment calls this — a 5-minute stale window on an
 * authorization verdict is a revoke that has not happened yet.
 *
 * Scope it as tightly as you honestly can: an account+user pair when you know
 * whose access changed, the account when a group or a role definition changed
 * (that moves verdicts for principals you cannot enumerate client-side), and
 * everything only when you know nothing.
 */
export function invalidatePermissionProbes(
  queryClient: Pick<QueryClient, 'invalidateQueries'>,
  scope: { accountId?: string; userId?: string },
): Promise<void> {
  const suffix = [scope.accountId, scope.userId].filter((s): s is string => !!s);
  queryClient.invalidateQueries({ queryKey: ['iam-permission', ...suffix] });
  queryClient.invalidateQueries({ queryKey: ['iam-permission-batch', ...suffix] });
  return Promise.resolve();
}
