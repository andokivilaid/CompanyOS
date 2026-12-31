/**
 * Starting, trusting and advertising the in-guest egress shim.
 *
 * Three jobs, in order:
 *   1. decide whether this session gets a shim at all (most do not)
 *   2. mint a CA, start the listener, make the guest trust the CA
 *   3. hand back the env vars that point the agent's clients at it
 *
 * A fourth, `syncEgressShim`, re-does all three when the rules move under a
 * running session.
 *
 * See ./shim.ts for the architecture and ./rules.ts for where the rules and the
 * credential come from.
 */
import { spawnSync } from 'node:child_process'
import { createHash, X509Certificate } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

import { logger } from '@/lib/log/logger'
import { EgressCaRollover } from './ca-rollover'
import { createEgressShim } from './shim'
import { resolveShimConfig, type ShimConfig, shimUnavailableReason } from '@kortix/api-contract/egress-shim-rules'

/** Loopback only. Follows the daemon's `4319`/`4320` proxy convention. */
const DEFAULT_SHIM_PORT = 4321
const CA_DIR = '/tmp/kortix'
/**
 * The bundle handed to clients: the SYSTEM roots with our CA appended.
 *
 * Not our CA on its own. `SSL_CERT_FILE`, `CURL_CA_BUNDLE` and
 * `REQUESTS_CA_BUNDLE` REPLACE the default trust store rather than adding to
 * it, so pointing them at a single-cert file makes the guest trust our CA and
 * nothing else — every ordinary HTTPS call to a host with no rule then fails
 * verification. The shim would look like it had broken the internet.
 */
const CA_BUNDLE_PATH = `${CA_DIR}/egress-ca-bundle.pem`
/** Our CA alone, for `NODE_EXTRA_CA_CERTS`, which ADDS rather than replaces. */
const CA_ONLY_PATH = `${CA_DIR}/egress-ca.pem`

/** Where Debian-family images keep the concatenated system roots. */
const SYSTEM_BUNDLES = [
  '/etc/ssl/certs/ca-certificates.crt',
  '/etc/pki/tls/certs/ca-bundle.crt',
]

interface StartedEgressShim {
  /** Hosts the shim terminates. Everything else tunnels blind. */
  readonly hosts: readonly string[]
  /** Env for the AGENT's clients — see {@link egressShimAgentEnv}. */
  readonly env: Readonly<Record<string, string>>
  stop(): void
}

function atomicWrite(path: string, contents: string, mode: number): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o755 })
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, contents, { encoding: 'utf8', mode })
  renameSync(tmp, path)
}

/** System roots + our CA, so adding trust never subtracts any. */
function writeTrustBundle(certs: readonly string[]): void {
  const certPem = certs.join('\n')
  let system = ''
  for (const candidate of SYSTEM_BUNDLES) {
    if (!existsSync(candidate)) continue
    try {
      system = readFileSync(candidate, 'utf8')
      break
    } catch {
      // Unreadable is the same as absent for our purposes; keep looking.
    }
  }
  if (!system) {
    // Better to ship our CA alone than nothing, but say so loudly: on this
    // image the replace-semantics vars will narrow trust to our CA only.
    logger.warn('[egress-shim] no system CA bundle found; trust bundle holds only the shim CA', {
      looked: SYSTEM_BUNDLES,
    })
  }
  // update-ca-certificates may have put a previous shim CA in the base bundle.
  // Strip it before appending exactly the current overlap, even after a daemon swap.
  const base = system.replace(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----\r?\n?/g, (pem) => {
    try {
      const cert = new X509Certificate(pem)
      return cert.ca && cert.subject === cert.issuer && /^CN=Kortix Egress CA \(/m.test(cert.subject) ? '' : pem
    } catch {
      return pem
    }
  })
  const joined = base.trim() ? `${base.trimEnd()}\n${certPem.trimEnd()}\n` : certPem
  // Each replacement is atomic. The issuer does not switch unless both succeed.
  atomicWrite(CA_BUNDLE_PATH, joined, 0o644)
  atomicWrite(CA_ONLY_PATH, certPem, 0o644)
  if (!installSystemTrust(certs)) {
    logger.info('[egress-shim] only the client trust bundles were updated')
  }
}

/**
 * Add the CA to the OS store as well, best effort.
 *
 * The env vars below already cover every runtime we measured, so this is
 * belt-and-braces for a client that reads neither. It needs root and the
 * Debian helper; a failure is logged and ignored rather than fatal.
 */
function installSystemTrust(certs: readonly string[]): boolean {
  // Most daemon builds run as a regular user; those clients use the bundles.
  if (process.getuid?.() !== 0) return false
  const target = '/usr/local/share/ca-certificates/kortix-egress.crt'
  const overlap = '/usr/local/share/ca-certificates/kortix-egress-overlap.crt'
  try {
    const [first, second] = certs
    if (!first) return false
    atomicWrite(target, first, 0o644)
    if (second) atomicWrite(overlap, second, 0o644)
    else rmSync(overlap, { force: true })
    const result = spawnSync('update-ca-certificates', ['--fresh'], { stdio: 'ignore', timeout: 30_000 })
    return result.status === 0
  } catch {
    return false
  }
}

/**
 * The env an agent's clients need. Measured per runtime, which found the
 * earlier assumption (that this needed an LD_PRELOAD shim) was wrong and a
 * handful of variables is enough.
 *
 *   curl / bun fetch / git   honour `https_proxy` unaided
 *   node fetch (undici)      ignores it WITHOUT `NODE_USE_ENV_PROXY=1`
 *   python requests          honours it, but needs `REQUESTS_CA_BUNDLE`
 *
 * `NO_PROXY` carries the Kortix API host so the in-sandbox CLI and the daemon's
 * own callbacks do not take a pointless extra hop through a proxy that would
 * only tunnel them blind anyway.
 */
export function egressShimAgentEnv(port: number, apiUrl: string): Record<string, string> {
  const proxy = `http://127.0.0.1:${port}`
  let apiHost = ''
  try {
    apiHost = new URL(apiUrl).hostname
  } catch {
    // A malformed KORTIX_API_URL is not worth failing the shim over; the
    // bypass list just loses one entry.
  }
  const noProxy = ['localhost', '127.0.0.1', '::1', apiHost].filter(Boolean).join(',')
  return {
    HTTPS_PROXY: proxy,
    https_proxy: proxy,
    NO_PROXY: noProxy,
    no_proxy: noProxy,
    // ADDS to the default store.
    NODE_EXTRA_CA_CERTS: CA_ONLY_PATH,
    NODE_USE_ENV_PROXY: '1',
    // REPLACE the default store — hence the combined bundle, not CA_ONLY_PATH.
    REQUESTS_CA_BUNDLE: CA_BUNDLE_PATH,
    CURL_CA_BUNDLE: CA_BUNDLE_PATH,
    SSL_CERT_FILE: CA_BUNDLE_PATH,
    GIT_SSL_CAINFO: CA_BUNDLE_PATH,
  }
}

/**
 * The started shim's env, or `{}` when no shim runs.
 *
 * A module-level accessor rather than a value threaded through call sites,
 * because there is exactly ONE shim per daemon and every `writeAgentEnvFile`
 * call (at boot and on every env push) needs its env. The
 * threading version had a real failure mode: miss one site and the agent's
 * shells silently lack the proxy, so requests leave uncredentialed and the
 * upstream 401 reads as a bad secret.
 *
 * Empty when no shim runs, so every consumer can spread it unconditionally.
 */
let started: StartedEgressShim | null = null

/**
 * The configuration the running listener was armed with, as a comparable
 * string. Null whenever nothing is armed.
 *
 * Kept so a live re-arm (`syncEgressShim`) can tell a real rule change from a
 * routine env push. Restarting on an unchanged catalog would tear down the
 * agent's in-flight tunnels for nothing, and the hot push arrives on every
 * secret-CRUD fan-out, not only the ones that touch a boundary secret.
 *
 * Covers the WHOLE resolved config rather than the rules alone: the broker
 * target and the session credential are baked into the listener at start, so a
 * move in either leaves a shim that relays to the wrong place or with a dead
 * token. The credential is hashed, so this string is inert.
 */
let armedSignature: string | null = null

function shimConfigSignature(config: ShimConfig | null): string | null {
  if (!config) return null
  return JSON.stringify({
    rules: config.rules
      .map((rule) => `${rule.identifier}:${[...rule.hosts].sort().join(',')}`)
      .sort(),
    apiUrl: config.apiUrl,
    projectId: config.projectId,
    token: createHash('sha256').update(config.token).digest('hex').slice(0, 16),
  })
}

export function egressShimEnv(): Readonly<Record<string, string>> {
  return started?.env ?? {}
}

/**
 * The port the shim uses, whether or not one is running.
 *
 * The proxy blocklists are built ONCE at daemon startup, before the shim may
 * exist (the fork-adoption path starts it much later). So this reports the
 * configured port rather than a live one — a blocklist that depended on
 * start order would leave the port routable exactly when a fork adopts a
 * session, which is the case hardest to notice.
 */
export function egressShimPort(env: NodeJS.ProcessEnv = process.env): number {
  return Number(env.KORTIX_EGRESS_SHIM_PORT) || DEFAULT_SHIM_PORT
}

// Capability changes replace the listener, not this sandbox's trust lifecycle.
let sessionCa: EgressCaRollover | null = null
let sessionCaSeed: string | null = null

/** Stop the listener. The in-memory CA survives a same-session re-arm. */
export function stopEgressShim(): void {
  started?.stop()
}

/**
 * Start the shim for this session, or return null when it does not get one.
 *
 * Null is the ordinary outcome: a session with no network-boundary secret has
 * nothing to relay, and standing up a TLS-terminating proxy for it would be
 * pure risk. A session that WANTED one but cannot have it is logged with the
 * missing piece named — see `shimUnavailableReason`, because a silent no-shim
 * surfaces later as an upstream 401 that looks like a bad credential.
 */
export async function startEgressShim(
  env: NodeJS.ProcessEnv = process.env,
): Promise<StartedEgressShim | null> {
  const config = resolveShimConfig(env)
  if (!config) {
    const reason = shimUnavailableReason(env)
    if (reason) {
      logger.error('[egress-shim] this session has network-boundary secrets but cannot relay', {
        reason,
        consequence: 'requests will leave without the credential and the upstream will reject them',
      })
    }
    return null
  }

  const port = egressShimPort(env)
  const hosts = [...new Set(config.rules.flatMap((rule) => rule.hosts))]
  const caSeed = env.KORTIX_SESSION_ID?.trim() || config.projectId
  if (!sessionCa || sessionCaSeed !== caSeed) {
    sessionCa = new EgressCaRollover(caSeed.slice(0, 8), writeTrustBundle, (outcome) => {
      if (outcome === 'failed') logger.error('[egress-shim] CA renewal failed')
      else logger.info('[egress-shim] CA renewal', { outcome })
    })
    sessionCaSeed = caSeed
  }
  const rollover = sessionCa
  const ca = rollover.refresh()

  const server = await createEgressShim({
    ca: () => rollover.refresh(),
    rules: config.rules,
    apiUrl: config.apiUrl,
    projectId: config.projectId,
    token: config.token,
    onError: (where, err) => logger.warn('[egress-shim] error', { where, error: err.message }),
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    // Loopback ONLY. The decrypted leg must never be reachable from outside
    // this container, and binding to one interface is also why the shim needs
    // no proxy authentication: it serves exactly one sandbox, so there is no
    // second tenant to tell apart. (The API-side ancestor DID authenticate, and
    // its 407 challenge is what broke `git` until the response framing was
    // fixed — a bug class this design does not have.)
    server.listen(port, '127.0.0.1', () => resolve())
  })

  logger.info('[egress-shim] listening', {
    port,
    hosts,
    identifiers: config.rules.map((rule) => rule.identifier),
    caFingerprint: ca?.fingerprint.slice(0, 16),
    caNotAfter: ca?.notAfter.toISOString(),
  })

  started = {
    hosts,
    env: egressShimAgentEnv(port, config.apiUrl),
    stop: () => {
      started = null
      armedSignature = null
      try {
        server.close()
      } catch {
        // Shutdown races are not worth a stack trace.
      }
    },
  }
  armedSignature = shimConfigSignature(config)
  return started
}

/** What a live re-arm did. `failed` means this session has no working shim. */
export interface EgressShimSyncResult {
  readonly outcome: 'unchanged' | 'started' | 'restarted' | 'stopped' | 'failed'
  /** Hosts the shim now terminates; empty when none runs. */
  readonly hosts: readonly string[]
  readonly error?: string
}

/**
 * Re-arm the shim from the CURRENT env, after a mid-session capability push.
 *
 * `startEgressShim` runs once in a daemon's life, at boot, long before a user
 * adds a secret to a live session. That push delivers a new
 * `KORTIX_SECRET_CAPABILITIES`, but without a re-arm the agent env file spreads
 * `egressShimEnv()`, which is still `{}` because nothing ever started a
 * listener. So the secret silently did nothing until the session was
 * restarted — the save reported success, the catalog landed, and every
 * request still left uncredentialed.
 *
 * Stop-then-start rather than a reconfigure: the rules are baked into the
 * listener (and into every leaf it has issued) at construction. The listening
 * socket is released by `close()` before it returns, so the rebind does not
 * race even while a tunnel is still draining. A same-session re-arm preserves
 * the CA rollover state and the trust already installed in clients.
 *
 * Never throws. A shim that will not come up is a boundary secret that will not
 * work, but it is not a reason to fail the rest of an env push — the project
 * secrets, model and gateway mode in the same body are independent of it.
 */
export async function syncEgressShim(
  env: NodeJS.ProcessEnv = process.env,
): Promise<EgressShimSyncResult> {
  const next = resolveShimConfig(env)
  const nextSignature = shimConfigSignature(next)
  if (nextSignature === armedSignature) {
    if (started) sessionCa?.refresh()
    return { outcome: 'unchanged', hosts: started?.hosts ?? [] }
  }

  const wasArmed = started !== null
  if (wasArmed) stopEgressShim()

  if (!next) {
    // The last boundary secret went away. Stopping is not enough on its own:
    // the caller must rewrite the agent env file straight after, or the agent's
    // shells keep pointing HTTPS_PROXY at a listener that is gone — worse than
    // never having armed one.
    logger.info('[egress-shim] no boundary rules remain; listener stopped')
    return { outcome: 'stopped', hosts: [] }
  }

  try {
    const shim = await startEgressShim(env)
    if (!shim) {
      // `resolveShimConfig` said yes a moment ago, so this is the unavailable
      // path and startEgressShim has already logged which piece is missing.
      return { outcome: 'failed', hosts: [], error: 'shim did not start' }
    }
    logger.info('[egress-shim] re-armed from a live env push', {
      hosts: shim.hosts,
      restarted: wasArmed,
    })
    return { outcome: wasArmed ? 'restarted' : 'started', hosts: shim.hosts }
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err)
    logger.error('[egress-shim] failed to arm on a live env push', {
      error,
      consequence: 'requests will leave without the credential until the session restarts',
    })
    return { outcome: 'failed', hosts: [], error }
  }
}
