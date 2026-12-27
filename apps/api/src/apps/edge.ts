/**
 * The self-host Apps edge: the small, UNAUTHENTICATED surface the operator's
 * own reverse proxy (Caddy) calls before it serves App traffic.
 *
 * Today it is one route — the on-demand-TLS gate. On a self-host box every App
 * publishes on `<env>-<slug>-<route-key>.{$KORTIX_APPS_BASE_DOMAIN}`. A second-
 * level wildcard certificate is impractical, so Caddy issues a certificate
 * PER-APP on the first request via ACME HTTP-01 (`on_demand`). Caddy requires a
 * global `on_demand_tls { ask <url> }` to bound that issuance: before minting a
 * certificate for a hostname it GETs `<url>?domain=<host>` and issues only on a
 * 2xx. This route is that `ask` endpoint — it returns 200 only for a real,
 * resolvable App public host, so a random hostname pointed at the box cannot
 * mint unbounded certificates.
 */
import { normalizeCustomHostname } from './domain-hostname';
import { customDomainServes } from './domain-lookup';
import { resolveAppHost } from './hostnames';
import { listServedAppHosts } from './public-proxy';
import { createSnapshotMap } from '../shared/snapshot-set';
import { approveCertificateName, type CertificateNameCheck } from '../edge/certificate-names';

/**
 * The account that owns the App serving this exact host label
 * (`<env>-<slug>-<route key>[--<service>]`), or null when none serves it.
 */
export type AppAccountCheck = (label: string) => Promise<string | null>;

/** Whether `hostname` is a custom domain whose ownership was proven, on a live App. */
export type CustomDomainCheck = (hostname: string) => Promise<boolean>;

const defaultCustomDomain: CustomDomainCheck = customDomainServes;

/**
 * Whether this exact host label is served: an App not deleted, in an active
 * workspace, under its current slug, or a named service its active release
 * declares. A deployed-but-cold App counts, so its certificate is minted for
 * the cold-start page too. A known route key under another slug or service
 * gets no certificate: one App cannot spend the ACME quota on made-up names.
 * Read from a snapshot (shared/snapshot-set.ts), so a flood of made-up App
 * hosts costs one query per 2 s.
 */
// replica-local: the host labels of served Apps and their accounts, at most 2 s old.
const servedAppHosts = createSnapshotMap(listServedAppHosts);
const defaultAppAccount: AppAccountCheck = async (label) => (await servedAppHosts(label)) ?? null;

/**
 * The HTTP status the on-demand-TLS `ask` answers with for `domain`:
 *   200 — a real App host; Caddy may issue a certificate.
 *   403 — not an App host shape (wrong domain, env prefix, or label form).
 *   404 — an App host shape this deployment does not serve: no such App, an
 *         older slug, or a service the active release does not declare. Or a
 *         new name past the week's budget (edge/certificate-names.ts): the CA's
 *         quota is shared with every other App and preview of the deployment.
 * A custom domain is checked by customDomainTlsCheckStatus.
 * Split out from the route so it is testable without a running server or DB
 * (inject `appAccount` and `certificateName`).
 */
export async function appTlsCheckStatus(
  domain: string | null | undefined,
  appAccount: AppAccountCheck = defaultAppAccount,
  certificateName: CertificateNameCheck = approveCertificateName,
): Promise<200 | 403 | 404> {
  if (!domain) return 403;
  const matched = resolveAppHost(domain);
  if (!matched) return 403;
  // Local `*.apps.localhost` hosts never use on-demand TLS; accept without a DB
  // round-trip so a dev box is never gated on it.
  if (matched.local) return 200;
  // resolveAppHost proved the shape: the label is the host's first part. The
  // served labels are exact, so lowercase with no trailing dot is the one
  // spelling of this host the CA sees (a `:port` suffix never resolves).
  const hostname = domain.toLowerCase().replace(/\.$/, '');
  const accountId = await appAccount(hostname.split('.')[0]!);
  if (!accountId) return 404;
  return (await certificateName({ hostname, kind: 'app', accountId })) ? 200 : 404;
}

// The Hono app that used to live here is gone: one handler now answers for both
// wildcard families and is mounted from edge/tls-check.ts at BOTH
// /v1/apps/edge/tls-check and /v1/edge/tls-check. This file keeps the App-side
// status rule that handler composes.

/**
 * The status for a custom domain an App's owner connected (apps/domains.ts):
 *   200 — its ownership is proven (TXT record) and its App is live.
 *   403 — anything else: not a public domain name, one of this deployment's
 *         own, or a domain no App holds with proven ownership. A domain whose
 *         DNS still points here after its owner left (a dangling record)
 *         never gets a certificate.
 */
export async function customDomainTlsCheckStatus(
  domain: string | null | undefined,
  customDomain: CustomDomainCheck = defaultCustomDomain,
): Promise<200 | 403> {
  if (!domain) return 403;
  const checked = normalizeCustomHostname(domain);
  if (!checked.ok || checked.hostname !== domain.toLowerCase()) return 403;
  return (await customDomain(checked.hostname)) ? 200 : 403;
}
