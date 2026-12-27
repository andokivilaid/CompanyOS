import { createRoute, z } from '@hono/zod-openapi';
import type { AppEnv } from '../types';
import { makeOpenApiApp, json } from '../openapi';
import { versionRouter } from './routes/version';
import { githubAppSetupRouter } from './routes/github-app';
import { bootTimelineRouter } from './routes/boot-timeline';
import { egressPinRouter } from './routes/egress-pin';
import { runtimeProjectionRouter } from './routes/runtime-projection';
import { offeredWorkspaceRegions, workspaceRegionChoice } from './services/sandbox-region';

// Platform sub-app. The legacy /v1/platform/sandbox/* lifecycle surface
// (one-per-account sandbox lifecycle, members, invites, pool admin, backup
// routes, etc.) has been removed. The new project-session sandbox lifecycle
// lives under /v1/projects/:id/sessions/:sid/sandbox.
//
// Kept as a mount point so /v1/platform is reserved if we want to layer
// admin-only platform routes here later.
const platformApp = makeOpenApiApp<AppEnv>();

platformApp.openapi(
  createRoute({
    method: 'get',
    path: '/',
    operationId: 'platform.get',
    'x-kortix-action': 'none',
    'x-kortix-exposure': 'internal',
    tags: ['platform'],
    summary: 'Platform sub-app info',
    responses: {
      200: json(z.object({ ok: z.boolean(), message: z.string() }), 'Platform mount-point info'),
    },
  }),
  (c) => c.json({ ok: true, message: 'platform' }),
);
platformApp.route('/sandbox/version', versionRouter);
// GET /v1/platform/regions — the workspace regions this deployment offers and
// the one a new workspace gets when it names none. Public like
// /sandbox/version: the create form reads it before a workspace exists, and it
// names deployment configuration only (platform/services/sandbox-region.ts).
const RegionIdSchema = z.enum(['eu', 'us']);
platformApp.openapi(
  createRoute({
    method: 'get',
    path: '/regions',
    operationId: 'platform.regions.list',
    'x-kortix-action': 'none',
    'x-kortix-exposure': 'agent',
    tags: ['platform'],
    summary: 'List the workspace regions this deployment offers',
    responses: {
      200: json(
        z
          .object({
            regions: z
              .array(z.object({ id: RegionIdSchema, name: z.string() }))
              .openapi({ description: 'Home region first. One entry: a new workspace has nothing to choose.' }),
            default: RegionIdSchema.openapi({ description: 'The region a new workspace gets when its create names none.' }),
          })
          .openapi('WorkspaceRegions'),
        'The workspace regions',
      ),
    },
  }),
  (c) => c.json({ regions: offeredWorkspaceRegions(), default: workspaceRegionChoice({}) }, 200),
);
// /v1/platform/github-app/{manifest-start,manifest-callback,install-callback,status}
// — the in-app self-host GitHub App setup flow (DB-backed managed App config).
platformApp.route('/github-app', githubAppSetupRouter);
// /v1/platform/boot-timeline — the in-sandbox daemon relays its own boot marks
// here at runtime-ready. Makes in-guest boot latency queryable next to the host
// marks (provider_events, kind 'boot'); see services/boot-timeline-store.ts.
platformApp.route('/boot-timeline', bootTimelineRouter);
// /v1/platform/egress-pin — the daemon pins its sandbox's address of each IP
// family at boot, so a request over either family matches the session pin.
platformApp.route('/egress-pin', egressPinRouter);
// /v1/platform/runtime-projection — the in-sandbox daemon pushes its
// `/kortix/runtime/state` document here so a session open (and a STOPPED
// session) can answer agents/commands/config from Postgres with zero sandbox
// hops; see projects/lib/session-runtime-projection.ts.
platformApp.route('/runtime-projection', runtimeProjectionRouter);

export { platformApp };
