/**
 * Custom domains of an App (capability `custom_domains`): an App answers on a
 * domain its owner controls (`app.acme.com`), next to its Kortix host.
 *
 * Connecting one takes two DNS records, both listed in `dns_records`:
 * a TXT record that proves ownership, then a CNAME record that sends the
 * traffic to Kortix. The domain moves `pending` → `connecting` (ownership
 * proven, the App answers on it) → `active` (served over HTTPS). Kortix checks
 * DNS by itself every few minutes; `verifyAppDomain` checks now. An active
 * domain costs `credits_per_month` credits per 30 days.
 */
import { backendApi } from '../../http/api-client';
import { unwrap } from './shared';
import { appPath } from './apps-paths';

/**
 * - `pending`: waiting for the ownership TXT record.
 * - `connecting`: ownership proven; the App answers on the domain; waiting for
 *   the CNAME record and the certificate.
 * - `active`: served over HTTPS, and charged.
 * - `failed`: see `message`, fix it, then verify again. Also when another App
 *   proved the hostname first, or a renewal could not be paid.
 */
export type AppDomainStatus = 'pending' | 'connecting' | 'active' | 'failed';

/** One DNS record a custom domain needs. */
export interface AppDomainDnsRecord {
  type: 'TXT' | 'CNAME';
  /** The record name, as a full domain name. */
  name: string;
  value: string;
  /**
   * `ownership`: proves the domain is yours. `routing`: sends its traffic to
   * Kortix. A root domain (`acme.com`) uses an ALIAS, ANAME or flattened
   * CNAME record for routing.
   */
  purpose: 'ownership' | 'routing';
  /** Kortix saw the record. */
  done: boolean;
}

export interface AppDomain {
  domain_id: string;
  /** Lower case, punycode for an internationalized name. */
  hostname: string;
  status: AppDomainStatus;
  /** `https://<hostname>`. */
  url: string;
  /** What is missing or wrong; null when nothing is. */
  message: string | null;
  dns_records: AppDomainDnsRecord[];
  credits_per_month: number;
  next_charge_at: string | null;
  verified_at: string | null;
  activated_at: string | null;
  last_checked_at: string | null;
  created_at: string;
}

export interface AppDomainList {
  /** False when this Kortix deployment cannot serve custom domains; `reason` says why. */
  available: boolean;
  reason: string | null;
  /** The name every domain points its CNAME record at. */
  cname_target: string | null;
  /** What each active domain costs per 30 days. */
  credits_per_month: number;
  /** The most domains one App holds. */
  max_domains: number;
  domains: AppDomain[];
}

const domainsPath = (projectId: string, appId: string) => `${appPath(projectId, appId)}/domains`;
const domainPath = (projectId: string, appId: string, domainId: string) =>
  `${domainsPath(projectId, appId)}/${encodeURIComponent(domainId)}`;

/** The App's custom domains, with the DNS records each one needs. */
export async function listAppDomains(projectId: string, appId: string): Promise<AppDomainList> {
  return unwrap(await backendApi.get<AppDomainList>(domainsPath(projectId, appId)), 'Failed to list the domains');
}

/**
 * Connect a domain. `hostname` may be typed as a URL (`https://App.acme.com/`).
 * Returns the domain, `pending` with the records to add; the same hostname on
 * the same App returns the existing domain. Refusals (`ApiError.code`):
 * `app_domain_invalid`, `app_domain_reserved`, `app_domain_taken` (proven by another
 * App), `app_domain_limit` (5 per App, 20 per account), `app_domain_removing`,
 * `app_domains_unavailable`, and a 402 when the account has no credits.
 */
export async function addAppDomain(projectId: string, appId: string, hostname: string): Promise<AppDomain> {
  return unwrap(
    await backendApi.post<AppDomain>(domainsPath(projectId, appId), { hostname }, { showErrors: false }),
    'Failed to add the domain',
  );
}

export async function getAppDomain(projectId: string, appId: string, domainId: string): Promise<AppDomain> {
  return unwrap(await backendApi.get<AppDomain>(domainPath(projectId, appId, domainId)), 'Failed to read the domain');
}

/** Check the domain's DNS now, and move it on when its records are there. */
export async function verifyAppDomain(projectId: string, appId: string, domainId: string): Promise<AppDomain> {
  return unwrap(
    await backendApi.post<AppDomain>(`${domainPath(projectId, appId, domainId)}/verify`, {}, { showErrors: false }),
    'Failed to check the domain',
  );
}

/** Disconnect the domain: the App stops answering on it, and its charge stops. */
export async function removeAppDomain(projectId: string, appId: string, domainId: string): Promise<void> {
  const response = await backendApi.delete<unknown>(domainPath(projectId, appId, domainId), { showErrors: false });
  if (!response.success) throw response.error ?? new Error('Failed to remove the domain');
}
