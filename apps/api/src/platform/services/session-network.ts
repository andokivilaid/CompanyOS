/**
 * The outbound network of a session's sandbox: its agent's environment
 * `network` (kortix.yaml), compiled for the provider.
 *
 * Omitted is open internet, and no policy is sent. `allow` and `deny` are
 * enforced by Platinum outside the box (host nftables plus the SNI/Host egress
 * proxy), so a restricted environment runs on Platinum only and never fails
 * over to a provider that cannot enforce it. An `allow` policy always keeps
 * the Kortix hosts the box itself calls reachable (`kortixBoxHosts`), so the
 * session's model calls, CLI, git and secrets relay keep working.
 */
import { isIP } from 'node:net';
import { sessionSandboxes } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { compileNetworkPolicy, type CompiledNetworkPolicy, type EnvironmentNetwork } from '@kortix/shared/sandbox';
import { config } from '../../config';
import { db } from '../../shared/db';
import { getConfigArchiveStore } from '../../config-releases/store';
import { projectSnapshotProbeUrls } from '../../git-proxy/project-snapshot-store';
import { resolveLlmGatewayBaseUrl } from '../../llm-gateway/sandbox-base-url';
import { NETWORK_POLICY_PLATINUM_ONLY_MESSAGE } from './sandbox-provisioning-error';

/** What a provider enforces: Platinum's `allow_out` / `deny_out`. */
export interface SessionNetworkOption {
  allowOut: string[];
  denyOut: string[];
}

const PROBE_KEY = 'session-network-host-probe';

/**
 * The hostname of `url` as a provider host list accepts it (ASCII, punycode
 * for an IDN, no scheme or port), or null for an IP literal, localhost or a
 * value that is not a URL. A box never reaches those through the internet.
 */
export function boxHost(url: string): string | null {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
  if (!host || host === 'localhost' || host.endsWith('.localhost')) return null;
  if (isIP(host.replace(/^\[|\]$/g, ''))) return null;
  return host;
}

/**
 * The Kortix hosts the box itself calls: the API (KORTIX_URL, the tunnel in
 * local dev; also the git proxy and the secrets broker), the LLM gateway, and
 * the object stores the box downloads its boot files from (config release, pi
 * packages, project snapshots). Signing a download URL is local, so this makes
 * no request.
 */
export async function kortixBoxHosts(): Promise<string[]> {
  const urls = await Promise.all(
    [
      config.KORTIX_URL,
      resolveLlmGatewayBaseUrl(config.KORTIX_URL),
      ...projectSnapshotProbeUrls(PROBE_KEY),
      // Signed for KORTIX_CONFIG_ARCHIVE_PUBLIC_URL when set: the host the box downloads from.
      getConfigArchiveStore().signedUrl(PROBE_KEY, 60),
    ].map((url) => Promise.resolve(url).catch(() => '')),
  );
  return [...new Set(urls.map(boxHost).filter((host): host is string => host !== null))];
}

/** The provider shape of a compiled policy, or undefined for open internet. */
export function providerNetworkOption(policy: CompiledNetworkPolicy): SessionNetworkOption | undefined {
  if (policy.mode === 'allow') return { allowOut: policy.allow, denyOut: ['0.0.0.0/0'] };
  if (policy.mode === 'deny') return { allowOut: [], denyOut: policy.deny };
  return undefined;
}

/**
 * The provider option for a session whose environment sets `network`, or
 * undefined for open internet. Fails closed: a restricted environment on a
 * provider other than Platinum throws a `[network-policy]` configuration error
 * and the session does not start; it never boots with open internet.
 */
export async function resolveSessionNetwork(
  network: EnvironmentNetwork | null | undefined,
  providerName: string,
): Promise<SessionNetworkOption | undefined> {
  const policy = compileNetworkPolicy(network ?? undefined, network?.allow !== undefined ? await kortixBoxHosts() : []);
  const option = providerNetworkOption(policy);
  if (option && providerName !== 'platinum') throw new Error(NETWORK_POLICY_PLATINUM_ONLY_MESSAGE);
  return option;
}

/** `session_sandboxes.metadata` keys: what the box enforces, for a later full-replace update. */
const NETWORK_POLICY_KEY = 'network_policy';
const RESIDENTIAL_PROXY_KEY = 'residential_proxy_option';

/** The policy recorded on a sandbox row: null is open internet, undefined is a box created before policies were recorded. */
export function recordedSessionNetwork(metadata: unknown): SessionNetworkOption | null | undefined {
  if (!metadata || typeof metadata !== 'object' || !(NETWORK_POLICY_KEY in metadata)) return undefined;
  const value = (metadata as Record<string, unknown>)[NETWORK_POLICY_KEY];
  if (!value || typeof value !== 'object') return null;
  // jsonb reads keys back shortest first ({denyOut, allowOut}). Rebuild the order
  // providerNetworkOption writes, so the no-op check in session-network-apply matches.
  const { allowOut, denyOut } = value as SessionNetworkOption;
  return { allowOut, denyOut };
}

/** The residential IP option a box was created with, resent with every policy update (Platinum replaces the whole policy). */
export function recordedResidentialProxy(metadata: unknown): { bypass: string[]; country?: string } | undefined {
  const value = metadata && typeof metadata === 'object' ? (metadata as Record<string, unknown>)[RESIDENTIAL_PROXY_KEY] : undefined;
  return value && typeof value === 'object' ? (value as { bypass: string[]; country?: string }) : undefined;
}

/** Record what a box enforces (`network` null: open internet). `residentialProxy` is written only when given. */
export async function recordSessionNetworkPolicy(
  sandboxId: string,
  network: SessionNetworkOption | null,
  residentialProxy?: { bypass: string[]; country?: string } | null,
): Promise<void> {
  const patch: Record<string, unknown> = { [NETWORK_POLICY_KEY]: network };
  if (residentialProxy !== undefined) patch[RESIDENTIAL_PROXY_KEY] = residentialProxy;
  await db
    .update(sessionSandboxes)
    .set({ metadata: sql`coalesce(${sessionSandboxes.metadata}, '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb` })
    .where(eq(sessionSandboxes.sandboxId, sandboxId));
}
