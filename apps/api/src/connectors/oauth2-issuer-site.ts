import { getDomain } from 'tldts';

/**
 * The authorization server belongs to the MCP server's own site
 * (`clerk.tldraw.com` for `mcp.tldraw.com`). Every server that reads Client ID
 * Metadata Documents accepts Kortix's one client_id, so without this a server
 * at any host could name a real provider's issuer and receive the token Kortix
 * gets from it. The site is the registrable domain by the Public Suffix List,
 * private suffixes included: two tenants of `vercel.app` or `github.io` are
 * two sites. Free of config imports: the one-click probe uses it too.
 */
export function issuerSharesResourceSite(issuer: string | undefined, resourceUrl: string | undefined): boolean {
  const site = (url: string | undefined) => {
    const host = url ? URL.parse(url)?.hostname : undefined;
    return host ? getDomain(host, { allowPrivateDomains: true }) : null;
  };
  const issuerSite = site(issuer);
  return issuerSite !== null && issuerSite === site(resourceUrl);
}
