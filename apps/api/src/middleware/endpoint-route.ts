import type { Context } from 'hono';
import { matchedRoutes } from 'hono/route';
import { auditLabelForRoute } from '@kortix/shared/audit-labels';

type MatchedRoute = ReturnType<typeof matchedRoutes>[number];

// Keep the existing audit catalog semantics unchanged. A tagged performance
// series instead follows scripts/dump-routes.ts: use(c,next) and all(c) can
// share an identical path, and optional buckets have no static catalog entry.
function auditEndpoint(route: MatchedRoute): boolean {
  return route.method !== 'ALL' || auditLabelForRoute('ALL', route.path) !== null;
}
function registeredEndpoint(route: MatchedRoute): boolean {
  return route.method !== 'ALL' || route.handler.length < 2;
}

export function matchedAuditRoute(c: Context): string | null {
  return selectRoute(c, auditEndpoint);
}

export function matchedEndpointRoute(c: Context): string | null {
  return selectRoute(c, registeredEndpoint);
}

/**
 * The route template of the endpoint Hono ran, or would have run, or null when
 * no endpoint matched.
 *
 * The router matches the whole handler stack up front, in registration order,
 * and runs it in that order until one handler answers. `c.req.routeIndex` is
 * the last route Hono ran: the one that answered. When it is an endpoint, that
 * is the request's route. When it is middleware (an auth check that refused
 * with a 401), the request is recorded under the first endpoint after it — the
 * one Hono would have run — never under the middleware's `/v1/projects/*`.
 *
 * Never the last match: `GET …/logs/facets` is registered before
 * `GET …/logs/:logId`, which also matches it, so the last match named the
 * wrong endpoint. An endpoint that passed the request on with `next()` and no
 * later route answered is the fallback.
 */
function selectRoute(c: Context, isEndpoint: (route: MatchedRoute) => boolean): string | null {
  const routes = matchedRoutes(c);
  const answered = Math.min(Math.max(c.req.routeIndex, 0), routes.length);
  for (let i = answered; i < routes.length; i += 1) {
    const route = routes[i];
    if (route && isEndpoint(route)) return route.path;
  }
  for (let i = answered - 1; i >= 0; i -= 1) {
    const route = routes[i];
    if (route && isEndpoint(route)) return route.path;
  }
  return null;
}
