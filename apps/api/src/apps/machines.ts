/**
 * Machines. A release runs `apps.scale[group] ?? 1` machines per
 * process group. Each machine has a stable `machine_id`; each box that runs it
 * is an instance, one `app_runtimes` row. A new release's instance inherits
 * the machine id (and the volume) of the instance it replaces.
 *
 * Deploy strategies (`deploy.strategy`, spec §5):
 *   - bluegreen (default without mounts): every new instance is created and
 *     healthy, then traffic moves, then the old instances go.
 *   - immediate: every new instance is created and traffic moves at once,
 *     without waiting for checks.
 *   - rolling (default with mounts) and canary: one machine at a time; a
 *     machine with a mount stops its old instance and detaches the volume
 *     before the new instance mounts it (RULE 1, single writer). Traffic moves
 *     when the first new instance is healthy. Canary is refused with mounts.
 * A failed release is abandoned (`abandonRelease`): its instances go, traffic
 * returns to the release before it, and that release gets its machines back
 * (a machine whose old instance was replaced restarts on its own volume).
 */
import { randomUUID } from 'node:crypto';
import { appDeploymentEvents, appDeployments, appLinks, appRuntimes, appVolumes, apps } from '@kortix/db';
import {
  appMountFor,
  appServicesFor,
  appVmFor,
  type AppReleaseConfig,
} from '@kortix/shared/app-config';
import { and, asc, desc, eq, inArray, isNull, ne, notInArray, sql } from 'drizzle-orm';
import { pauseComputeSession, startComputeSession } from '../billing/services/compute-metering';
import { type SandboxProviderName } from '../config';
import { logger } from '../lib/logger';
import { db } from '../shared/db';
import { qualifiedColumn } from '../shared/sql-qualified-column';
import { resolveAppRuntimeEnvironment } from './environment';
import { AppHostingProvider, type AppMachineSpec, type StartAppRuntimeInput } from './hosting';
import { teardownAppRuntimes } from './images';
import { retryOnDeadlock } from '../shared/error-cause';
import { groupAlwaysOn, groupScale, releaseConfigOf } from './release-config';
import { appRuntimeIdentityEnv } from './viewer';
import { appServiceUrl } from './hostnames';
import { acquireVolume, detachVolume, ensureMachineVolume, releaseVolume } from './volumes';
import { DiagnosedRuntimeError } from './runtime-diagnosis';
import { transitionAppRuntime, transitionAppRuntimes } from './runtime-status';

type AppRow = typeof apps.$inferSelect;
type DeploymentRow = typeof appDeployments.$inferSelect;
export type InstanceRow = typeof appRuntimes.$inferSelect;

/** Instance states that still hold a machine (a stopped one wakes on demand). */
const GONE = ['deleted', 'error'] as const;
/** The process group of a release command's temporary machine. Never a user group (they start with a letter). */
export const RELEASE_COMMAND_GROUP = '_release';
const LIVE_RELEASE_STATUSES = ['queued', 'validating', 'building', 'provisioning', 'checking'] as const;

export const machineIdOf = (instance: Pick<InstanceRow, 'machineId' | 'runtimeId'>) => instance.machineId ?? instance.runtimeId;

async function event(deploymentId: string, type: string, message: string, data: Record<string, unknown> = {}, runtimeId?: string, level: 'info' | 'warn' | 'error' = 'info') {
  await db.insert(appDeploymentEvents).values({ deploymentId, runtimeId, level, type, message, data });
}

export interface ReleaseEnvironment {
  env: Record<string, string>;
  secretIdentifiers: string[];
  environmentKeys: string[];
}

/**
 * Where the App answers, for code that must know its own URL (a backend that
 * advertises its origin): `KORTIX_APP_SLUG`, `KORTIX_APP_URL` (the `http`
 * service) and `KORTIX_SERVICE_URL_<NAME>` for every other service (`-` → `_`).
 */
export function appUrlEnv(app: AppRow, config: AppReleaseConfig): Record<string, string> {
  const env: Record<string, string> = { KORTIX_APP_SLUG: app.slug, KORTIX_APP_URL: appServiceUrl(app, 'http') ?? '' };
  for (const service of config.services) {
    if (service.name === 'http' || service.protocol !== 'http') continue;
    const url = appServiceUrl(app, service.name);
    if (url) env[`KORTIX_SERVICE_URL_${service.name.toUpperCase().replace(/-/g, '_')}`] = url;
  }
  return env;
}

/**
 * `KORTIX_USES_URL_<SLUG>` (`-` → `_`) for every live App this App uses: a
 * server calls a backend there with a member token. The browser binding
 * (`/_kortix/apps/<slug>`) needs the viewer's App cookie, which a server has
 * not. Links change with a deploy, which makes new machines.
 */
export async function usesUrlEnv(appId: string): Promise<Record<string, string>> {
  const used = await db.select({ slug: apps.slug, routeKey: apps.routeKey })
    .from(appLinks)
    .innerJoin(apps, eq(apps.appId, appLinks.usesAppId))
    .where(and(eq(appLinks.appId, appId), isNull(apps.deletedAt)));
  const env: Record<string, string> = {};
  for (const row of used) {
    const url = appServiceUrl(row, 'http');
    if (url) env[`KORTIX_USES_URL_${row.slug.toUpperCase().replace(/-/g, '_')}`] = url;
  }
  return env;
}

/** Everything a machine of this release runs with: its env, its secrets and the App's identity. */
export async function releaseEnvironment(app: AppRow, deployment: DeploymentRow): Promise<ReleaseEnvironment> {
  const buildSpec = deployment.buildSpec as { environment?: Record<string, string>; secrets?: Record<string, string> };
  // Loaded here, not at module load: the public proxy imports this module (through
  // the deployment worker) and must not pull the whole projects module with it.
  const { listResolvedProjectSecrets } = await import('../projects/surface');
  const resolved = resolveAppRuntimeEnvironment({
    environment: buildSpec.environment ?? {},
    secrets: buildSpec.secrets ?? {},
    availableSecrets: await listResolvedProjectSecrets(app.projectId, deployment.createdBy),
  });
  return {
    // `KORTIX_*` is reserved from user env, so the identity cannot be shadowed.
    env: {
      ...resolved.env,
      ...appRuntimeIdentityEnv(app),
      ...(await import('./events')).appEventEnv(app),
      ...(await (await import('./tokens')).appAuthEnv(app)),
      ...appUrlEnv(app, releaseConfigOf(deployment, app)),
      ...(await usesUrlEnv(app.appId)),
    },
    secretIdentifiers: resolved.secretIdentifiers,
    environmentKeys: Object.keys(resolved.env).sort(),
  };
}

/**
 * The supervisor spec (`KORTIX_APP_SPEC`) of a machine of `group`, or null when
 * the image's own spec already says it: an App on today's single-service
 * shape gets exactly the supervisor behavior it had.
 */
export function machineAppSpec(
  config: AppReleaseConfig,
  group: string,
  runtimeSpec: Record<string, unknown>,
): Record<string, unknown> | null {
  if (runtimeSpec.static_root) return null;
  const services = appServicesFor(config, group).filter((service) => service.protocol === 'http');
  const primary = services.find((service) => service.name === 'http') ?? services[0];
  const command = config.processes[group]?.trim();
  const mount = appMountFor(config, group);
  const checks = appServicesFor(config, group).flatMap((service) => service.checks.map((check, index) => ({
    name: `${service.name}-${index}`,
    ...check,
    port: check.port ?? service.internal_port,
  })));
  const targetPort = primary?.internal_port ?? 0;
  if (!command && !mount && checks.length === 0 && targetPort === runtimeSpec.target_port) return null;
  return {
    ...runtimeSpec,
    target_port: targetPort,
    ...(command ? { command: ['sh', '-c', command] } : {}),
    mounts: mount ? [mount.destination] : [],
    checks,
  };
}

/** The size of a machine of `group`. */
export function machineSize(config: AppReleaseConfig, group: string): AppMachineSpec {
  const vm = appVmFor(config, group);
  return { cpuCores: vm.cpu, memoryGb: vm.memory_gb, diskGb: vm.disk_gb };
}

/** The live instances of a release (stopped ones included). */
export async function releaseInstances(deploymentId: string): Promise<InstanceRow[]> {
  return db.select().from(appRuntimes)
    .where(and(eq(appRuntimes.deploymentId, deploymentId), notInArray(appRuntimes.status, [...GONE])))
    .orderBy(asc(appRuntimes.createdAt));
}

/** Open (or reuse) a box's compute meter. Idempotent: an open meter for the runtime is reused. */
async function meterInstance(
  app: AppRow,
  deployment: DeploymentRow,
  config: AppReleaseConfig,
  group: string,
  instance: Pick<InstanceRow, 'runtimeId' | 'accountId' | 'provider' | 'machineId'>,
): Promise<void> {
  const provider = instance.provider as SandboxProviderName;
  await startComputeSession({
    sandboxId: instance.runtimeId,
    accountId: instance.accountId,
    actorUserId: deployment.createdBy,
    provider,
    spec: { ...machineSize(config, group), gpuCount: 0 },
    workloadType: 'app',
    appRuntimeId: instance.runtimeId,
    metadata: { deploymentId: deployment.deploymentId, appId: app.appId, machineId: instance.machineId, processGroup: group },
  });
}

/** Create a provider box and register its identity; an insert failure removes only that new box. */
async function registerRuntime(
  hosting: AppHostingProvider,
  input: StartAppRuntimeInput,
  registration: () => Omit<typeof appRuntimes.$inferInsert, 'runtimeId' | 'accountId' | 'provider' | 'externalId' | 'controlTokenHash' | 'metadata'> & { metadata: Record<string, unknown> },
): Promise<InstanceRow> {
  const handle = await hosting.createRuntime(input);
  const values = registration();
  const [row] = await db.insert(appRuntimes).values({
    ...values,
    runtimeId: input.runtimeId, accountId: input.accountId, provider: input.provider,
    externalId: handle.externalId, controlTokenHash: handle.controlTokenHash,
    metadata: { ...handle.metadata, machine: input.machine, ...values.metadata },
  }).returning().catch(async (error) => {
    await hosting.remove(input.provider, handle.externalId).catch(() => {});
    throw error;
  });
  return row!;
}

/** Create one instance of a release for a machine: its volume (locked first), its box, its row and its meter. */
export async function createInstance(input: {
  hosting: AppHostingProvider;
  app: AppRow;
  deployment: DeploymentRow;
  config: AppReleaseConfig;
  env: ReleaseEnvironment;
  group: string;
  machineId: string;
}): Promise<InstanceRow> {
  const { hosting, app, deployment, config, env, group, machineId } = input;
  const provider = deployment.hostingProvider as SandboxProviderName;
  if (!deployment.providerBuildId) throw new Error(`Release ${deployment.deploymentId} has no image`);
  const mount = appMountFor(config, group);
  const volume = mount
    ? await ensureMachineVolume({ appId: app.appId, accountId: app.accountId, mount, group, machineId })
    : null;
  const runtimeId = randomUUID();
  if (volume) await acquireVolume(volume.volumeId, runtimeId);
  const machine = machineSize(config, group);
  const spec = machineAppSpec(config, group, deployment.runtimeSpec as Record<string, unknown>);
  let row: InstanceRow;
  try {
    row = await registerRuntime(hosting, {
      provider,
      runtimeId,
      accountId: app.accountId,
      userId: deployment.createdBy,
      name: `app-${app.routeKey}-v${deployment.version}-${group}`,
      snapshotName: deployment.providerBuildId,
      machine,
      alwaysOn: groupAlwaysOn(app, config, group),
      envVars: {
        ...env.env,
        KORTIX_MACHINE_ID: machineId,
        KORTIX_PROCESS_GROUP: group,
        ...(spec ? { KORTIX_APP_SPEC: JSON.stringify(spec) } : {}),
      },
      ...(volume && mount ? { volumes: { [mount.destination]: { volume: volume.externalId } } } : {}),
    }, () => {
      const now = new Date();
      return {
        deploymentId: deployment.deploymentId,
        status: 'starting',
        machineId,
        processGroup: group,
        volumeId: volume?.volumeId ?? null,
        idleDeadlineAt: new Date(now.getTime() + app.idleTimeoutSeconds * 1000),
        startedAt: now,
        metadata: { secretIdentifiers: env.secretIdentifiers, environmentKeys: env.environmentKeys },
      };
    });
  } catch (error) {
    if (volume) await releaseVolume(volume.volumeId, runtimeId);
    throw error;
  }
  await meterInstance(app, deployment, config, group, { runtimeId, accountId: app.accountId, provider, machineId });
  await event(deployment.deploymentId, 'runtime_created', `Machine ${machineId.slice(0, 8)} (${group}) created`, {
    provider, externalId: row.externalId, machineId, processGroup: group, volumeId: volume?.volumeId ?? null,
  }, runtimeId);
  return row!;
}

/**
 * Wait until an instance's supervisor reports ready, then mark it running. A
 * volume that is not mounted in the guest (RULE 2: an in-guest reboot leaves it
 * unmounted while the provider says mounted) gets one provider stop and start.
 */
export async function waitInstanceReady(hosting: AppHostingProvider, instance: InstanceRow): Promise<void> {
  const provider = instance.provider as SandboxProviderName;
  try {
    try {
      await hosting.waitUntilReady(provider, instance.externalId, instance.runtimeId);
    } catch (error) {
      if (!(error instanceof Error && error.message.includes('mount_missing'))) throw error;
      await event(instance.deploymentId, 'machine_remount', 'A volume was not mounted in the machine; restarting it', {}, instance.runtimeId, 'warn');
      await hosting.stop(provider, instance.externalId);
      await hosting.start(provider, instance.externalId);
      await hosting.waitUntilReady(provider, instance.externalId, instance.runtimeId);
    }
  } catch (error) {
    throw await diagnoseFailedInstance(hosting, instance, error);
  }
  const now = new Date();
  await transitionAppRuntime('ready', eq(appRuntimes.runtimeId, instance.runtimeId), { startedAt: now, stoppedAt: null, updatedAt: now });
}

/** Longest time the diagnosis of a failed machine may add to a failed rollout. */
const DIAGNOSIS_BUDGET_MS = 45_000;

/**
 * Record what a machine that failed readiness looked like, before the
 * rollout removes it: a `machine_diagnostics` event and its output as
 * `machine_log` events. Returns the error to rethrow, with the summary on it.
 */
async function diagnoseFailedInstance(hosting: AppHostingProvider, instance: InstanceRow, error: unknown): Promise<unknown> {
  if (!(error instanceof Error)) return error;
  try {
    const [row] = await db.select({ deployment: appDeployments, app: apps })
      .from(appDeployments)
      .innerJoin(apps, eq(apps.appId, appDeployments.appId))
      .where(eq(appDeployments.deploymentId, instance.deploymentId))
      .limit(1);
    if (!row) return error;
    const runtimeSpec = (row.deployment.runtimeSpec ?? {}) as Record<string, unknown>;
    const spec = machineAppSpec(releaseConfigOf(row.deployment, row.app), instance.processGroup, runtimeSpec) ?? runtimeSpec;
    const target = {
      targetPort: typeof spec.target_port === 'number' ? spec.target_port : null,
      mounts: Array.isArray(spec.mounts) ? spec.mounts.filter((mount): mount is string => typeof mount === 'string') : [],
      command: Array.isArray(spec.command) ? spec.command.map(String) : null,
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const diagnosis = await Promise.race([
      hosting.diagnose(instance.provider as SandboxProviderName, instance.externalId, instance.runtimeId, target),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), DIAGNOSIS_BUDGET_MS); }),
    ]).finally(() => clearTimeout(timer));
    if (!diagnosis) return error;
    await db.insert(appDeploymentEvents).values([
      {
        deploymentId: instance.deploymentId,
        runtimeId: instance.runtimeId,
        level: 'error' as const,
        type: 'machine_diagnostics',
        message: `Machine ${machineIdOf(instance).slice(0, 8)} (${instance.processGroup}): ${diagnosis.summary}`,
        data: diagnosis.data as unknown as Record<string, unknown>,
      },
      ...diagnosis.lines.map((line) => ({
        deploymentId: instance.deploymentId,
        runtimeId: instance.runtimeId,
        level: 'info' as const,
        type: 'machine_log',
        message: line,
        data: {},
      })),
    ]);
    // Only a plain readiness error is wrapped: a typed error keeps its class for callers that test it.
    return error.constructor === Error ? new DiagnosedRuntimeError(error, diagnosis.summary) : error;
  } catch (diagnosisError) {
    logger.warn('[apps] diagnosis of a failed machine failed', {
      runtimeId: instance.runtimeId,
      error: diagnosisError instanceof Error ? diagnosisError.message : String(diagnosisError),
    });
    return error;
  }
}

/** Stop an instance's box and close its meter. Idempotent. */
export async function stopInstance(hosting: AppHostingProvider, instance: InstanceRow): Promise<void> {
  await hosting.stop(instance.provider as SandboxProviderName, instance.externalId);
  const now = new Date();
  await transitionAppRuntime('stop', eq(appRuntimes.runtimeId, instance.runtimeId), {
    stoppedAt: now, activityLeaseUntil: null, idleDeadlineAt: null,
    wakeLeaseOwner: null, wakeLeaseUntil: null, updatedAt: now,
  });
  await pauseComputeSession(instance.runtimeId, now);
}

/**
 * Destroy an instance and give its volume back: stop (Platinum commits the
 * mount), detach, then remove the box. Its volume stays with its machine.
 */
export async function destroyInstance(
  hosting: AppHostingProvider,
  instance: InstanceRow,
  mountPath: string | null,
): Promise<void> {
  if (instance.volumeId) {
    await stopInstance(hosting, instance);
    if (mountPath) await detachVolume(instance, mountPath);
  }
  const { failed } = await teardownAppRuntimes([instance]);
  if (failed > 0) throw new Error(`Machine ${machineIdOf(instance)} could not be removed`);
}

/** The release that served before this one: the active one, else the newest other ready release. */
export async function previousReleaseId(appId: string, deploymentId: string): Promise<string | null> {
  const [app] = await db.select({ active: apps.activeDeploymentId }).from(apps).where(eq(apps.appId, appId)).limit(1);
  if (app?.active && app.active !== deploymentId) return app.active;
  const [ready] = await db.select({ id: appDeployments.deploymentId }).from(appDeployments)
    .where(and(eq(appDeployments.appId, appId), eq(appDeployments.status, 'ready'), ne(appDeployments.deploymentId, deploymentId)))
    .orderBy(desc(appDeployments.version)).limit(1);
  return ready?.id ?? null;
}

/** Point the App's traffic at a release (under the App's deploy lock, like every pointer move). */
export async function pointTraffic(appId: string, deploymentId: string | null, onlyFrom?: string): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${appId}))`);
    await tx.update(apps).set({ activeDeploymentId: deploymentId, updatedAt: new Date() })
      .where(and(eq(apps.appId, appId), onlyFrom ? eq(apps.activeDeploymentId, onlyFrom) : undefined));
  });
}

interface Slot {
  group: string;
  machineId: string;
  /** The previous release's instance of this machine. */
  old: InstanceRow | null;
  /** This release's instance from an attempt that died. */
  current: InstanceRow | null;
}

/** Which machines this release runs: the previous release's machines first (they keep their ids and volumes). */
export function planMachines(
  config: AppReleaseConfig,
  scale: unknown,
  previous: InstanceRow[],
  mine: InstanceRow[],
  newId: () => string = randomUUID,
): { slots: Slot[]; leftovers: InstanceRow[] } {
  const slots: Slot[] = [];
  for (const group of Object.keys(config.processes)) {
    const old = previous.filter((instance) => instance.processGroup === group);
    const own = mine.filter((instance) => instance.processGroup === group);
    const ids = [...new Set([...old.map(machineIdOf), ...own.map(machineIdOf)])].slice(0, groupScale(scale, group));
    while (ids.length < groupScale(scale, group)) ids.push(newId());
    for (const machineId of ids) {
      slots.push({
        group,
        machineId,
        old: old.find((instance) => machineIdOf(instance) === machineId) ?? null,
        current: own.find((instance) => machineIdOf(instance) === machineId) ?? null,
      });
    }
  }
  const kept = new Set(slots.flatMap((slot) => [slot.old?.runtimeId, slot.current?.runtimeId]));
  return { slots, leftovers: [...previous, ...mine].filter((instance) => !kept.has(instance.runtimeId)) };
}

async function firstRejection<T>(results: PromiseSettledResult<T>[]): Promise<T[]> {
  const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
  if (failed) throw failed.reason;
  return results.map((result) => (result as PromiseFulfilledResult<T>).value);
}

/**
 * Roll a built release out on its strategy. `activate` moves traffic for good
 * (the caller marks the release ready); it runs before the previous release's
 * instances go, so traffic never points at nothing. A throw leaves cleanup to
 * `abandonRelease`.
 */
export async function rollOutRelease(input: {
  hosting: AppHostingProvider;
  app: AppRow;
  deployment: DeploymentRow;
  config: AppReleaseConfig;
  env: ReleaseEnvironment;
  activate: () => Promise<void>;
}): Promise<{ previousDeploymentId: string | null }> {
  const { hosting, app, deployment, config, env } = input;
  const previousId = await previousReleaseId(app.appId, deployment.deploymentId);
  const [previous] = previousId
    ? await db.select().from(appDeployments).where(eq(appDeployments.deploymentId, previousId)).limit(1)
    : [];
  const previousConfig = previous ? releaseConfigOf(previous, app) : null;
  const { slots, leftovers } = planMachines(
    config,
    app.scale,
    previous ? await releaseInstances(previous.deploymentId) : [],
    await releaseInstances(deployment.deploymentId),
  );
  const strategy = config.deploy.strategy;
  await event(deployment.deploymentId, 'rollout_started', `Rolling out ${slots.length} machine(s) (${strategy})`, {
    strategy, machines: slots.map((slot) => ({ group: slot.group, machineId: slot.machineId })),
  });

  const launch = async (slot: Slot): Promise<InstanceRow> => {
    // RULE 1: the old instance lets go of the volume before the new one mounts it.
    if (slot.old && appMountFor(config, slot.group)) {
      await destroyInstance(hosting, slot.old, previousConfig ? appMountFor(previousConfig, slot.old.processGroup)?.destination ?? null : null);
      slot.old = null;
    }
    if (slot.current) {
      if (slot.current.status !== 'running') await hosting.start(slot.current.provider as SandboxProviderName, slot.current.externalId);
      return slot.current;
    }
    slot.current = await createInstance({ hosting, app, deployment, config, env, group: slot.group, machineId: slot.machineId });
    return slot.current;
  };

  if (strategy === 'rolling' || strategy === 'canary') {
    let switched = false;
    for (const slot of slots) {
      await waitInstanceReady(hosting, await launch(slot));
      if (!switched) {
        // Traffic moves with the first healthy machine; the release keeps rolling.
        await pointTraffic(app.appId, deployment.deploymentId);
        switched = true;
      }
    }
  } else {
    const instances = await firstRejection(await Promise.allSettled(slots.map(launch)));
    if (strategy === 'immediate') {
      const now = new Date();
      if (instances.length > 0) {
        // A runtime removed while the rollout launched it stays deleted.
        await transitionAppRuntimes('ready', inArray(appRuntimes.runtimeId, instances.map((instance) => instance.runtimeId)), { updatedAt: now });
      }
    } else {
      await firstRejection(await Promise.allSettled(instances.map((instance) => waitInstanceReady(hosting, instance))));
    }
  }
  await input.activate();
  const retired = [...slots.flatMap((slot) => (slot.old ? [slot.old] : [])), ...leftovers];
  await teardownAppRuntimes(retired);
  return { previousDeploymentId: previousId };
}

/**
 * A release failed: its instances go (deleting a box commits its volume),
 * traffic returns to the release before it, and that release gets back every
 * machine it lost (a replaced machine restarts on its own volume).
 */
export async function abandonRelease(appId: string, deploymentId: string, hosting = new AppHostingProvider()): Promise<void> {
  await teardownAppRuntimes(await releaseInstances(deploymentId));
  const [app] = await db.select({ active: apps.activeDeploymentId }).from(apps).where(eq(apps.appId, appId)).limit(1);
  if (app?.active !== deploymentId) {
    if (app?.active) await restoreReleaseMachines(appId, deploymentId, hosting);
    return;
  }
  const previousId = await previousReleaseId(appId, deploymentId);
  await pointTraffic(appId, previousId, deploymentId);
  await event(deploymentId, 'traffic_reverted', 'Traffic returned to the previous release', { previousDeploymentId: previousId }, undefined, 'warn');
  if (previousId) await restoreReleaseMachines(appId, deploymentId, hosting);
}

/**
 * Give the active release back the machine the failed release took. The
 * abandon's essential work (teardown, traffic) is already done, so a restore
 * failure must not fail the cleanup step — but the App runs under-scaled until
 * the next deploy or scale re-runs the reconcile, so it stays visible.
 * ponytail: no restore retry here; the next deploy or scale re-runs the reconcile.
 */
async function restoreReleaseMachines(appId: string, deploymentId: string, hosting: AppHostingProvider): Promise<void> {
  try {
    await reconcileAppMachines(appId, { hosting, exceptDeploymentId: deploymentId });
  } catch (error) {
    logger.error('[apps] failed-deploy machine restore failed', {
      appId,
      deploymentId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Machine ids of a group's volumes whose machine has no live instance: a new machine takes these first. */
async function orphanedMachineIds(appId: string, group: string): Promise<string[]> {
  const rows = await db.select({ machineId: appVolumes.machineId }).from(appVolumes).where(and(
    eq(appVolumes.appId, appId),
    eq(appVolumes.processGroup, group),
    isNull(appVolumes.deletedAt),
    isNull(appVolumes.attachedRuntimeId),
    sql`${qualifiedColumn(appVolumes.machineId)} is not null and not exists (
      select 1 from ${appRuntimes} r
      where coalesce(r.machine_id, r.runtime_id) = ${qualifiedColumn(appVolumes.machineId)} and r.status not in ('deleted', 'error')
    )`,
  )).orderBy(asc(appVolumes.createdAt));
  return rows.map((row) => row.machineId!);
}

/**
 * Bring the active release to `apps.scale`: create the machines a group is
 * missing (a mounted group takes its unattached volumes first, else gets new
 * empty ones), destroy the ones above the count (their volumes stay), and
 * destroy machines of groups the release no longer has. Skipped while a
 * release rolls out (it plans machines itself) and for a stopped App.
 */
export async function reconcileAppMachines(
  appId: string,
  options: { hosting?: AppHostingProvider; exceptDeploymentId?: string } = {},
): Promise<{ created: number; destroyed: number; skipped?: string }> {
  // The reconcile is idempotent: it re-reads state, the provider calls it
  // re-runs are remove-safe (the create's insert-catch cleans a rolled-back
  // box), the per-write transactions commit separately, and a pass that died
  // mid-instance leaves its committed 'starting' row to the next pass's
  // resume below. A 40P01 deadlock victim (two reconcile passes deleting the
  // same release's app_runtimes — release run 42716922285, the db-suites
  // lane) therefore just re-runs.
  return retryOnDeadlock(() => reconcileAppMachinesOnce(appId, options));
}

async function reconcileAppMachinesOnce(
  appId: string,
  options: { hosting?: AppHostingProvider; exceptDeploymentId?: string } = {},
): Promise<{ created: number; destroyed: number; skipped?: string }> {
  const hosting = options.hosting ?? new AppHostingProvider();
  const [app] = await db.select().from(apps).where(and(eq(apps.appId, appId), isNull(apps.deletedAt))).limit(1);
  if (!app?.activeDeploymentId) return { created: 0, destroyed: 0, skipped: 'no_release' };
  const [deployment] = await db.select().from(appDeployments).where(eq(appDeployments.deploymentId, app.activeDeploymentId)).limit(1);
  if (!deployment || deployment.status !== 'ready' || deployment.hostingType === 'static') {
    return { created: 0, destroyed: 0, skipped: 'not_running' };
  }
  const [rolling] = await db.select({ id: appDeployments.deploymentId }).from(appDeployments).where(and(
    eq(appDeployments.appId, appId),
    inArray(appDeployments.status, [...LIVE_RELEASE_STATUSES]),
    options.exceptDeploymentId ? ne(appDeployments.deploymentId, options.exceptDeploymentId) : undefined,
  )).limit(1);
  if (rolling) return { created: 0, destroyed: 0, skipped: 'deploying' };

  const config = releaseConfigOf(deployment, app);
  const instances = (await releaseInstances(deployment.deploymentId)).filter((instance) => instance.processGroup !== RELEASE_COMMAND_GROUP);
  let created = 0;
  let destroyed = 0;
  const destroy = async (instance: InstanceRow) => {
    await destroyInstance(hosting, instance, appMountFor(config, instance.processGroup)?.destination ?? null);
    destroyed += 1;
  };
  let env: ReleaseEnvironment | null = null;
  for (const group of Object.keys(config.processes)) {
    const own = instances.filter((instance) => instance.processGroup === group);
    const target = groupScale(app.scale, group);
    for (const extra of own.slice(target).reverse()) await destroy(extra);
    // A pass that died mid-instance (a 40P01 victim after the insert, a
    // crash) left committed 'starting' rows: the box exists and counts toward
    // target, but its meter and readiness never ran. Finish them — resuming
    // the meter is idempotent — or the retry's own skip below strands the box
    // in 'starting' forever. A row under a wake lease belongs to a wake in
    // flight; its wakeReady finishes it.
    for (const instance of own.slice(0, target)) {
      if (instance.status !== 'starting' || instance.wakeLeaseOwner) continue;
      await meterInstance(app, deployment, config, group, instance);
      await waitInstanceReady(hosting, instance);
      created += 1;
    }
    if (own.length >= target || app.desiredState !== 'running') continue;
    env ??= await releaseEnvironment(app, deployment);
    const reuse = appMountFor(config, group) ? await orphanedMachineIds(appId, group) : [];
    for (let index = own.length; index < target; index++) {
      const instance = await createInstance({
        hosting, app, deployment, config, env, group, machineId: reuse.shift() ?? randomUUID(),
      });
      await waitInstanceReady(hosting, instance);
      created += 1;
    }
  }
  for (const stray of instances.filter((instance) => !(instance.processGroup in config.processes))) await destroy(stray);
  if (created + destroyed > 0) {
    await event(deployment.deploymentId, 'machines_reconciled', `Scaled: ${created} created, ${destroyed} destroyed`, { created, destroyed });
  }
  return { created, destroyed };
}

/**
 * The background reconciles still running per app. A same-app write that
 * cascades (today only the machines test's cleanup) settles them first, so its
 * FK cascade never deadlocks against an in-flight reconcile's insert; the same
 * settle is the first building block for an App's delete later.
 *
 * replica-local: the map only remembers reconciles THIS replica dispatched
 * (the setAppScale call site). Settling is always safe and only ever waits; a
 * delete that lands on another replica sees none of these and keeps today's
 * behavior, so a replica-local copy is correct rather than merely tolerated.
 */
const backgroundReconciles = new Map<string, Set<Promise<unknown>>>();

/** Register a fire-and-forget reconcile so `settleAppReconciles` can await it. */
export function trackBackgroundReconcile(appId: string, run: Promise<unknown>): void {
  const set = backgroundReconciles.get(appId) ?? new Set<Promise<unknown>>();
  backgroundReconciles.set(appId, set);
  set.add(run);
  const clean = (): void => {
    set.delete(run);
    // Prune the (empty) set and its key; only ours, never a newer one.
    if (set.size === 0 && backgroundReconciles.get(appId) === set) backgroundReconciles.delete(appId);
  };
  void run.then(clean, clean);
}

/** Resolve when every background reconcile of the app has settled (ok or failed). */
export async function settleAppReconciles(appId: string): Promise<void> {
  await Promise.allSettled([...(backgroundReconciles.get(appId) ?? [])]);
}

/**
 * The release command (`deploy.release_command`): once per release, before
 * any machine changes, in a temporary machine from the new image with the
 * release's env and secrets and no volume. The box is always
 * removed. Returns the exit code and output; the caller fails the release on a
 * non-zero exit.
 */
export async function runReleaseCommand(input: {
  hosting: AppHostingProvider;
  app: AppRow;
  deployment: DeploymentRow;
  config: AppReleaseConfig;
  env: ReleaseEnvironment;
  command: string;
  timeoutMs?: number;
}): Promise<{ exitCode: number; output: string }> {
  const { hosting, app, deployment, config, env } = input;
  const provider = deployment.hostingProvider as SandboxProviderName;
  const runtimeSpec = deployment.runtimeSpec as Record<string, unknown>;
  const group = Object.keys(config.processes)[0]!;
  const runtimeId = randomUUID();
  const machine = machineSize(config, group);
  // The supervisor runs a sleep, not the App: the temporary machine serves nothing.
  const spec = { ...runtimeSpec, command: ['sleep', 'infinity'], target_port: 0, mounts: [], checks: [] };
  const row = await registerRuntime(hosting, {
    provider,
    runtimeId,
    accountId: app.accountId,
    userId: deployment.createdBy,
    name: `app-${app.routeKey}-v${deployment.version}-release`,
    snapshotName: deployment.providerBuildId!,
    machine,
    envVars: { ...env.env, KORTIX_APP_SPEC: JSON.stringify(spec) },
  }, () => ({
    deploymentId: deployment.deploymentId,
    status: 'running',
    machineId: runtimeId,
    processGroup: RELEASE_COMMAND_GROUP,
    startedAt: new Date(),
    metadata: { role: 'release_command' },
  }));
  try {
    await startComputeSession({
      sandboxId: runtimeId, accountId: app.accountId, actorUserId: deployment.createdBy, provider,
      spec: { ...machine, gpuCount: 0 },
      workloadType: 'app', appRuntimeId: runtimeId,
      metadata: { deploymentId: deployment.deploymentId, appId: app.appId, role: 'release_command' },
    });
    const workdir = typeof runtimeSpec.workdir === 'string' ? runtimeSpec.workdir : null;
    const quoted = workdir ? `cd '${workdir.replace(/'/g, `'\\''`)}' && ` : '';
    const result = await hosting.exec(provider, row.externalId, ['sh', '-c', `${quoted}${input.command}`], input.timeoutMs ?? 300_000);
    return { exitCode: result.exitCode, output: `${result.stdout}${result.stderr ? `\n${result.stderr}` : ''}`.trim() };
  } finally {
    await teardownAppRuntimes([row!]).catch((error) => {
      logger.error('[apps] release command machine removal failed', { runtimeId, error: String(error) });
    });
  }
}
