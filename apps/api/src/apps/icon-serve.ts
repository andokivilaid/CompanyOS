/**
 * `GET /v1/apps/icons/:token`: a static release's icon, for an `<img>` in a
 * Kortix client (site-icon.ts). The signed token is the capability: the API
 * mints it only into App JSON the caller was allowed to read. A bad, expired
 * or forged token, a deleted App and a retired release all answer the same
 * 404.
 */
import { appDeployments, apps } from '@kortix/db';
import { and, eq, isNull } from 'drizzle-orm';
import { db } from '../shared/db';
import { appIconClaim } from './site-icon';
import { loadSiteManifest, readSmallSiteFile } from './static-site';

/**
 * An icon opened on its own is a sandboxed document with no scripts: an SVG
 * that carries a script never runs it on the API origin.
 */
export const APP_ICON_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

const text = (status: number, body: string, extra: Record<string, string> = {}) =>
  new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...extra } });

export async function serveAppIcon(token: string, ifNoneMatch: string | null, now = Date.now()): Promise<Response> {
  const claim = appIconClaim(token);
  if (!claim) return text(404, 'Not found');
  const [row] = await db
    .select({ iconPath: appDeployments.iconPath, accountId: apps.accountId })
    .from(appDeployments)
    .innerJoin(apps, eq(apps.appId, appDeployments.appId))
    .where(and(eq(appDeployments.deploymentId, claim.deploymentId), isNull(apps.deletedAt)))
    .limit(1);
  // A retired release has no manifest left, so its icon is gone too.
  const file = row?.iconPath ? (await loadSiteManifest(claim.deploymentId)).get(row.iconPath) : undefined;
  if (!row || !file) return text(404, 'Not found');
  const headers = new Headers({
    'content-type': file.contentType,
    // Kept no longer than the token is valid: the token is the access check.
    'cache-control': `private, max-age=${Math.max(0, Math.floor((claim.exp - now) / 1000))}`,
    etag: `"${file.sha256}"`,
    'content-security-policy': APP_ICON_CSP,
    'x-content-type-options': 'nosniff',
    // Loaded by the web app, the desktop app and mobile, all from other origins.
    'cross-origin-resource-policy': 'cross-origin',
  });
  const tags = (ifNoneMatch ?? '').split(/\s*,\s*/).map((tag) => tag.replace(/^W\//, ''));
  if (tags.includes(`"${file.sha256}"`)) return new Response(null, { status: 304, headers });
  const bytes = await readSmallSiteFile(row.accountId, file);
  if (!bytes) return text(503, 'This icon is temporarily unavailable', { 'retry-after': '5' });
  headers.set('content-length', String(bytes.byteLength));
  return new Response(bytes as Uint8Array<ArrayBuffer>, { status: 200, headers });
}
