/**
 * The edge that serves an App custom domain.
 *
 * Kortix Cloud (`cloudflare`): Cloudflare for SaaS on the Apps zone. Attaching
 * a hostname creates two things, each idempotent:
 *   1. a custom hostname: Cloudflare validates it over HTTP once the
 *      customer's CNAME points at the zone, and issues its certificate;
 *   2. a Worker route `<hostname>/*` to the script `kortix-apps-domains-<env>`
 *      (the apps-router code, one script per environment, deployed without
 *      routes of its own: wrangler.domains.toml). The script forwards to its
 *      environment's API, so the route also records which environment holds
 *      the hostname. A per-hostname route instead of `*\/*`: a catch-all route
 *      would also run the Worker for every other host on the zone. A zone holds
 *      1,000 routes, shared by every environment.
 *
 * Self-host and local (`direct`): no edge to configure. The operator's Caddy
 * issues the certificate on demand once `/v1/edge/tls-check` accepts the
 * hostname (a domain whose ownership is proven), and the API matches the real
 * Host header.
 */
import { config } from '../config';
import { appsBaseDomain, appsLocalMode } from './hostnames';
import { appDirectEdgeMode } from './public-proxy-edge';

export type EdgeHostnameState =
  | { state: 'active' }
  | { state: 'pending'; detail: string | null }
  | { state: 'failed'; detail: string };

export class DomainEdgeError extends Error {
  constructor(
    readonly code: 'app_domain_taken' | 'app_domain_edge_unavailable' | 'app_domain_edge_busy',
    message: string,
  ) {
    super(message);
    this.name = 'DomainEdgeError';
  }
}

export interface DomainEdge {
  readonly kind: 'cloudflare' | 'direct';
  /** Make the edge serve `hostname` for this environment. Returns the edge's id for it. */
  attach(hostname: string): Promise<{ edgeHostnameId: string | null }>;
  /** Where the edge is with `hostname`: its DNS and certificate. */
  status(hostname: string, edgeHostnameId: string | null): Promise<EdgeHostnameState>;
  /** Stop serving `hostname`. A hostname the edge no longer holds is not an error. */
  detach(hostname: string, edgeHostnameId: string | null): Promise<void>;
}

/* ─── Cloudflare for SaaS ───────────────────────────────────────────────── */

const CLOUDFLARE_API = 'https://api.cloudflare.com/client/v4';
const CLOUDFLARE_TIMEOUT_MS = 15_000;
/** Cloudflare calls one process runs at once. Every account shares the deployment's one API token. */
const CLOUDFLARE_CONCURRENCY = 4;

/** At most `limit` calls of `run` at once; the rest wait their turn, first come first served. */
function concurrencyLimit(limit: number) {
  let running = 0;
  // replica-local: the callers waiting for a slot in this process.
  const waiting: Array<() => void> = [];
  return async function run<T>(work: () => Promise<T>): Promise<T> {
    // A slot that frees passes straight to the next waiting caller.
    if (running < limit) running++;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await work();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else running--;
    }
  };
}

// replica-local: one budget of Cloudflare calls per process, for every edge it builds.
const cloudflareSlot = concurrencyLimit(CLOUDFLARE_CONCURRENCY);
/** Cloudflare's error code for a custom hostname that already exists on the zone. */
const DUPLICATE_CUSTOM_HOSTNAME = 1406;
const SSL_SETTINGS = { method: 'http', type: 'dv', settings: { min_tls_version: '1.2' } } as const;

interface CloudflareEnvelope<T> {
  success: boolean;
  errors?: Array<{ code: number; message: string }>;
  result: T;
}

interface CustomHostname {
  id: string;
  hostname: string;
  status: string;
  verification_errors?: string[];
  ssl?: { status?: string; validation_errors?: Array<{ message?: string }> };
}

export interface CloudflareEdgeSettings {
  apiToken: string;
  zoneId: string;
  /** The script name prefix: environment E routes its hostnames to `<worker>-<E>`. */
  worker: string;
  environment: string;
  fetchImpl?: typeof fetch;
}

class CloudflareApiError extends Error {
  constructor(readonly status: number, readonly codes: number[], message: string) {
    super(message);
  }
}

interface WorkerRoute { id: string; pattern: string; script?: string }

export function cloudflareDomainEdge(settings: CloudflareEdgeSettings): DomainEdge {
  const fetchImpl = settings.fetchImpl ?? fetch;
  const zone = `${CLOUDFLARE_API}/zones/${settings.zoneId}`;
  const script = `${settings.worker}-${settings.environment}`;

  async function call<T>(url: string, init: RequestInit = {}): Promise<T> {
    let response: Response;
    try {
      response = await cloudflareSlot(() => fetchImpl(url, {
        ...init,
        headers: {
          authorization: `Bearer ${settings.apiToken}`,
          ...(typeof init.body === 'string' ? { 'content-type': 'application/json' } : {}),
        },
        signal: AbortSignal.timeout(CLOUDFLARE_TIMEOUT_MS),
      }));
    } catch (error) {
      throw new DomainEdgeError('app_domain_edge_unavailable', `Cloudflare did not answer: ${error instanceof Error ? error.message : String(error)}`);
    }
    const body = await response.json().catch(() => null) as CloudflareEnvelope<T> | null;
    if (!response.ok || !body?.success) {
      const errors = body?.errors ?? [];
      throw new CloudflareApiError(
        response.status,
        errors.map((error) => error.code),
        errors.map((error) => `${error.code}: ${error.message}`).join('; ') || `HTTP ${response.status}`,
      );
    }
    return body.result;
  }

  /** The Worker route of `hostname`, whichever script it points at. */
  async function routeOf(hostname: string): Promise<WorkerRoute | null> {
    const pattern = `${hostname}/*`;
    const routes = await call<WorkerRoute[]>(`${zone}/workers/routes`);
    return routes.find((route) => route.pattern === pattern) ?? null;
  }

  async function findCustomHostname(hostname: string): Promise<CustomHostname | null> {
    const found = await call<CustomHostname[]>(`${zone}/custom_hostnames?hostname=${encodeURIComponent(hostname)}`);
    return found.find((entry) => entry.hostname === hostname) ?? null;
  }

  async function ensureCustomHostname(hostname: string): Promise<CustomHostname> {
    try {
      return await call<CustomHostname>(`${zone}/custom_hostnames`, {
        method: 'POST',
        body: JSON.stringify({ hostname, ssl: SSL_SETTINGS }),
      });
    } catch (error) {
      if (!(error instanceof CloudflareApiError && error.codes.includes(DUPLICATE_CUSTOM_HOSTNAME))) throw error;
      // Already on the zone with no route of another environment (checked
      // first): an earlier attach of this environment that did not finish.
      const existing = await findCustomHostname(hostname);
      if (!existing) throw error;
      return existing;
    }
  }

  async function wrap<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof DomainEdgeError) throw error;
      throw new DomainEdgeError('app_domain_edge_unavailable', `Cloudflare refused: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return {
    kind: 'cloudflare',
    attach: (hostname) => wrap(async () => {
      // The zone serves every environment. The route's script names the
      // environment that holds a hostname, so it is checked first.
      const route = await routeOf(hostname);
      if (route && route.script !== script) {
        throw new DomainEdgeError('app_domain_taken', `${hostname} is connected to an App on another Kortix environment.`);
      }
      const custom = await ensureCustomHostname(hostname);
      // A certificate whose validation timed out restarts with the same settings.
      if (/_timed_out$|^expired$/.test(custom.ssl?.status ?? '')) {
        await call(`${zone}/custom_hostnames/${custom.id}`, { method: 'PATCH', body: JSON.stringify({ ssl: SSL_SETTINGS }) });
      }
      if (!route) {
        await call(`${zone}/workers/routes`, { method: 'POST', body: JSON.stringify({ pattern: `${hostname}/*`, script }) })
          .catch(async (error: unknown) => {
            // No route, so nothing serves the hostname: take it off the zone
            // too, so a failed attach leaves nothing the domain's row does not record.
            await call(`${zone}/custom_hostnames/${custom.id}`, { method: 'DELETE' }).catch(() => undefined);
            throw error;
          });
      }
      return { edgeHostnameId: custom.id };
    }),

    status: (hostname, edgeHostnameId) => wrap(async () => {
      const custom = edgeHostnameId
        ? await call<CustomHostname>(`${zone}/custom_hostnames/${edgeHostnameId}`).catch(async (error: unknown) => {
            if (error instanceof CloudflareApiError && error.status === 404) return findCustomHostname(hostname);
            throw error;
          })
        : await findCustomHostname(hostname);
      if (!custom) return { state: 'failed', detail: 'Cloudflare no longer holds this hostname.' };
      return customHostnameState(custom);
    }),

    detach: (hostname, edgeHostnameId) => wrap(async () => {
      const route = await routeOf(hostname);
      // Never take down a hostname another environment holds.
      if (route && route.script !== script) return;
      if (route) await call(`${zone}/workers/routes/${route.id}`, { method: 'DELETE' });
      const custom = edgeHostnameId ? { id: edgeHostnameId } : await findCustomHostname(hostname);
      if (!custom) return;
      await call(`${zone}/custom_hostnames/${custom.id}`, { method: 'DELETE' }).catch((error: unknown) => {
        if (error instanceof CloudflareApiError && error.status === 404) return;
        throw error;
      });
    }),
  };
}

/** Cloudflare's hostname and certificate status, as one domain state. */
export function customHostnameState(custom: CustomHostname): EdgeHostnameState {
  const ssl = custom.ssl?.status ?? 'initializing';
  if (custom.status === 'active' && ssl === 'active') return { state: 'active' };
  if (custom.status === 'blocked' || custom.status === 'pending_blocked') {
    return { state: 'failed', detail: 'Cloudflare blocked this hostname.' };
  }
  if (/_timed_out$/.test(ssl) || ssl === 'expired') {
    const reason = custom.ssl?.validation_errors?.find((error) => error.message)?.message;
    return { state: 'failed', detail: `The certificate could not be issued (${ssl})${reason ? `: ${reason}` : ''}. Check the CNAME record, and any CAA record, then verify again.` };
  }
  if (custom.status === 'moved') return { state: 'pending', detail: 'The domain no longer points at Kortix. Check its CNAME record.' };
  const detail = custom.verification_errors?.find(Boolean)
    ?? custom.ssl?.validation_errors?.find((error) => error.message)?.message
    ?? (custom.status === 'active' ? `Issuing the certificate (${ssl}).` : 'Waiting for the CNAME record.');
  return { state: 'pending', detail };
}

/* ─── Direct (self-host, local) ─────────────────────────────────────────── */

export const directDomainEdge: DomainEdge = {
  kind: 'direct',
  attach: async () => ({ edgeHostnameId: null }),
  // The DNS check in domains.ts decides; Caddy issues the certificate on the first request.
  status: async () => ({ state: 'active' }),
  detach: async () => {},
};

/* ─── Selection ─────────────────────────────────────────────────────────── */

/**
 * The edge of this deployment, or null when it cannot serve custom domains:
 * a cloud environment without the Cloudflare settings.
 */
export function domainEdge(): DomainEdge | null {
  const token = config.KORTIX_APPS_DOMAINS_CLOUDFLARE_API_TOKEN;
  const zoneId = config.KORTIX_APPS_DOMAINS_CLOUDFLARE_ZONE_ID;
  if (token && zoneId) {
    return cloudflareDomainEdge({
      apiToken: token,
      zoneId,
      worker: config.KORTIX_APPS_DOMAINS_WORKER,
      environment: config.INTERNAL_KORTIX_ENV,
    });
  }
  if (appDirectEdgeMode() || appsLocalMode()) return directDomainEdge;
  return null;
}

/** The name customers point their domain's CNAME record at. */
export function domainCnameTarget(): string | null {
  const configured = config.KORTIX_APPS_DOMAINS_CNAME_TARGET?.trim().toLowerCase().replace(/\.$/, '');
  if (configured) return configured;
  if (appsLocalMode()) return 'cname.apps.localhost';
  const base = appsBaseDomain();
  return base ? `cname.${base}` : null;
}
