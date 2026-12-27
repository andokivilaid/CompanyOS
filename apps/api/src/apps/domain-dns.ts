/**
 * The DNS checks of an App custom domain, read over DNS-over-HTTPS from a
 * public resolver. A public resolver answers what the internet sees, which is
 * the point: the API's own resolver may cache an old answer for the TTL, and on
 * a self-host it may be a split-horizon resolver that sees the operator's
 * internal names.
 */
const DOH_URL = 'https://cloudflare-dns.com/dns-query';
const DOH_TIMEOUT_MS = 5_000;
const TYPE = { A: 1, CNAME: 5, TXT: 16, AAAA: 28 } as const;

/** The two DNS answers a domain check needs. Injectable for tests. */
export interface DnsLookup {
  /** The TXT strings at `name` (each record's chunks joined). */
  txt(name: string): Promise<string[]>;
  /** The CNAME target of `name`, lowercase, without the trailing dot; null when none. */
  cname(name: string): Promise<string | null>;
  /** The IPv4 and IPv6 addresses `name` resolves to, after any CNAME chain. */
  addresses(name: string): Promise<string[]>;
}

interface DohAnswer { name: string; type: number; data: string }

async function doh(name: string, type: keyof typeof TYPE, fetchImpl: typeof fetch): Promise<DohAnswer[]> {
  const url = `${DOH_URL}?name=${encodeURIComponent(name)}&type=${type}`;
  const response = await fetchImpl(url, {
    headers: { accept: 'application/dns-json' },
    signal: AbortSignal.timeout(DOH_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`DNS lookup of ${name} (${type}) answered HTTP ${response.status}`);
  const body = await response.json() as { Status?: number; Answer?: DohAnswer[] };
  // 3 = NXDOMAIN: the name does not exist, an empty answer rather than a failure.
  if (body.Status !== 0 && body.Status !== 3) throw new Error(`DNS lookup of ${name} (${type}) failed with status ${body.Status}`);
  return body.Answer ?? [];
}

const bare = (value: string) => value.toLowerCase().replace(/\.$/, '');

/** `"part one" "part two"` → `part onepart two`: one TXT record's chunks, unquoted. */
export function txtValue(data: string): string {
  const chunks = data.match(/"((?:[^"\\]|\\.)*)"/g);
  if (!chunks) return data;
  return chunks.map((chunk) => chunk.slice(1, -1).replace(/\\(.)/g, '$1')).join('');
}

export function dohDnsLookup(fetchImpl: typeof fetch = fetch): DnsLookup {
  return {
    async txt(name) {
      const answers = await doh(name, 'TXT', fetchImpl);
      return answers.filter((answer) => answer.type === TYPE.TXT).map((answer) => txtValue(answer.data));
    },
    async cname(name) {
      const answers = await doh(name, 'CNAME', fetchImpl);
      const record = answers.find((answer) => answer.type === TYPE.CNAME && bare(answer.name) === bare(name));
      return record ? bare(record.data) : null;
    },
    async addresses(name) {
      const [v4, v6] = await Promise.all([doh(name, 'A', fetchImpl), doh(name, 'AAAA', fetchImpl)]);
      return [...v4, ...v6]
        .filter((answer) => answer.type === TYPE.A || answer.type === TYPE.AAAA)
        .map((answer) => answer.data.toLowerCase());
    },
  };
}

/** The TXT record that proves a person controls `hostname`'s DNS. */
export function ownershipRecord(hostname: string, token: string): { name: string; value: string } {
  return { name: `_kortix.${hostname}`, value: `kortix-verify=${token}` };
}

/** True when the ownership TXT record carries `token`. */
export async function ownershipProven(dns: DnsLookup, hostname: string, token: string): Promise<boolean> {
  const record = ownershipRecord(hostname, token);
  return (await dns.txt(record.name)).some((value) => value.trim() === record.value);
}

/**
 * True when `hostname` reaches the CNAME target: a CNAME to it, or, for a root
 * domain whose provider flattens the CNAME or offers an ALIAS record, the same
 * addresses the target resolves to.
 */
export async function pointsAtTarget(dns: DnsLookup, hostname: string, target: string): Promise<boolean> {
  if ((await dns.cname(hostname)) === bare(target)) return true;
  const [mine, theirs] = await Promise.all([dns.addresses(hostname), dns.addresses(target)]);
  return theirs.length > 0 && mine.some((address) => theirs.includes(address));
}
