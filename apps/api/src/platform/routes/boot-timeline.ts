/**
 * POST /v1/platform/boot-timeline — sandbox-only sink for the in-guest boot
 * timeline (apps/kortix-sandbox-agent-server/src/harness/shared/boot-timeline-relay.ts's
 * `relayBootTimelineToApi`), persisted via boot-timeline-store.ts's
 * `recordBootTimeline`.
 *
 * WIRING NOTES FOR THE CONNECTOR (both outside this file's scope):
 *   1. Mount this router in platform/index.ts:
 *        import { bootTimelineRouter } from './routes/boot-timeline';
 *        platformApp.route('/boot-timeline', bootTimelineRouter);
 *      (mirrors the existing `platformApp.route('/sandbox/version', versionRouter)`
 *      and `platformApp.route('/github-app', githubAppSetupRouter)` lines.)
 *   2. Add this route's path suffix to `sandboxTokenPathAllowed` in
 *      middleware/auth.ts's `supabaseAuth` — a sandbox (Kortix) token is only
 *      accepted on an explicit allowlist of path suffixes (currently
 *      `/turn-stream`, `/turn-question`, `/llm-catalog`); without adding
 *      `/boot-timeline` there, every relay
 *      POST 401s before it reaches the handler below. That file is outside
 *      this change's file set, same reasoning as main.ts not being wired here.
 */
import { createRoute, z } from '@hono/zod-openapi';
import { and, eq, inArray } from 'drizzle-orm';
import { BootTimelineRelayBodySchema } from '@kortix/api-contract/runtime-relay';
import { sessionSandboxes } from '@kortix/db';
import { pinSandboxEgressIp, requestEgressIp } from '../services/sandbox-egress-pin';
import { db } from '../../shared/db';
import { publishSessionChanged } from '../../shared/pg-broadcast';
import { auth, errors, json, makeOpenApiApp } from '../../openapi';
import type { AppEnv } from '../../types';
import { recordBootTimeline } from '../services/boot-timeline-store';
import { isSessionSandboxCredential } from '../../middleware/session-sandbox-credential';
import { recordBootRelayTiming, recoverUnadmittedBootClaim, releaseBootHold } from '../../projects/surface';
import { logger } from '../../lib/logger';


export const bootTimelineRouter = makeOpenApiApp<AppEnv>();

bootTimelineRouter.openapi(
  createRoute({
    method: 'post',
    path: '/',
    operationId: 'platform.boot_timeline.relay',
    'x-kortix-action': 'none',
    'x-kortix-exposure': 'internal',
    tags: ['platform'],
    summary: 'Relay a sandbox in-guest boot timeline for server-side persistence',
    ...auth,
    request: {
      body: { content: { 'application/json': { schema: BootTimelineRelayBodySchema } } },
    },
    responses: {
      200: json(z.object({ ok: z.boolean() }), 'Timeline recorded'),
      ...errors(400, 403),
    },
  }),
  async (c) => {
    const receivedAtMs = Date.now();
    // Sandbox-only: this is the daemon relaying its OWN boot, never a user
    // action, so unlike turn-stream there is no PAT/dashboard fallback.
    if (!isSessionSandboxCredential(c)) {
      return c.json({ error: 'boot-timeline requires a sandbox token' }, 403);
    }
    const accountId = c.get('accountId');
    const sandboxId = c.get('sandboxId');
    if (!accountId || !sandboxId) {
      return c.json({ error: 'boot-timeline requires a sandbox token' }, 403);
    }

    const body = c.req.valid('json');

    // Scope the token's own sandboxId back to the session it claims to be
    // relaying for (and to the caller's own account) — same defense-in-depth
    // as turn-stream's `authenticatedSandboxId` check, so a sandbox token can
    // only ever persist a timeline for the session it actually belongs to.
    const [sandbox] = await db
      .select({
        sessionId: sessionSandboxes.sessionId,
        provider: sessionSandboxes.provider,
      })
      .from(sessionSandboxes)
      .where(
        and(
          eq(sessionSandboxes.sandboxId, sandboxId),
          eq(sessionSandboxes.sessionId, body.session_id),
          eq(sessionSandboxes.accountId, accountId),
          inArray(sessionSandboxes.status, ['provisioning', 'active']),
        ),
      )
      .limit(1);
    if (!sandbox) {
      return c.json({ error: 'sandbox token is not scoped to this session' }, 403);
    }

    // The shared schema strips every non-contract field. No guest log tails,
    // paths, boot identifiers or added customer identifiers enter this event.
    if (body.daemon_stop) logger.info('[daemon-stop] previous daemon observation', {
      ...body.daemon_stop,
      boot_loop_lag_ms: body.boot_loop_lag_ms ?? null,
    });

    // Pin the sandbox's egress address on the way past. THIS call is the right
    // moment: it is the daemon, authenticated with the SANDBOX credential, and
    // it happens before the agent can run — so the pin cannot be set by whoever
    // reaches the API first. Fire-and-forget for the same reason as the
    // timeline: a failed pin must never fail a boot.
    void pinSandboxEgressIp(sandboxId, requestEgressIp(c)).catch((err) =>
      console.warn('[egress-pin] could not pin sandbox egress ip (ignored):', err?.message ?? err),
    );

    // The daemon posts this at `runtime-ready`, so the session can take its
    // first turn now. A delivery waiting for the box polls `openSession` every
    // 500 ms after the box went active (deliver.ts ACTIVE_RECHECK_MS), and each
    // poll costs a provider status call and a daemon probe. Wake those waiters
    // on every replica. An optimisation only: a lost NOTIFY leaves the poll.
    publishSessionChanged(sandbox.sessionId);
    // A composer's first prompt this box did not take at boot (its claim
    // reached an API task that predates the boot claim, or failed): the drain
    // sends it now instead of when the hold ends. A no-op once the box took it.
    void releaseBootHold(sandbox.sessionId).catch((err: unknown) =>
      logger.warn('[boot-claim] a boot hold was not released; it ends by itself', {
        session_id: sandbox.sessionId,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    // A box that booted without admitting a boot prompt, whose claim still
    // holds one: the claim's answer never reached this daemon. Its prompt goes
    // back to the drain now, instead of waiting for the daemon's next start.
    if (!body.timeline.some((mark) => mark.label === 'initial-prompt-delivered')) {
      void recoverUnadmittedBootClaim(sandbox.sessionId, sandboxId)
        .then((outcome) => {
          if (outcome === 'requeued') {
            logger.warn('[boot-claim] the box booted without its claimed prompt; the drain sends it', {
              session_id: sandbox.sessionId,
            });
          }
        })
        .catch((err: unknown) =>
          logger.warn('[boot-claim] an unadmitted boot claim was not recovered; the reaper ends it', {
            session_id: sandbox.sessionId,
            error: err instanceof Error ? err.message : String(err),
          }),
        );
    }

    // Fire-and-forget — this is telemetry, not a durability contract the
    // caller should wait on (see recordBootTimeline's doc comment).
    recordBootTimeline({
      provider: sandbox.provider,
      sessionId: sandbox.sessionId,
      accountId,
      timeline: body.timeline,
    });
    // The box's steps of this boot's speed record (projects/speed). Never throws.
    void recordBootRelayTiming({ sandboxId, timeline: body.timeline, receivedAtMs });

    return c.json({ ok: true });
  },
);
