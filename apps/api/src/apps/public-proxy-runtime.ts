import { randomUUID } from 'node:crypto';
import { appDeployments, appRuntimes, apps } from '@kortix/db';
import { and, desc, eq, inArray, isNull, lt, notInArray, or, sql } from 'drizzle-orm';
import { pauseComputeSession, startComputeSession } from '../billing/services/compute-metering';
import { config, type SandboxProviderName } from '../config';
import { db } from '../shared/db';
import { assertAppComputeAllowed } from './limits';
import { AppHostingProvider, instanceMachine } from './hosting';
import { appWakeSupersededResponse } from './public-proxy-status';
import { logger } from '../lib/logger';
import { releaseConfigOf, servingGroups } from './release-config';
import { projectsView } from '../workspaces/rows';
import { transitionAppRuntime } from './runtime-status';
import { appHostLabel } from './hostnames';
import { qualifiedColumn } from '../shared/sql-qualified-column';

const WAKE_LEASE_MS = 2 * 60_000;

/**
 * Someone else's wake was still running when the wait ended: the machine is
 * starting, not broken. Expected concurrent-start state, so callers answer it
 * with the starting contract instead of a 500 (KRTX-4730).
 */
export class AppWakeInProgressError extends Error {
  constructor() {
    super('App cold start did not finish in time');
    this.name = 'AppWakeInProgressError';
  }
}

/**
 * One query for the App and its active deployment. A static deployment needs
 * nothing more, so a static asset costs one query (the manifest and blobs are
 * cached per replica). Only a server App reads its runtime. The App row is
 * never cached: an access change, a rollback and a delete take effect on the
 * next request on every replica.
 */
/**
 * The App behind a host and the machine that serves it. `service`: the host's
 * service; its process groups choose the machine. `service` is null when the
 * active release has no such service.
 */
/**
 * The host label of every App host this deployment serves, the names the
 * on-demand TLS gate issues certificates for (edge.ts): for every App that
 * loadPublicAppState finds (not deleted, in an active workspace), its own host
 * under its current slug, and one per named service its active release
 * declares. One known route key never stands for any other name. Each label
 * comes with the account that owns its App: its new names spend that
 * account's certificate budget (edge/certificate-names.ts).
 */
export async function listServedAppHosts(): Promise<Array<[label: string, accountId: string]>> {
  const rows = await db
    .select({
      accountId: apps.accountId,
      slug: apps.slug,
      routeKey: apps.routeKey,
      // The named services of the active release (a static App serves none).
      services: sql<string[] | null>`(
        select array_agg(service->>'name')
        from jsonb_array_elements(case
          when ${qualifiedColumn(appDeployments.hostingType)} <> 'static' and jsonb_typeof(${qualifiedColumn(appDeployments.config)}->'services') = 'array'
          then ${qualifiedColumn(appDeployments.config)}->'services' else '[]'::jsonb end) as service
      )`,
    })
    .from(apps)
    .innerJoin(projectsView, eq(projectsView.projectId, apps.projectId))
    .leftJoin(appDeployments, eq(appDeployments.deploymentId, apps.activeDeploymentId))
    .where(and(isNull(apps.deletedAt), eq(projectsView.status, 'active')));
  const hosts: Array<[string, string]> = [];
  for (const row of rows) {
    for (const service of new Set(['http', ...(row.services ?? [])])) {
      const label = typeof service === 'string' ? appHostLabel(row, service) : null;
      if (label) hosts.push([label, row.accountId]);
    }
  }
  return hosts;
}

export async function loadPublicAppState(routeKey: string, serviceName = 'http') {
  const [loaded] = await db
    .select({ app: apps, active: appDeployments })
    .from(apps)
    .innerJoin(projectsView, eq(projectsView.projectId, apps.projectId))
    .leftJoin(appDeployments, eq(appDeployments.deploymentId, apps.activeDeploymentId))
    // An App of a deleted workspace is not served (KRTX-1714).
    .where(and(eq(apps.routeKey, routeKey), isNull(apps.deletedAt), eq(projectsView.status, 'active')))
    .limit(1);
  if (!loaded) return null;
  const app = loaded.app;
  let deployment = loaded.active ?? undefined;
  if (!deployment) {
    [deployment] = await db.select().from(appDeployments)
      .where(eq(appDeployments.appId, app.appId))
      .orderBy(desc(appDeployments.createdAt))
      .limit(1);
  }
  const releaseConfig = deployment && deployment.hostingType !== 'static' ? releaseConfigOf(deployment, app) : null;
  const service = releaseConfig?.services.find((entry) => entry.name === serviceName) ?? null;
  const groups = service ? service.processes : releaseConfig ? servingGroups(releaseConfig) : [];
  const runtime = deployment && releaseServes(deployment, app.activeDeploymentId) && deployment.hostingType !== 'static'
    && (service || serviceName === 'http')
    ? await pickServingInstance(deployment, groups)
    : null;
  return {
    app,
    deployment: deployment ?? null,
    runtime: runtime ?? null,
    service,
    /** A governed agent is judged as itself (§2.5); there is no off switch. */
    agentPrincipal: true,
  };
}

/**
 * Does this release take traffic? A ready one, and the active one while a
 * rolling release is still replacing machines (traffic moves with its first
 * healthy machine).
 */
export function releaseServes(
  deployment: Pick<typeof appDeployments.$inferSelect, 'deploymentId' | 'status'>,
  activeDeploymentId: string | null,
): boolean {
  return deployment.status === 'ready'
    || (deployment.status === 'checking' && deployment.deploymentId === activeDeploymentId);
}

/**
 * The instance a request goes to: one of the release's machines in the group
 * that serves the App's host. A running one first, the least recently used
 * of those (requests spread over the machines); else a stopped one to wake.
 */
async function pickServingInstance(deployment: typeof appDeployments.$inferSelect, groups: string[]) {
  const [runtime] = await db.select().from(appRuntimes)
    .where(and(
      eq(appRuntimes.deploymentId, deployment.deploymentId),
      inArray(appRuntimes.processGroup, groups),
      notInArray(appRuntimes.status, ['deleted', 'error']),
    ))
    .orderBy(
      sql`case ${appRuntimes.status} when 'running' then 0 when 'starting' then 1 when 'provisioning' then 1 else 2 end`,
      sql`${appRuntimes.lastRequestAt} asc nulls first`,
      desc(appRuntimes.createdAt),
    )
    .limit(1);
  return runtime ?? null;
}

export async function loadPublicApp(routeKey: string, service = 'http') {
  const state = await loadPublicAppState(routeKey, service);
  if (
    !state?.app.activeDeploymentId ||
    state.deployment?.deploymentId !== state.app.activeDeploymentId ||
    !releaseServes(state.deployment, state.app.activeDeploymentId) ||
    !state.runtime
  ) return null;
  return {
    app: state.app,
    deployment: state.deployment,
    runtime: state.runtime,
    service: state.service,
    agentPrincipal: state.agentPrincipal,
  };
}

/** True when the runtime was `stopping` and the stop finished before `deadline`. */
async function waitWhileStopping(runtimeId: string, deadline: number): Promise<boolean> {
  let sawStopping = false;
  while (Date.now() < deadline) {
    const [runtime] = await db
      .select({ status: appRuntimes.status })
      .from(appRuntimes)
      .where(eq(appRuntimes.runtimeId, runtimeId))
      .limit(1);
    if (runtime?.status !== 'stopping') return sawStopping;
    sawStopping = true;
    await Bun.sleep(250);
  }
  return false;
}

async function waitForWake(runtimeId: string, deadline: number) {
  while (Date.now() < deadline) {
    const [runtime] = await db
      .select()
      .from(appRuntimes)
      .where(eq(appRuntimes.runtimeId, runtimeId))
      .limit(1);
    if (!runtime) throw new Error('App runtime disappeared while waking');
    if (runtime.status === 'running') return runtime;
    if (
      runtime.status === 'stopped' &&
      (!runtime.wakeLeaseUntil || runtime.wakeLeaseUntil.getTime() <= Date.now())
    ) {
      throw new Error('App wake lease ended before readiness');
    }
    if (runtime.status === 'error' || runtime.status === 'deleted') {
      throw new Error(`App runtime cannot wake from ${runtime.status}`);
    }
    await Bun.sleep(250);
  }
  throw new AppWakeInProgressError();
}

/**
 * Must this request start (or re-check) the runtime before it is proxied? A
 * stopped one, yes. A running on-demand one past its idle deadline, yes: the
 * idle reaper may be stopping it. A running always-on one never: nothing
 * idle-stops it, and the keep-alive pass confirms it with the provider.
 */
export function appRuntimeNeedsWake(
  runtime: Pick<typeof appRuntimes.$inferSelect, 'status' | 'idleDeadlineAt'>,
  now = new Date(),
  alwaysOn = false,
): boolean {
  if (runtime.status !== 'running') return true;
  if (alwaysOn) return false;
  return Boolean(runtime.idleDeadlineAt && runtime.idleDeadlineAt.getTime() <= now.getTime());
}

type LoadedApp = Omit<NonNullable<Awaited<ReturnType<typeof loadPublicApp>>>, 'agentPrincipal' | 'service'>;
type Runtime = LoadedApp['runtime'];
type App = LoadedApp['app'];

async function claimWakeLease(runtimeId: string) {
  const owner = `${config.INTERNAL_KORTIX_ENV}:${process.pid}:${randomUUID()}`;
  const now = new Date();
  // Never a row the idle reaper is stopping (`stopping`): its final write
  // would land over the box this wake starts. The caller waits for the stop.
  const leased = await transitionAppRuntime(
    'wake',
    and(eq(appRuntimes.runtimeId, runtimeId), or(isNull(appRuntimes.wakeLeaseUntil), lt(appRuntimes.wakeLeaseUntil, now))),
    { wakeLeaseOwner: owner, wakeLeaseUntil: new Date(now.getTime() + WAKE_LEASE_MS), updatedAt: now },
  );
  return { owner, leased: leased ?? undefined };
}

async function stopWakingRuntime(runtimeId: string, owner: string) {
  const stoppedAt = new Date();
  await transitionAppRuntime('stop', and(eq(appRuntimes.runtimeId, runtimeId), eq(appRuntimes.wakeLeaseOwner, owner)), {
    stoppedAt, activityLeaseUntil: null, idleDeadlineAt: null,
    wakeLeaseOwner: null, wakeLeaseUntil: null, updatedAt: stoppedAt,
  });
  return stoppedAt;
}

async function publishWake(app: App, loaded: LoadedApp, leased: Runtime, owner: string, hosting: AppHostingProvider) {
  const provider = leased.provider as SandboxProviderName;
  const [currentApp] = await db.select({ desiredState: apps.desiredState, deletedAt: apps.deletedAt })
    .from(apps).where(eq(apps.appId, app.appId)).limit(1);
  if (!currentApp || currentApp.deletedAt || currentApp.desiredState !== 'running') {
    await hosting.stop(provider, leased.externalId);
    const stoppedAt = await stopWakingRuntime(leased.runtimeId, owner);
    await pauseComputeSession(leased.runtimeId, stoppedAt);
    throw appWakeSupersededResponse();
  }
  const readyAt = new Date();
  const running = await transitionAppRuntime('wakeReady', and(eq(appRuntimes.runtimeId, leased.runtimeId), eq(appRuntimes.wakeLeaseOwner, owner)), {
    startedAt: readyAt, stoppedAt: null, wakeLeaseOwner: null,
    wakeLeaseUntil: null, idleDeadlineAt: new Date(readyAt.getTime() + app.idleTimeoutSeconds * 1000),
    updatedAt: readyAt,
  });
  if (!running) throw new Error('App wake lease was lost after provider start');
  await startComputeSession({
    sandboxId: running.runtimeId, accountId: running.accountId, provider,
    spec: { ...instanceMachine(running, app), gpuCount: 0 },
    workloadType: 'app', appRuntimeId: running.runtimeId,
    metadata: { appId: app.appId, deploymentId: loaded.deployment.deploymentId },
  });
  return running;
}

export async function ensureAppRuntimeRunning(
  loaded: LoadedApp,
  hosting: AppHostingProvider,
  options: { forceProviderStart?: boolean } = {},
) {
  let app = loaded.app;
  if (app.desiredState !== 'running') {
    const [reactivated] = await db
      .update(apps)
      .set({ desiredState: 'running', updatedAt: new Date() })
      .where(and(eq(apps.appId, app.appId), isNull(apps.deletedAt)))
      .returning();
    if (!reactivated) throw new Error('App no longer exists');
    app = reactivated;
  }
  if (!appRuntimeNeedsWake(loaded.runtime, new Date(), app.alwaysOn)) return loaded.runtime;
  if (loaded.runtime.status === 'deleted') {
    throw new Error('App runtime cannot wake from deleted');
  }
  // Account entitlement, then account App-concurrency. The runtime being woken is excluded from the concurrency count —
  // it already holds its own live row, and counting it would stop an account at
  // exactly the cap from waking the very App it owns.
  await assertAppComputeAllowed(app, { excludeRuntimeId: loaded.runtime.runtimeId });

  let { owner, leased } = await claimWakeLease(loaded.runtime.runtimeId);
  // The idle reaper is stopping the box: let its stop finish, then wake it.
  if (!leased && (await waitWhileStopping(loaded.runtime.runtimeId, Date.now() + WAKE_LEASE_MS))) {
    ({ owner, leased } = await claimWakeLease(loaded.runtime.runtimeId));
  }
  if (!leased) return waitForWake(loaded.runtime.runtimeId, Date.now() + WAKE_LEASE_MS);

  try {
    const provider = leased.provider as SandboxProviderName;
    if (options.forceProviderStart) await hosting.start(provider, leased.externalId);
    else await hosting.ensureRunning(provider, leased.externalId);
    await hosting.waitUntilReady(provider, leased.externalId, leased.runtimeId, 120_000);

    return await publishWake(app, loaded, leased, owner, hosting);
  } catch (error) {
    if (!(error instanceof Response)) {
      logger.warn('[apps] App wake failed; queueing a replacement machine', {
        appId: app.appId,
        runtimeId: loaded.runtime.runtimeId,
        error: error instanceof Error ? error.message : String(error),
      });
      // Loaded on demand: deployment-worker's import graph is large, and the
      // proxy's narrow test stubs must not load it.
      await import('./deployment-worker')
        .then(({ enqueueCurrentAppRuntime }) =>
          enqueueCurrentAppRuntime(app, loaded.deployment, new Date(), { replaceFailedMachine: true }))
        .catch((queueErr) => logger.error('[apps] could not queue a replacement machine', {
          appId: app.appId,
          error: queueErr instanceof Error ? queueErr.message : String(queueErr),
        }));
    }
    const stoppedAt = await stopWakingRuntime(loaded.runtime.runtimeId, owner);
    await pauseComputeSession(loaded.runtime.runtimeId, stoppedAt).catch((pauseErr) =>
      // compute-invariant-sweep closes it later; until then the window bills.
      logger.error('[apps] failed wake left the compute window open', {
        runtimeId: loaded.runtime.runtimeId,
        error: pauseErr instanceof Error ? pauseErr.message : String(pauseErr),
      }),
    );
    throw error;
  }
}
