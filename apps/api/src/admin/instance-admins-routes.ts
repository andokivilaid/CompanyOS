/**
 * Admin: instance admins (`/v1/admin/api/instance-admins`).
 *
 * Lists the instance's admins (server config and granted), finds users to add,
 * grants and revokes the admin role by user id, so an SSO user can be an
 * admin too. Who may grant and revoke: `canManageInstanceAdmins`. A user whose
 * email is not proven (`email_trusted: false`) is granted only with
 * `allow_unverified_email: true`, after the caller confirmed whose account it is.
 *
 * `admin/index.ts` calls `registerInstanceAdminsRoutes()` after its
 * `supabaseAuth` + `requireAdmin` gate, so every route here already has a
 * platform admin and `c.get('platformRole')`.
 */
import { createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import type { AppEnv } from '../types';
import { auth, errors, json, makeOpenApiApp } from '../openapi';
import { requestClientIp } from '../middleware/client-ip';
import type { PlatformRole } from '../shared/platform-roles';
import { isUuid } from '../shared/validate';
import {
  canManageInstanceAdmins,
  grantInstanceAdmin,
  listInstanceAdmins,
  revokeInstanceAdmin,
  searchInstanceUsers,
  workspaceCreation,
} from './instance-admins';

export const instanceAdminsApp = makeOpenApiApp<AppEnv>();

const InstanceAdmin = z
  .object({
    user_id: z.string().nullable(),
    email: z.string().nullable(),
    sso: z.boolean(),
    sso_account_name: z.string().nullable(),
    sso_account_id: z.string().nullable(),
    email_trusted: z.boolean(),
    role: z.enum(['admin', 'super_admin']),
    from_config: z.boolean(),
    granted: z.boolean(),
    granted_at: z.string().nullable(),
    granted_by_email: z.string().nullable(),
  })
  .openapi('InstanceAdmin');

const InstanceUser = z
  .object({
    user_id: z.string(),
    email: z.string().nullable(),
    sso: z.boolean(),
    sso_account_name: z.string().nullable(),
    sso_account_id: z.string().nullable(),
    email_trusted: z.boolean(),
    is_admin: z.boolean(),
  })
  .openapi('InstanceUser');

const InstanceAdminsView = z
  .object({
    can_manage: z.boolean(),
    workspace_creation: z.enum(['everyone', 'instance_admins']),
    admins: z.array(InstanceAdmin),
  })
  .openapi('InstanceAdmins');

const ErrorBody = z.object({ error: z.string(), code: z.string().optional() });

const MANAGE_DENIED = {
  error: 'Only a super admin adds or removes admins on this deployment',
  code: 'instance_admin_manage_denied',
};

// A connected app's revocable token never writes a role row that outlives it.
// `oauth/access-token.ts` also denies these writes to every OAuth token.
const DELEGATED_DENIED = {
  error: 'Connected apps cannot add or remove admins. Sign in to the console.',
  code: 'instance_admin_delegated_denied',
};

const REVOKE_ERRORS = {
  instance_admin_self: { status: 409, error: 'You cannot remove your own admin role' },
  instance_admin_from_config: {
    status: 409,
    error: 'This admin is set in the server config (KORTIX_PLATFORM_ADMIN_EMAILS); remove the email there',
  },
  instance_admin_super_admin: { status: 403, error: 'Only a super admin removes a super admin' },
  instance_admin_not_found: { status: 404, error: 'This user is not an admin' },
} as const;

function callerRole(c: Context<AppEnv>): PlatformRole {
  return (c.get('platformRole') as PlatformRole | undefined) ?? 'user';
}

async function audit(c: Context<AppEnv>, action: string, userId: string, after: Record<string, unknown>) {
  try {
    const { recordAuditEvent } = await import('../shared/audit');
    await recordAuditEvent({
      accountId: null,
      actorUserId: c.get('userId') ?? null,
      action,
      resourceType: 'user',
      resourceId: userId,
      after,
      ip: requestClientIp(c),
      userAgent: c.req.header('user-agent') || null,
    });
  } catch {
    /* audit is best-effort, like every admin route */
  }
}

/** Registers the instance-admin routes. `admin/index.ts` calls it, then mounts the app. */
export function registerInstanceAdminsRoutes(): void {
  instanceAdminsApp.openapi(
    createRoute({
      method: 'get',
      path: '/',
      operationId: 'admin.instance_admins.list',
      'x-kortix-action': 'none',
      'x-kortix-exposure': 'internal',
      tags: ['admin'],
      summary: 'List instance admins',
      description:
        'Every instance admin: the server config (`KORTIX_PLATFORM_ADMIN_EMAILS`) and the granted ones. `can_manage` says whether the caller may grant and revoke; `workspace_creation` says who creates workspaces.',
      ...auth,
      responses: {
        200: json(InstanceAdminsView, 'Instance admins'),
        ...errors(401, 403),
      },
    }),
    async (c) =>
      c.json(
        {
          can_manage: canManageInstanceAdmins(callerRole(c)),
          workspace_creation: workspaceCreation(),
          admins: await listInstanceAdmins(),
        },
        200,
      ),
  );

  instanceAdminsApp.openapi(
    createRoute({
      method: 'get',
      path: '/candidates',
      operationId: 'admin.instance_admins.candidates',
      'x-kortix-action': 'none',
      'x-kortix-exposure': 'internal',
      tags: ['admin'],
      summary: 'Find users to make instance admins',
      description: 'Up to 20 users whose email contains `q` (at least 2 characters), SSO users included.',
      ...auth,
      request: { query: z.object({ q: z.string().optional() }) },
      responses: {
        200: json(z.object({ users: z.array(InstanceUser) }), 'Matching users'),
        400: json(ErrorBody, 'Query too short'),
        ...errors(401, 403),
      },
    }),
    async (c) => {
      const q = (c.req.query('q') ?? '').trim();
      if (q.length < 2) return c.json({ error: 'Type at least 2 characters' }, 400);
      return c.json({ users: await searchInstanceUsers(q) }, 200);
    },
  );

  instanceAdminsApp.openapi(
    createRoute({
      method: 'put',
      path: '/{userId}',
      operationId: 'admin.instance_admins.set',
      'x-kortix-action': 'none',
      'x-kortix-exposure': 'internal',
      tags: ['admin'],
      summary: 'Make a user an instance admin',
      ...auth,
      description:
        'Grants by user id. A user whose email is not proven (an IdP asserted it, or Auth auto-confirmed the sign-up) answers 409 `instance_admin_email_unverified` unless the body says `allow_unverified_email: true`.',
      request: {
        params: z.object({ userId: z.string() }),
        body: {
          required: false,
          content: { 'application/json': { schema: z.object({ allow_unverified_email: z.boolean().optional() }) } },
        },
      },
      responses: {
        200: json(z.object({ ok: z.literal(true) }), 'The user is an admin'),
        403: json(ErrorBody, 'The caller may not add admins'),
        404: json(ErrorBody, 'No such user'),
        409: json(ErrorBody, 'The email is not proven and the body did not allow it'),
        ...errors(401),
      },
    }),
    async (c) => {
      if (c.get('authType') === 'oauth') return c.json(DELEGATED_DENIED, 403);
      if (!canManageInstanceAdmins(callerRole(c))) return c.json(MANAGE_DENIED, 403);
      const userId = c.req.param('userId');
      const body = (await c.req.json().catch(() => null)) as { allow_unverified_email?: unknown } | null;
      const allowUnverifiedEmail = body?.allow_unverified_email === true;
      const result = isUuid(userId)
        ? await grantInstanceAdmin(userId, c.get('userId') as string, { allowUnverifiedEmail })
        : ({ ok: false, code: 'user_not_found' } as const);
      if (!result.ok) {
        if (result.code === 'instance_admin_email_unverified') {
          return c.json(
            {
              error:
                "This user's email is not verified: an SSO provider asserted it, so the account may belong to someone else. Confirm whose account it is, then grant with allow_unverified_email.",
              code: result.code,
            },
            409,
          );
        }
        return c.json({ error: 'No such user', code: result.code }, 404);
      }
      await audit(c, 'admin.instance_admin.grant', userId, {
        platform_role: 'admin',
        email_trusted: result.emailTrusted,
        sso_account_id: result.ssoAccountId,
      });
      return c.json({ ok: true as const }, 200);
    },
  );

  instanceAdminsApp.openapi(
    createRoute({
      method: 'delete',
      path: '/{userId}',
      operationId: 'admin.instance_admins.remove',
      'x-kortix-action': 'none',
      'x-kortix-exposure': 'internal',
      tags: ['admin'],
      summary: "Remove a user's instance admin role",
      ...auth,
      request: { params: z.object({ userId: z.string() }) },
      responses: {
        200: json(z.object({ ok: z.literal(true) }), 'The user is no longer an admin'),
        403: json(ErrorBody, 'The caller may not remove this admin'),
        404: json(ErrorBody, 'The user is not an admin'),
        409: json(ErrorBody, 'The caller themselves, or a server-config admin'),
        ...errors(401),
      },
    }),
    async (c) => {
      if (c.get('authType') === 'oauth') return c.json(DELEGATED_DENIED, 403);
      const role = callerRole(c);
      if (!canManageInstanceAdmins(role)) return c.json(MANAGE_DENIED, 403);
      const userId = c.req.param('userId');
      if (!isUuid(userId)) {
        return c.json({ error: REVOKE_ERRORS.instance_admin_not_found.error, code: 'instance_admin_not_found' }, 404);
      }
      const result = await revokeInstanceAdmin(userId, { userId: c.get('userId') as string, role });
      if (!result.ok) {
        const { status, error } = REVOKE_ERRORS[result.code];
        return c.json({ error, code: result.code }, status);
      }
      await audit(c, 'admin.instance_admin.revoke', userId, { platform_role: 'user' });
      return c.json({ ok: true as const }, 200);
    },
  );
}
