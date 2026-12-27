/**
 * An environment's outbound network policy: `environments.<name>.network` in
 * kortix.yaml.
 *
 *   - omitted:          open internet (the default).
 *   - `allow: [...]`:   only these destinations. `allow: []` is no internet.
 *   - `deny: [...]`:    open internet except these IPv4 ranges.
 *
 * The sandbox provider enforces it outside the guest (Platinum: host nftables
 * plus the SNI/Host egress proxy). A domain entry matches :80 and :443 by
 * Host/SNI; any other port is matched by address only. Kortix's own hosts (the
 * API and the LLM gateway) are always reachable, so a session never cuts
 * itself off. The schema validator, the CLI and the session compile all use
 * these functions, so they agree on every entry.
 */

/** User entries per `allow`. Platinum takes 64; the rest is kept for Kortix's own hosts. */
export const NETWORK_ALLOW_MAX = 56;
export const NETWORK_DENY_MAX = 64;
export const NETWORK_KEYS = ['allow', 'deny', 'residential_proxy'] as const;

export interface EnvironmentNetwork {
  allow?: string[];
  deny?: string[];
  residential_proxy?: boolean | { country?: string };
}

export type NetworkEntry =
  | { kind: 'domain' | 'wildcard' | 'ipv4' | 'cidr'; value: string }
  | { kind: 'invalid'; problem: string };

/** What the provider enforces. `open` sends no policy at all. */
export type CompiledNetworkPolicy =
  | { mode: 'open' }
  | { mode: 'allow'; allow: string[] }
  | { mode: 'deny'; deny: string[] };

export interface NetworkProblem {
  /** Relative to the `network` map: '' for the map, `allow[2]`, `deny`. */
  path: string;
  message: string;
}

const LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const DOMAIN_RE = new RegExp(`^(?=.{1,253}$)(?:${LABEL}\\.)+${LABEL}$`);
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function ipv4(value: string): boolean {
  const m = IPV4_RE.exec(value);
  return m !== null && m.slice(1).every((octet) => Number(octet) <= 255 && String(Number(octet)) === octet);
}

/** One `allow` or `deny` entry, normalized to lowercase. */
export function classifyNetworkEntry(raw: unknown): NetworkEntry {
  if (typeof raw !== 'string' || !raw.trim()) return { kind: 'invalid', problem: 'must be a non-empty host, IPv4 address or CIDR range.' };
  const value = raw.trim().toLowerCase();
  if (value === '*' || value === '0.0.0.0') return { kind: 'invalid', problem: '`*` would allow everything: omit `network` for open internet.' };
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(value)) return { kind: 'invalid', problem: 'write the host only, without a scheme (`api.example.com`, not `https://api.example.com`).' };
  if (value.includes(':')) {
    return /^[0-9a-f:]+(\/\d+)?$/.test(value) && value.split(':').length > 2
      ? { kind: 'invalid', problem: 'IPv6 is not supported: a restricted sandbox has no IPv6 route.' }
      : { kind: 'invalid', problem: 'write the host without a port: a domain covers ports 80 and 443; other ports need an IPv4 address or CIDR range.' };
  }
  if (value.includes('/') && !/^[\d.]+\/\d+$/.test(value)) return { kind: 'invalid', problem: 'write the host only, without a path.' };
  if (value.includes('/')) {
    const [address, prefix] = value.split('/') as [string, string];
    if (!ipv4(address)) return { kind: 'invalid', problem: `\`${address}\` is not an IPv4 address.` };
    if (Number(prefix) > 32) return { kind: 'invalid', problem: 'a CIDR prefix must be 0 to 32.' };
    return { kind: 'cidr', value };
  }
  if (IPV4_RE.test(value)) return ipv4(value) ? { kind: 'ipv4', value } : { kind: 'invalid', problem: `\`${value}\` is not an IPv4 address.` };
  if (value.startsWith('*.')) {
    return DOMAIN_RE.test(value.slice(2))
      ? { kind: 'wildcard', value }
      : { kind: 'invalid', problem: 'a wildcard is `*.` before a domain (`*.example.com`, which matches its subdomains, not `example.com` itself).' };
  }
  if (value.includes('*')) return { kind: 'invalid', problem: 'a wildcard replaces whole labels only: write `*.example.com`.' };
  if (!value.includes('.')) return { kind: 'invalid', problem: 'a domain needs a dot (`api.example.com`). `localhost` and bare names are never reachable.' };
  if (!DOMAIN_RE.test(value)) return { kind: 'invalid', problem: `\`${value}\` is not a valid domain (ASCII or punycode letters, digits and dashes).` };
  return { kind: 'domain', value };
}

function isMap(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Every problem in one `network` map. Empty = valid. `residential_proxy` is checked by its own validator. */
export function networkProblems(network: unknown): NetworkProblem[] {
  if (network === undefined || network === null) return [];
  if (!isMap(network)) return [{ path: '', message: 'must be a map: { allow } or { deny }. Omit it for open internet.' }];
  const problems: NetworkProblem[] = [];
  for (const key of Object.keys(network)) {
    if (!(NETWORK_KEYS as readonly string[]).includes(key)) problems.push({ path: key, message: `is not a network key (allowed: ${NETWORK_KEYS.join(', ')}).` });
  }
  if (network.allow !== undefined && network.deny !== undefined) {
    problems.push({ path: '', message: 'set `allow` or `deny`, not both: `allow` already denies everything it does not list.' });
  }
  for (const key of ['allow', 'deny'] as const) {
    const list = network[key];
    if (list === undefined) continue;
    if (!Array.isArray(list)) {
      problems.push({ path: key, message: 'must be a list.' });
      continue;
    }
    const max = key === 'allow' ? NETWORK_ALLOW_MAX : NETWORK_DENY_MAX;
    if (list.length > max) problems.push({ path: key, message: `holds ${list.length} entries; at most ${max}. Use a wildcard (\`*.example.com\`) or a CIDR range to cover several.` });
    const seen = new Set<string>();
    list.forEach((raw, index) => {
      const entry = classifyNetworkEntry(raw);
      const at = `${key}[${index}]`;
      if (entry.kind === 'invalid') return void problems.push({ path: at, message: entry.problem });
      if (key === 'deny' && entry.kind !== 'ipv4' && entry.kind !== 'cidr') {
        return void problems.push({ path: at, message: '`deny` takes IPv4 addresses and CIDR ranges only. To block a domain, use `allow` with the hosts you need.' });
      }
      if (key === 'allow' && entry.value === '0.0.0.0/0') {
        return void problems.push({ path: at, message: '`0.0.0.0/0` allows everything: omit `network` for open internet.' });
      }
      // A deny policy cannot re-allow Kortix's own hosts (the provider takes domain
      // allows only under a full deny), so a range that wide would cut the session off.
      if (key === 'deny' && entry.kind === 'cidr' && Number(entry.value.split('/')[1]) < 8) {
        return void problems.push({ path: at, message: 'is wider than a /8. For no internet, use `allow: []`; Kortix keeps its own hosts reachable only under `allow`.' });
      }
      if (seen.has(entry.value)) problems.push({ path: at, message: `\`${entry.value}\` is listed twice.` });
      seen.add(entry.value);
    });
  }
  return problems;
}

/**
 * The provider policy for one session. `systemHosts` are Kortix's own hosts
 * (API, LLM gateway): an `allow` policy always includes them. Throws on an
 * invalid network: a session never starts on a policy nobody validated.
 */
export function compileNetworkPolicy(network: EnvironmentNetwork | undefined, systemHosts: readonly string[]): CompiledNetworkPolicy {
  const problems = networkProblems(network);
  if (problems.length > 0) throw new Error(`invalid network: ${problems.map((p) => `${p.path || 'network'} ${p.message}`).join('; ')}`);
  const entries = (list: string[] | undefined): NetworkEntry[] => (list ?? []).map(classifyNetworkEntry);
  const values = (list: NetworkEntry[]): string[] => list.flatMap((entry) => (entry.kind === 'invalid' ? [] : [entry.value]));
  if (network?.allow !== undefined) {
    const allow = values(entries(network.allow));
    for (const host of systemHosts) if (!allow.includes(host.toLowerCase())) allow.push(host.toLowerCase());
    return { mode: 'allow', allow };
  }
  if (network?.deny !== undefined) {
    return { mode: 'deny', deny: entries(network.deny).flatMap((entry) => (entry.kind === 'ipv4' ? [`${entry.value}/32`] : entry.kind === 'cidr' ? [entry.value] : [])) };
  }
  return { mode: 'open' };
}
