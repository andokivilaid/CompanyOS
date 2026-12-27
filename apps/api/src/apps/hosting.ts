import { createHash, createHmac } from 'node:crypto';
import { config, type SandboxProviderName } from '../config';
import { masterKeysForReading } from '../shared/master-key';
import { logger } from '../lib/logger';
import {
  getProvider,
  type ProvisionResult,
  type ResolvedSandboxIngress,
  type SandboxIngressRequest,
  type SandboxProvider,
  type SandboxStatus,
} from '../platform/providers';
import {
  getSandboxProvider,
  type BuildLogTap,
  type SandboxProviderAdapter,
} from '../snapshots/providers';
import {
  diagnoseAppRuntime,
  type AppRuntimeDiagnosis,
  type DiagnosisTarget,
} from './runtime-diagnosis';

/**
 * A provider proxy answers 502 "upstream unreachable" when nothing listens on
 * the control port: kortix-appd is not running. Say that, not "upstream".
 */
export function describeControlError(message: string): string {
  if (!/status returned 502/.test(message) || !/unreachable|failed to connect|connection refused/i.test(message)) return message;
  return `kortix-appd is unreachable on its control port ${APP_CONTROL_PORT}: nothing answers there, so the supervisor `
    + `exited or never started (${message})`;
}

export const APP_CONTROL_PORT = 7331;
export const APP_INGRESS_PORT = 8080;
const APP_PROVIDER_WAKE_TIMEOUT_MS = 30_000;
const APP_PROVIDER_WAKE_POLL_MS = 250;
const APP_PROVIDER_STOP_SETTLE_TIMEOUT_MS = 30_000;
const APP_PROVIDER_STOP_SETTLE_POLL_MS = 2_000;
const APPD_RESTART_INTERVAL_MS = 5_000;

export interface AppMachineSpec {
  cpuCores: number;
  memoryGb: number;
  diskGb: number;
}

/**
 * A Platinum App template carries these minimal defaults; each machine passes
 * its own size at create (Platinum enforces the template's as a floor), so a
 * resize never rebuilds the image.
 */
export const APP_TEMPLATE_MACHINE: AppMachineSpec = { cpuCores: 1, memoryGb: 1, diskGb: 1 };

/** An instance's machine size for the meter: recorded at create, else the App's (a row from before machines). */
export function instanceMachine(
  instance: { metadata: unknown },
  app: { cpuCores: number; memoryGb: number; diskGb: number },
): AppMachineSpec {
  const recorded = (instance.metadata as { machine?: AppMachineSpec } | null)?.machine;
  return recorded ?? { cpuCores: app.cpuCores, memoryGb: app.memoryGb, diskGb: app.diskGb };
}

/** The size an App image is built with on this provider. */
export function appTemplateMachine(provider: SandboxProviderName, machine: AppMachineSpec): AppMachineSpec {
  return provider === 'platinum' ? APP_TEMPLATE_MACHINE : machine;
}

export interface BuildAppImageInput {
  provider: SandboxProviderName;
  snapshotName: string;
  slug: string;
  sourceDir?: string;
  dockerfile: string;
  runtimeSpec: Record<string, unknown>;
  machine: AppMachineSpec;
  logTap?: BuildLogTap;
}

export interface StartAppRuntimeInput {
  provider: SandboxProviderName;
  runtimeId: string;
  accountId: string;
  userId: string;
  name: string;
  snapshotName: string;
  machine: AppMachineSpec;
  envVars?: Record<string, string>;
  /** An always-on App: the provider must never auto-stop it (Platinum: auto_stop_minutes 0). */
  alwaysOn?: boolean;
  /** Volumes mounted at create, keyed by guest path (Platinum volume names). */
  volumes?: Record<string, { volume: string }>;
}

export interface AppRuntimeHandle extends ProvisionResult {
  provider: SandboxProviderName;
  runtimeId: string;
  controlTokenHash: string;
}

export interface AppdStatus {
  status: string;
  ready: boolean;
  started_at?: string;
  restarts?: number;
  last_exit?: string;
  /** Why the supervisor failed, e.g. `mount_missing` (a volume is not mounted in the guest). */
  reason?: string;
  checks?: Array<{ name: string; type: string; port: number; path?: string; status: string; output?: string; checked_at?: string }>;
}

interface HostingDependencies {
  snapshotProvider: (provider: SandboxProviderName) => SandboxProviderAdapter;
  runtimeProvider: (provider: SandboxProviderName) => SandboxProvider;
  fetch: typeof globalThis.fetch;
  controlSecret: string;
  /** Master keys a rotation replaced: an App started before it holds a bearer made with one. */
  previousControlSecrets: string[];
  sleep: (ms: number) => Promise<void>;
  stopSettleTimeoutMs: number;
  /** HTTP ingress through the shared preview-link cache (sandbox-proxy/backend.ts). */
  cachedIngress: (
    sandbox: { externalId: string; provider: string },
    request: SandboxIngressRequest,
  ) => Promise<ResolvedSandboxIngress>;
  forgetIngress: (externalId: string, port: number) => Promise<void>;
}

// Loaded on first use: sandbox-proxy/backend brings the session proxy's whole
// import graph, and every module that imports hosting.ts would load it, test
// files with narrow module stubs included.
const previewLinks = () => import('../sandbox-proxy/backend');

function defaultDependencies(): HostingDependencies {
  return {
    snapshotProvider: (provider) => getSandboxProvider(provider),
    runtimeProvider: (provider) => getProvider(provider),
    fetch: globalThis.fetch,
    controlSecret: config.API_KEY_SECRET,
    previousControlSecrets: masterKeysForReading().slice(1),
    sleep: (ms) => Bun.sleep(ms),
    stopSettleTimeoutMs: APP_PROVIDER_STOP_SETTLE_TIMEOUT_MS,
    cachedIngress: async (sandbox, request) => (await previewLinks()).resolveSandboxIngress(sandbox, request),
    forgetIngress: async (externalId, port) => (await previewLinks()).invalidatePreviewLink(externalId, port),
  };
}

/**
 * The database stores only this hash. The API reconstructs the bearer from the
 * stable runtime id and a server secret after process restarts.
 */
export function appControlToken(runtimeId: string, secret: string): string {
  if (!runtimeId) throw new Error('runtimeId is required');
  if (!secret) throw new Error('App control secret is required');
  return createHmac('sha256', secret)
    .update('kortix-appd-control:v1\0')
    .update(runtimeId)
    .digest('base64url');
}

export function appControlTokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export class AppHostingProvider {
  private readonly dependencies: HostingDependencies;

  constructor(dependencies: Partial<HostingDependencies> = {}) {
    this.dependencies = { ...defaultDependencies(), ...dependencies };
  }

  async buildImage(input: BuildAppImageInput): Promise<void> {
    await this.dependencies.snapshotProvider(input.provider).buildSnapshot(
      {
        snapshotName: input.snapshotName,
        userDockerfile: input.dockerfile,
        spec: (({ cpuCores, memoryGb, diskGb }) => ({ cpu: cpuCores, memoryGb, diskGb }))(
          appTemplateMachine(input.provider, input.machine),
        ),
        slug: input.slug,
        runtimeProfile: 'app',
        appContext: {
          sourceDir: input.sourceDir,
          runtimeSpec: input.runtimeSpec,
        },
      },
      input.logTap,
    );
  }

  async createRuntime(input: StartAppRuntimeInput): Promise<AppRuntimeHandle> {
    const token = appControlToken(input.runtimeId, this.dependencies.controlSecret);
    const provider = this.dependencies.runtimeProvider(input.provider);
    const result = await provider.create({
      accountId: input.accountId,
      userId: input.userId,
      name: input.name,
      snapshot: input.snapshotName,
      workloadType: 'app',
      resourceSpec: input.machine,
      publishedPorts: [APP_CONTROL_PORT, APP_INGRESS_PORT],
      envVars: { ...input.envVars, KORTIX_APPD_TOKEN: token },
      ...(input.volumes && Object.keys(input.volumes).length > 0 ? { volumes: input.volumes, volumesRequired: true } : {}),
      // On-demand Apps keep the provider's idle backstop. An always-on App opts
      // out of it: on Platinum 0 means persistent.
      ...(input.alwaysOn ? { autoStopInterval: 0 } : {}),
    });
    try {
      await provider.ensureAppRuntimeStarted(result.externalId);
    } catch (error) {
      await provider.remove(result.externalId).catch(() => {});
      throw error;
    }
    return {
      ...result,
      provider: input.provider,
      runtimeId: input.runtimeId,
      controlTokenHash: appControlTokenHash(token),
    };
  }

  async start(provider: SandboxProviderName, externalId: string): Promise<void> {
    const runtimeProvider = this.dependencies.runtimeProvider(provider);
    try {
      await runtimeProvider.start(externalId);
    } catch (error) {
      // Concurrent cold requests can both observe the provider-stopped signal.
      // Treat an already-running provider as a successful idempotent start.
      const status = await runtimeProvider.getStatus(externalId).catch(() => 'unknown' as const);
      if (status !== 'running') throw error;
    }
    await this.waitForProviderRunning(runtimeProvider, externalId);
    await runtimeProvider.ensureAppRuntimeStarted(externalId);
  }

  /**
   * Start kortix-appd inside a VM that already runs. It never starts the VM:
   * a stopped VM refuses the exec, so a VM start always goes through the wake
   * gate (entitlement, concurrency, billing) in `ensureAppRuntimeRunning`.
   */
  async startSupervisor(provider: SandboxProviderName, externalId: string): Promise<void> {
    await this.dependencies.runtimeProvider(provider).ensureAppRuntimeStarted(externalId);
  }

  /** The provider's own answer. The database row can be wrong about it. */
  async providerStatus(provider: SandboxProviderName, externalId: string): Promise<SandboxStatus> {
    return this.dependencies.runtimeProvider(provider).getStatus(externalId);
  }

  async ensureRunning(provider: SandboxProviderName, externalId: string): Promise<void> {
    const runtimeProvider = this.dependencies.runtimeProvider(provider);
    await runtimeProvider.ensureRunning(externalId);
    await this.waitForProviderRunning(runtimeProvider, externalId);
    await runtimeProvider.ensureAppRuntimeStarted(externalId);
  }

  private async waitForProviderRunning(
    runtimeProvider: SandboxProvider,
    externalId: string,
  ): Promise<void> {
    const deadline = Date.now() + APP_PROVIDER_WAKE_TIMEOUT_MS;
    let recovered = false;
    while (Date.now() < deadline) {
      const providerStatus = await runtimeProvider.getStatus(externalId);
      if (providerStatus === 'running') return;
      if (providerStatus === 'removed' || providerStatus === 'terminal') {
        // A failed start (Platinum `failed-start`) keeps its disk and takes a
        // start again; without this the App shows "Starting" on every request.
        // After the recovery the old state can linger: wait it out to the deadline.
        if (!recovered && runtimeProvider.recoverInPlace) {
          recovered = (await runtimeProvider.recoverInPlace(externalId).catch(() => 'unavailable')) === 'recovering';
        }
        if (!recovered) throw new Error(`App provider runtime ${externalId} entered ${providerStatus} while waking`);
      }
      await this.dependencies.sleep(APP_PROVIDER_WAKE_POLL_MS);
    }
    throw new Error(`App provider runtime ${externalId} did not become running within ${APP_PROVIDER_WAKE_TIMEOUT_MS}ms`);
  }

  /**
   * Resolve the runtime provider for a teardown operation, tolerating a
   * provider this deployment can no longer construct. A legacy runtime can name
   * a provider that has since been disabled (its API key is unset) or retired;
   * the remote sandbox is then unreachable regardless. Returning null lets stop
   * and remove complete as a no-op success instead of throwing a 500/502 that
   * blocks App delete, idle-reap, and deploy supersede.
   */
  private resolveRuntimeProvider(provider: SandboxProviderName): SandboxProvider | null {
    try {
      return this.dependencies.runtimeProvider(provider);
    } catch (error) {
      logger.warn('[apps] teardown skipped: sandbox provider is not resolvable', {
        provider,
        reason: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  async stop(provider: SandboxProviderName, externalId: string): Promise<void> {
    const runtimeProvider = this.resolveRuntimeProvider(provider);
    if (!runtimeProvider) return;
    try {
      await runtimeProvider.stop(externalId);
    } catch (error) {
      // Provider stop endpoints are not consistently idempotent (Daytona, since
      // removed, rejected a second stop after it archived the sandbox).
      // Confirm provider truth before deciding whether the operation failed.
      let status = await runtimeProvider.getStatus(externalId).catch(() => 'unknown' as const);
      if (status === 'stopped' || status === 'removed') return;
      // A conflict can also mean the sandbox is mid-flight between provider
      // states: a stop refused while a start, archive or restore is running,
      // with the reported state still reading running at that instant. The desired state is stopped
      // either way, so give the transition a bounded window to settle — a
      // sandbox that reports stopped or removed satisfies the request, and one
      // that stays running accepts a stop retry. Exhausting the window keeps
      // the enriched rethrow below.
      const settleDeadline = Date.now() + this.dependencies.stopSettleTimeoutMs;
      while (Date.now() < settleDeadline) {
        if (status === 'running') {
          const stopped = await runtimeProvider.stop(externalId).then(
            () => true,
            () => false,
          );
          if (stopped) return;
        }
        await this.dependencies.sleep(APP_PROVIDER_STOP_SETTLE_POLL_MS);
        status = await runtimeProvider.getStatus(externalId).catch(() => 'unknown' as const);
        if (status === 'stopped' || status === 'removed') return;
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`${message} (provider status: ${status})`, { cause: error });
    }
  }

  async remove(provider: SandboxProviderName, externalId: string): Promise<void> {
    const runtimeProvider = this.resolveRuntimeProvider(provider);
    if (!runtimeProvider) return;
    await runtimeProvider.remove(externalId);
  }

  /** Run one command in the box through the provider's own channel (the release command). */
  async exec(provider: SandboxProviderName, externalId: string, command: string[], timeoutMs: number) {
    const runtimeProvider = this.dependencies.runtimeProvider(provider);
    if (!runtimeProvider.exec) throw new Error(`The ${provider} provider cannot run a command in a machine`);
    return runtimeProvider.exec(externalId, command, { timeoutMs });
  }

  /**
   * Where to send a request for this machine's port, and the provider token it
   * carries. HTTP reads the shared preview-link cache: one provider call per
   * sandbox port per 5 minutes, shared by concurrent requests. Each request
   * used to mint its own token (Platinum `POST /expose`), so a page with 212
   * files made 212 provider calls and 212 revocation lookups at once, and the
   * provider refused up to half of them. A WebSocket upgrade, one per
   * connection, still resolves fresh.
   */
  async ingress(
    provider: SandboxProviderName,
    externalId: string,
    transport: 'http' | 'websocket' = 'http',
    /** A named service's own port; default the supervisor's ingress (the `http` service). */
    port: number = APP_INGRESS_PORT,
  ): Promise<ResolvedSandboxIngress> {
    if (transport === 'websocket') {
      return this.dependencies.runtimeProvider(provider).resolveIngress(externalId, { port, transport });
    }
    return this.dependencies.cachedIngress({ externalId, provider }, { port, transport: 'http' });
  }

  /** Drop the cached HTTP ingress of a port: the provider edge refused its token. */
  async forgetIngress(externalId: string, port: number = APP_INGRESS_PORT): Promise<void> {
    await this.dependencies.forgetIngress(externalId, port);
  }

  async status(
    provider: SandboxProviderName,
    externalId: string,
    runtimeId: string,
  ): Promise<AppdStatus> {
    const response = await this.controlRequest(provider, externalId, runtimeId, '/v1/status');
    if (!response.ok) {
      throw new Error(`kortix-appd status returned ${response.status}: ${(await response.text()).slice(0, 300)}`);
    }
    return response.json() as Promise<AppdStatus>;
  }

  async logs(
    provider: SandboxProviderName,
    externalId: string,
    runtimeId: string,
    after = 0,
    limit = 200,
  ): Promise<unknown> {
    const query = new URLSearchParams({
      after: String(Math.max(0, Math.trunc(after))),
      limit: String(Math.max(1, Math.min(1000, Math.trunc(limit)))),
    });
    const response = await this.controlRequest(
      provider,
      externalId,
      runtimeId,
      `/v1/logs?${query}`,
    );
    if (!response.ok) {
      throw new Error(`kortix-appd logs returned ${response.status}: ${(await response.text()).slice(0, 300)}`);
    }
    return response.json();
  }

  async waitUntilReady(
    provider: SandboxProviderName,
    externalId: string,
    runtimeId: string,
    timeoutMs = 120_000,
  ): Promise<AppdStatus> {
    const deadline = Date.now() + timeoutMs;
    let lastError = 'runtime did not answer';
    let lastRestartError: string | null = null;
    let nextRestartAt = 0;
    while (Date.now() < deadline) {
      try {
        const status = await this.status(provider, externalId, runtimeId);
        if (status.ready && status.status === 'running') return status;
        if (status.status === 'failed') {
          throw new Error(`kortix-appd failed${status.reason ? ` (${status.reason})` : ''}${status.last_exit ? `: ${status.last_exit}` : ''}`);
        }
        lastError = `status=${status.status} ready=${status.ready}`;
      } catch (error) {
        if (error instanceof Error && error.message.startsWith('kortix-appd failed')) throw error;
        lastError = describeControlError(error instanceof Error ? error.message : String(error));
        const unauthorized = /kortix-appd status returned (?:401|403):/.test(lastError);
        if (!unauthorized && Date.now() >= nextRestartAt) {
          nextRestartAt = Date.now() + APPD_RESTART_INTERVAL_MS;
          try {
            await this.dependencies.runtimeProvider(provider).ensureAppRuntimeStarted(externalId);
            lastRestartError = null;
          } catch (restartError) {
            // Kept apart: the next status poll overwrites lastError within 500 ms.
            lastRestartError = restartError instanceof Error ? restartError.message : String(restartError);
          }
        }
      }
      await this.dependencies.sleep(500);
    }
    const restart = lastRestartError ? `; starting kortix-appd failed: ${lastRestartError.slice(0, 300)}` : '';
    throw new Error(`App readiness timed out after ${timeoutMs}ms (${lastError}${restart})`);
  }

  /**
   * Describe a machine that failed readiness, before it is removed: appd's
   * status and log ring when it answers, else its bootstrap log, plus its
   * process ids, listening ports and mounts read through the provider's file
   * channel. Best-effort; never throws.
   */
  async diagnose(
    provider: SandboxProviderName,
    externalId: string,
    runtimeId: string,
    target: DiagnosisTarget,
  ): Promise<AppRuntimeDiagnosis> {
    const runtimeProvider = this.resolveRuntimeProvider(provider);
    const readGuestFile = runtimeProvider?.readGuestFile?.bind(runtimeProvider);
    return diagnoseAppRuntime({
      status: () => this.status(provider, externalId, runtimeId),
      logLines: async () => {
        // The ring returns oldest first from a cursor; page to its end. The
        // diagnosis drops Caddy's per-request lines before it keeps the tail.
        let cursor = 0;
        let tail: string[] = [];
        for (let page = 0; page < 12; page++) {
          const body = await this.logs(provider, externalId, runtimeId, cursor, 1000) as {
            entries?: Array<{ source?: string; line?: string }>;
            next_cursor?: number;
          };
          const entries = body.entries ?? [];
          tail = [...tail, ...entries.map((entry) => `[${entry.source ?? 'app'}] ${entry.line ?? ''}`)].slice(-2_000);
          if (entries.length < 1000 || !body.next_cursor || body.next_cursor === cursor) break;
          cursor = body.next_cursor;
        }
        return tail;
      },
      ...(readGuestFile
        ? {
            readFile: async (path: string, tailBytes?: number) => {
              // A /proc file reads back empty through a file channel (its size
              // is 0); it is read with `cat` through the provider's exec.
              if (path.startsWith('/proc/') && runtimeProvider?.exec) {
                const result = await runtimeProvider.exec(externalId, ['cat', path], { timeoutMs: 10_000 });
                if (result.exitCode !== 0) throw new Error(`cat ${path} exited ${result.exitCode}: ${result.stderr.slice(0, 200)}`);
                return result.stdout;
              }
              return readGuestFile(externalId, path, tailBytes ? { tailBytes } : {});
            },
          }
        : {}),
    }, target);
  }

  private async controlRequest(
    provider: SandboxProviderName,
    externalId: string,
    runtimeId: string,
    path: string,
  ): Promise<Response> {
    const ingress = await this.dependencies.runtimeProvider(provider).resolveIngress(externalId, {
      port: APP_CONTROL_PORT,
      path,
      transport: 'http',
    });
    const send = (secret: string) =>
      this.dependencies.fetch(`${ingress.url.replace(/\/$/, '')}${path}`, {
        headers: {
          ...ingress.headers,
          Authorization: `Bearer ${appControlToken(runtimeId, secret)}`,
        },
        signal: AbortSignal.timeout(10_000),
      });
    let response = await send(this.dependencies.controlSecret);
    // An App started before a master-key rotation holds the bearer made with
    // the previous key until it is redeployed (shared/master-key.ts).
    for (const previous of this.dependencies.previousControlSecrets) {
      if (response.status !== 401) break;
      response = await send(previous);
    }
    return response;
  }
}
