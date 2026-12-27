/**
 * Binding a session's credential to the sandbox it was issued for.
 *
 * ## The exposure this closes
 *
 * `KORTIX_TOKEN` is in the agent's own shell environment (the CLI, git push
 * and CR-merge all need it — see agent-env-file.ts SHELL_SESSION_CREDS). It is
 * also the token the in-guest egress shim authenticates to the broker with. An
 * agent can therefore copy it out of its own env and send it anywhere, and the
 * recipient could spend the project's network-boundary secrets against the
 * allow-listed hosts for as long as the session runs.
 *
 * The credential itself was never readable — the boundary design keeps the
 * VALUE outside the guest, and that holds. This is about the token that SPENDS
 * it being usable from somewhere the sandbox is not.
 *
 * ## Why an IP pin, and why this one
 *
 * The obvious alternative — an egress allow-list restricting the sandbox to
 * Kortix — was measured and rejected: both dev-api and api.kortix.com are
 * Cloudflare-fronted (AS13335, and the SAME anycast addresses), so pinning them
 * by CIDR means trusting 1,524,736 addresses that front a large share of the
 * internet. An agent would exfiltrate through a Cloudflare Worker and the
 * control would have bought nothing, while breaking git, npm and pip.
 *
 * Measured instead (two Daytona sandboxes, personal account, 2026-08-14):
 *
 *     sandbox A → <egress_ip_a> , <egress_ip_a>
 *     sandbox B → <egress_ip_b> , <egress_ip_b>
 *
 * Each sandbox has its OWN egress address, stable across calls. So "is this
 * request coming from the sandbox the token was issued to" is answerable.
 *
 * ## Pinned at BOOT, not on first use
 *
 * The pin is recorded when the daemon relays its boot timeline — a daemon→API
 * call authenticated with the SANDBOX credential, made before the agent runs.
 * A dual-stack host (every Platinum host) has one address per IP family, and
 * the sandbox's clients pick either family per connection. So the daemon also
 * calls `POST /v1/platform/egress-pin` once over IPv4 and once over IPv6 at
 * boot, and the pin holds at most one address per family.
 * Trust-on-first-use would instead let whoever calls first set the pin, and an
 * attacker who exfiltrated the token during provisioning could pin themselves
 * and lock the sandbox out of its own secrets.
 *
 * ## Fails OPEN when unpinned, on purpose
 *
 * A session with no recorded address is allowed. Sandboxes provisioned before
 * this shipped have none, and a boot-timeline relay that never landed would
 * otherwise take a working session's secrets away with a 403 nobody could
 * diagnose. The mismatch case — a pin exists and does not match — is the one
 * that blocks, and it is the one that means what it says.
 */
import { and, eq, inArray, sql } from 'drizzle-orm';
import { sessionSandboxes } from '@kortix/db';
import { db } from '../../shared/db';

// `requestEgressIp` (the caller's address as this deployment sees it) lives in
// `middleware/client-ip.ts`, over `egressIpFromHeaders` in `shared/client-ip.ts`.
// Re-exported here so every importer keeps working.
export { requestEgressIp } from '../../middleware/client-ip';

/**
 * Where the first pin lives on `session_sandboxes.metadata`. Stable storage
 * detail. A wake claim and an in-place restart strip all three keys
 * (`EGRESS_PIN_KEYS` in `projects/session-lifecycle/readiness-clocks.ts`).
 */
export const EGRESS_IP_KEY = 'egress_ip';
/** Every pinned address, at most one per IP family. `egress_ip` is its first entry. */
export const EGRESS_IPS_KEY = 'egress_ips';
/** When the first address was pinned: the other family is accepted only shortly after. */
export const EGRESS_PINNED_AT_KEY = 'egress_pinned_at';

/**
 * How long after the first pin the OTHER address family may still be pinned.
 *
 * A Platinum host is dual-stack, and one sandbox reaches the API over IPv4 on
 * one connection and IPv6 on the next: measured 2026-11-30 inside one sandbox,
 * `curl` took IPv4 6 times of 6 and Bun `fetch` IPv4 2 times of 6, while the
 * daemon's boot relay had pinned IPv6. Every request on the unpinned family was
 * refused `sandbox_egress_mismatch`, so `kortix secrets call` failed at random.
 * The daemon now pins both families at boot (`POST /v1/platform/egress-pin`,
 * once with `family: 4`, once with `family: 6`). The window keeps a later
 * caller of that route from adding an address once boot is over.
 */
export const EGRESS_PIN_FAMILY_WINDOW_SECONDS = 120;

/** `6` for an IPv6 address, `4` otherwise. */
export function egressIpFamily(ip: string): 4 | 6 {
  return ip.includes(':') ? 6 : 4;
}

/**
 * Record one of the sandbox's egress addresses, at most one per IP family.
 *
 * First write per family wins: re-pinning on every daemon callback would let a
 * later call move the pin, which is exactly the property the boot-time pin
 * exists to deny. A pinned address is never replaced. The other family is
 * added only within {@link EGRESS_PIN_FAMILY_WINDOW_SECONDS} of a boot: the
 * first pin, the provider confirming a resumed box (`providerRunningConfirmedAt`)
 * or the provisioner finishing (`initSucceededAt`). So a box pinned with one
 * family before this shipped gains its other family on its next resume.
 *
 * ONE statement, merged in SQL. This used to read `metadata`, then write the
 * whole object back. A restart claims the row by writing `runtimeRestartId`
 * into the same column ~0.2 s after the boot-timeline POST that calls this.
 * The stale write-back erased the claim, `ownsRestart()` returned false, and
 * the restart abandoned the row in `provisioning` (SESS-9 on every preview,
 * 2026-09). `||` merges into the row version the UPDATE finally locks, so a
 * concurrent writer's keys survive. Both checks are in the WHERE clause for
 * the same reason: Postgres re-evaluates them against that row version after a
 * lock wait.
 */
export async function pinSandboxEgressIp(
  sandboxId: string,
  ip: string | null,
  /** The caller's account: the row must belong to it and be provisioning or active. */
  owner?: { accountId: string },
): Promise<void> {
  const address = ip?.trim();
  if (!address) return;
  const metadata = sql`coalesce(${sessionSandboxes.metadata}, '{}'::jsonb)`;
  const first = sql`coalesce(${metadata}->>${sql.raw(`'${EGRESS_IP_KEY}'`)}, '')`;
  const pins = sql`(case
    when jsonb_typeof(${metadata}->${sql.raw(`'${EGRESS_IPS_KEY}'`)}) = 'array' then ${metadata}->${sql.raw(`'${EGRESS_IPS_KEY}'`)}
    when ${first} <> '' then jsonb_build_array(${first})
    else '[]'::jsonb
  end)`;
  const pinnedAt = sql`${metadata}->>${sql.raw(`'${EGRESS_PINNED_AT_KEY}'`)}`;
  const isV6 = egressIpFamily(address) === 6;
  await db
    .update(sessionSandboxes)
    .set({
      metadata: sql`${metadata} || jsonb_build_object(
        ${sql.raw(`'${EGRESS_IP_KEY}'`)}, coalesce(nullif(${first}, ''), ${address}::text),
        ${sql.raw(`'${EGRESS_IPS_KEY}'`)}, ${pins} || to_jsonb(${address}::text),
        ${sql.raw(`'${EGRESS_PINNED_AT_KEY}'`)}, coalesce(${pinnedAt}, to_jsonb(now())#>>'{}')
      )`,
    })
    .where(
      and(
        eq(sessionSandboxes.sandboxId, sandboxId),
        owner ? eq(sessionSandboxes.accountId, owner.accountId) : undefined,
        owner ? inArray(sessionSandboxes.status, ['provisioning', 'active']) : undefined,
        // No address of this family yet.
        sql`not exists (
          select 1 from jsonb_array_elements_text(${pins}) as pinned(address)
          where (strpos(pinned.address, ':') > 0) = ${isV6}
        )`,
        // The first pin, or another family inside a boot window.
        sql`(${pins} = '[]'::jsonb or exists (
          select 1 from unnest(array[
            ${pinnedAt},
            ${metadata}->>'providerRunningConfirmedAt',
            ${metadata}->>'initSucceededAt'
          ]) as boot(at)
          where boot.at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}[T ]'
            and boot.at::timestamptz > now() - make_interval(secs => ${EGRESS_PIN_FAMILY_WINDOW_SECONDS})
        ))`,
      ),
    );
}

/** The addresses a sandbox row is pinned to: `egress_ips`, else the legacy `egress_ip`. */
export function pinnedEgressIps(metadata: unknown): string[] {
  const record = (metadata ?? {}) as Record<string, unknown>;
  const list = Array.isArray(record[EGRESS_IPS_KEY])
    ? (record[EGRESS_IPS_KEY] as unknown[]).filter((value): value is string => typeof value === 'string' && !!value)
    : [];
  const first = record[EGRESS_IP_KEY];
  if (typeof first === 'string' && first && !list.includes(first)) list.unshift(first);
  return list;
}

export type EgressPinVerdict =
  /** No pin recorded — allowed, see the fail-open note above. */
  | { ok: true; reason: 'unpinned' }
  | { ok: true; reason: 'match'; ip: string }
  /** A pin exists and the caller is somewhere else. `pinned` lists every pinned address. */
  | { ok: false; reason: 'mismatch'; pinned: string; seen: string | null };

/**
 * Is this request coming from the sandbox the session was issued to?
 *
 * Looked up by SESSION rather than handed a sandbox id, because the caller that
 * needs this (the secret-broker route) authenticates a session token and has no
 * sandbox id of its own — and resolving it here keeps the two from drifting.
 * The caller matches when its address is any pinned address of the sandbox.
 */
export async function verifySandboxEgressIp(
  sessionId: string,
  seen: string | null,
): Promise<EgressPinVerdict> {
  const [row] = await db
    .select({ metadata: sessionSandboxes.metadata })
    .from(sessionSandboxes)
    .where(and(eq(sessionSandboxes.sessionId, sessionId)))
    .limit(1);
  const pinned = pinnedEgressIps(row?.metadata);
  if (pinned.length === 0) return { ok: true, reason: 'unpinned' };
  const address = seen?.trim();
  if (address && pinned.includes(address)) return { ok: true, reason: 'match', ip: address };
  return { ok: false, reason: 'mismatch', pinned: pinned.join(','), seen };
}
