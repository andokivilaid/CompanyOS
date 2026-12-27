/** Pipedream is no longer offered in the connector catalog. */
export function isExcludedCatalogDomain(domain: string): boolean {
  const host = domain.trim().toLowerCase().replace(/\.$/, '');
  return /(?:^|\.)pipedream\.(?:com|net)$/.test(host);
}

export function isExcludedCatalogUrl(url: string | null): boolean {
  const parsed = url ? URL.parse(url) : null;
  return parsed !== null && isExcludedCatalogDomain(parsed.hostname);
}
