// App icons — UNAUTHENTICATED, capability-gated. `GET /v1/apps/icons/:token`
// serves a static release's icon to an `<img>` in a Kortix client, which sends
// no bearer token. The signed token (site-icon.ts) is minted only into App
// JSON the caller was allowed to read. See icon-serve.ts.
import { Hono } from 'hono';
import { createArtifactContentRateLimitMiddleware } from '../middleware/rate-limit';
import { serveAppIcon } from './icon-serve';
import { appIconClaim } from './site-icon';

export const appIconsApp = new Hono();

export function registerAppIconRoutes(): void {
  // One bucket per release, shared by every viewer, plus one per client.
  appIconsApp.use('/:token', createArtifactContentRateLimitMiddleware((c) => {
    const claim = appIconClaim(c.req.param('token') ?? '');
    return claim ? `icon:${claim.deploymentId}` : null;
  }));
  appIconsApp.get('/:token', async (c) => {
    const res = await serveAppIcon(c.req.param('token'), c.req.header('if-none-match') ?? null);
    // Behind the edge the public rate limiter sets `Cache-Control: no-store`
    // on the context first, and Hono copies the context's headers over a
    // Response the route builds. Set the icon's own value on the context so a
    // browser keeps the icon as long as its token is valid.
    const cacheControl = res.headers.get('cache-control');
    if (cacheControl) c.header('Cache-Control', cacheControl);
    return res;
  });
}
