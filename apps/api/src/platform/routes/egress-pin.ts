/**
 * POST /v1/platform/egress-pin — the daemon pins one more egress address of
 * its own sandbox (`platform/services/sandbox-egress-pin.ts`).
 *
 * The boot-timeline relay pins the address of ONE connection. A dual-stack
 * host reaches the API over IPv4 and IPv6, and every request on the family
 * that was not pinned is refused `sandbox_egress_mismatch`. At boot the daemon
 * calls this route once with `family: 4` and once with `family: 6`
 * (`apps/kortix-sandbox-agent-server/src/harness/shared/egress-pin-relay.ts`).
 * The service adds at most one address per family, never replaces one, and
 * adds the second family only within two minutes of a boot.
 */
import { createRoute } from '@hono/zod-openapi';
import { auth, errors, makeOpenApiApp } from '../../openapi';
import type { AppEnv } from '../../types';
import { pinSandboxEgressIp, requestEgressIp } from '../services/sandbox-egress-pin';
import { isSessionSandboxCredential } from '../../middleware/session-sandbox-credential';

export const egressPinRouter = makeOpenApiApp<AppEnv>();

egressPinRouter.openapi(
  createRoute({
    method: 'post',
    path: '/',
    operationId: 'platform.egress_pin.set',
    'x-kortix-action': 'none',
    'x-kortix-exposure': 'internal',
    tags: ['platform'],
    summary: "Pin the calling sandbox's egress address for its IP family",
    ...auth,
    responses: {
      204: { description: 'Pinned, or already pinned for this family' },
      ...errors(403),
    },
  }),
  async (c) => {
    const accountId = c.get('accountId');
    const sandboxId = c.get('sandboxId');
    if (!isSessionSandboxCredential(c) || !accountId || !sandboxId) {
      return c.json({ error: 'egress-pin requires a sandbox token' }, 403);
    }
    await pinSandboxEgressIp(sandboxId, requestEgressIp(c), { accountId });
    return c.body(null, 204);
  },
);
