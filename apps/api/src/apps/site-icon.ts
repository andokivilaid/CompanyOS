/**
 * An App's icon: the image a browser shows in the App's own tab. Kortix shows
 * the same image wherever it lists the App (the sidebar, the Apps cards,
 * desktop tabs, the App header, mobile).
 *
 * - A static release: found when its files are published. The icon is the
 *   file the root `index.html` links as `rel="icon"` (else
 *   `apple-touch-icon`), else `favicon.ico`. The file must be in the site,
 *   be an image and hold at most 1 MiB. Its site path is stored on the
 *   release (`app_deployments.icon_path`). A rollback publishes the files
 *   again, so it finds the icon again.
 * - An external App: read from its page when its URL is set
 *   (`apps.external_icon_url`, https only). The browser loads it from the
 *   site, as the App's live preview loads the page.
 * - A server App: none. Kortix cannot read its files without waking it.
 *
 * Clients read `icon_url`. For a static release it is a signed API URL that
 * serves the file without a bearer token (an `<img>` sends none). It is valid
 * for 24 to 36 h and stays the same for 12 h, so a browser keeps it cached.
 */
import { join } from 'node:path';
import { signStableChannelState, verifyChannelState } from '../channels/core/signed-state';
import { config } from '../config';
import { parseLinkMeta } from '../shared/html-link-meta';
import type { SiteFile } from './static-site';

/** The largest file Kortix shows as an App's icon. */
export const MAX_ICON_BYTES = 1024 * 1024;
/** How much of `index.html` is read for its icon link: the link is in the head. */
const INDEX_HEAD_BYTES = 256 * 1024;
/** The origin a site's relative links resolve against. Any fixed origin works: only the path is kept. */
const SITE_ORIGIN = 'https://site.invalid';
const ICON_URL_TTL_MS = 24 * 60 * 60_000;
const ICON_URL_WINDOW_MS = 12 * 60 * 60_000;

const isIconFile = (file: SiteFile | undefined): file is SiteFile =>
  !!file && file.contentType.startsWith('image/') && file.sizeBytes > 0 && file.sizeBytes <= MAX_ICON_BYTES;

/**
 * The site path of the icon a browser shows for a site, from its root
 * `index.html` (null: the site has none) and its files. Null: no icon.
 */
export function siteIconPath(indexHtml: string | null, files: ReadonlyMap<string, SiteFile>): string | null {
  const href = indexHtml ? parseLinkMeta(indexHtml, `${SITE_ORIGIN}/`).iconUrl : null;
  if (href) {
    const url = new URL(href);
    if (url.origin === SITE_ORIGIN) {
      let path = '';
      try {
        path = decodeURIComponent(url.pathname).replace(/^\/+/, '');
      } catch {
        // A malformed escape names no file.
      }
      if (isIconFile(files.get(path))) return path;
    }
  }
  return isIconFile(files.get('favicon.ico')) ? 'favicon.ico' : null;
}

/** `siteIconPath` of a site being published: its files are on disk under `root`. */
export async function findSiteIcon(root: string, files: readonly SiteFile[]): Promise<string | null> {
  const byPath = new Map(files.map((file) => [file.path, file]));
  const html = byPath.has('index.html')
    ? await Bun.file(join(root, 'index.html')).slice(0, INDEX_HEAD_BYTES).text()
    : null;
  return siteIconPath(html, byPath);
}

/**
 * The icon of an external App's page, as an https URL: its `rel="icon"` link
 * (else `apple-touch-icon`) when it is on the page's own origin, else
 * `/favicon.ico` on that origin. `pageUrl` is the page the SSRF guard fetched,
 * so every viewer's browser loads the icon only from the origin the API
 * checked: a page cannot point it at another host. Null: the page is not https.
 */
export function externalIconUrl(html: string | null, pageUrl: string): string | null {
  const page = new URL(pageUrl);
  if (page.protocol !== 'https:') return null;
  const linked = html ? parseLinkMeta(html, pageUrl).iconUrl : null;
  return linked && new URL(linked).origin === page.origin ? linked : new URL('/favicon.ico', page).href;
}

function apiBase(): string {
  return (config.KORTIX_URL || 'http://localhost:8008').replace(/\/+$/, '').replace(/\/v1$/, '');
}

/** The signed URL that serves a static release's icon (`GET /v1/apps/icons/:token`). */
export function appIconUrl(deploymentId: string, now = Date.now()): string {
  const exp = Math.ceil((now + ICON_URL_TTL_MS) / ICON_URL_WINDOW_MS) * ICON_URL_WINDOW_MS;
  return `${apiBase()}/v1/apps/icons/${signStableChannelState('app-icon', { d: deploymentId }, exp)}`;
}

/** The release a signed icon token names, with its expiry. Null: forged, expired or malformed. */
export function appIconClaim(token: string): { deploymentId: string; exp: number } | null {
  const claim = verifyChannelState('app-icon', token);
  return claim && typeof claim.d === 'string' ? { deploymentId: claim.d, exp: claim.exp } : null;
}
