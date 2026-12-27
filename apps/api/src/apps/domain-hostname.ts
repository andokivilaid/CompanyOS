/**
 * The hostname of an App custom domain, as Kortix stores it: lowercase ASCII
 * (an internationalized name in its punycode form), no trailing dot, no port,
 * no path. One rule for the routes that add a domain and for the request
 * router that decides whether a host could be one.
 */
import { config } from '../config';
import { appsServedBaseDomains, registrableDomain } from './hostnames';
import { previewBaseDomain } from '../sandbox-proxy/preview-hosts';

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;
/** Names that never resolve on the public internet. */
const PRIVATE_SUFFIXES = ['localhost', 'local', 'internal', 'arpa', 'invalid', 'home', 'lan'];

export type HostnameCheck =
  | { ok: true; hostname: string }
  | { ok: false; code: 'app_domain_invalid' | 'app_domain_reserved'; message: string };

/**
 * The domains this deployment itself serves: its own web app and API (their
 * registrable domain and every name under it), the Apps base domains and the
 * preview base domain. A custom domain under one of them could take over a
 * Kortix host, so none can be one.
 */
export function reservedDomains(): string[] {
  const reserved = [
    registrableDomain(config.KORTIX_URL),
    registrableDomain(config.FRONTEND_URL),
    ...appsServedBaseDomains(),
    previewBaseDomain(),
  ];
  return [...new Set(reserved.filter((domain): domain is string => Boolean(domain)))];
}

/** True when `hostname` is, or is under, a domain this deployment serves. */
export function isReservedHostname(hostname: string): boolean {
  return reservedDomains().some((domain) => hostname === domain || hostname.endsWith(`.${domain}`));
}

/**
 * Normalize what a person typed (`App.Acme.com`, `https://app.acme.com/`,
 * `bücher.example`) to the stored hostname, or say why it cannot be one.
 */
export function normalizeCustomHostname(input: string): HostnameCheck {
  const invalid = (message: string): HostnameCheck => ({ ok: false, code: 'app_domain_invalid', message });
  const raw = input.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '');
  if (!raw) return invalid('Enter a domain, for example app.example.com.');
  if (/[/?#@:\s*]/.test(raw)) {
    return invalid('Enter only the domain name, for example app.example.com: no path, port, wildcard or credentials.');
  }
  let hostname: string;
  try {
    hostname = new URL(`https://${raw}`).hostname.replace(/\.$/, '');
  } catch {
    return invalid(`"${input.trim()}" is not a domain name.`);
  }
  if (IPV4.test(hostname) || hostname.startsWith('[')) return invalid('Enter a domain name, not an IP address.');
  if (hostname.length > 253) return invalid('A domain name has at most 253 characters.');
  const labels = hostname.split('.');
  if (labels.length < 2) return invalid('Enter a full domain name with a dot, for example app.example.com.');
  if (!labels.every((label) => LABEL.test(label))) {
    return invalid('Each part of the domain uses letters, digits and hyphens, at most 63 characters, and no hyphen at either end.');
  }
  if (/^\d+$/.test(labels.at(-1)!)) return invalid(`"${hostname}" does not end in a top-level domain.`);
  if (PRIVATE_SUFFIXES.includes(labels.at(-1)!)) return invalid(`"${hostname}" is not a public domain name.`);
  if (isReservedHostname(hostname)) {
    return { ok: false, code: 'app_domain_reserved', message: `"${hostname}" belongs to this Kortix deployment. Use a domain you own.` };
  }
  return { ok: true, hostname };
}
