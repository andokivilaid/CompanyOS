/**
 * Connector icons with the deployment's real sources wired in: the Composio
 * toolkit logos, the Kortix catalogue, and the connector's own site
 * (`connector-icon.ts` holds the order). Every surface that shows a connector
 * — the connector list, a connect link, an approval page — reads its icon
 * here, so a custom MCP shows the same logo everywhere.
 */
import { config } from '../config';
import { connectorCatalogIcons } from './connector-catalog';
import { fallbackIconSource, iconForHost, resolveFallbackIcons } from './connector-icon';

interface ConnectorIconRow {
  slug: string;
  name: string;
  provider: string;
  config: unknown;
}

/** Slug → icon for every row; a row's stored `icon_url` wins. Never rejects. */
export async function connectorIconsFor(rows: ReadonlyArray<ConnectorIconRow>): Promise<Map<string, string>> {
  const icons = await resolveFallbackIcons(rows, {
    composioLogo: async (app) =>
      config.COMPOSIO_API_KEY ? (await import('./composio')).composioToolkitLogo(app) : null,
    catalogIcons: connectorCatalogIcons,
    siteIcon: async (host) => (await import('./connector-site-icon')).siteIconForHost(host),
  });
  for (const row of rows) {
    const stored = (row.config as { icon_url?: unknown } | null)?.icon_url;
    if (typeof stored === 'string' && stored) icons.set(row.slug, stored);
  }
  return icons;
}

/** One connector's icon, or `null`. */
export async function connectorIconFor(row: ConnectorIconRow): Promise<string | null> {
  return (await connectorIconsFor([row])).get(row.slug) ?? null;
}

const SYNC_SITE_ICON_CAP_MS = 6000;

/**
 * The icon to store on a custom MCP connector when it syncs, so its logo shows
 * from the first view on every server instead of after a cold lookup. `null`
 * when the Kortix or the connectors catalogue already places the URL (the list
 * resolves those at read time) or the site publishes no icon. Never rejects.
 */
export async function customMcpIconForSync(url: string): Promise<string | null> {
  try {
    const source = fallbackIconSource('mcp', { url });
    if (source?.kind !== 'catalog' || !source.host) return null;
    const catalog = await connectorCatalogIcons().catch(() => null);
    if (catalog && iconForHost(source.host, catalog.byDomain)) return null;
    const { siteIconForHost } = await import('./connector-site-icon');
    return await Promise.race([
      siteIconForHost(source.host),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), SYNC_SITE_ICON_CAP_MS).unref?.()),
    ]);
  } catch {
    return null;
  }
}
