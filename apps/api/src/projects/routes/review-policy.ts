/**
 * The workspace review policy (review system C4): reminders and the dismissal
 * of changes that waited too long.
 *
 * - `GET  /v1/workspaces/:workspaceId/review-policy` — `project.gitops.read`.
 * - `PATCH /v1/workspaces/:workspaceId/review-policy` — `project.gitops.merge`,
 *   a person only (`actsAsFullIdentity`, as the revert route): any other
 *   credential gets 403 `agent_human_only_action`.
 *   400 `REVIEW_POLICY_INVALID` names the key it refused.
 *
 * Both answer `{ review_policy }` (`ReviewPolicyView`).
 */
import { createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import type { AppEnv } from '../../types';
import { PROJECT_ACTIONS } from '../../iam';
import { actorOf, type Actor } from '../../iam/actor';
import { isProjectSessionPrincipal } from '../../iam/agent-scope';
import { buildDenialError } from '../../iam/denial-message';
import { actsAsFullIdentity } from '../../iam/person-credential';
import { auth, errors, json, lenientBody } from '../../openapi';
import { readJsonObject } from '../../shared/http-body';
import { workspaceIdParam } from '../../shared/route-params';
import { assertProjectCapability, loadProjectForUser } from '../lib/access';
import { projectsApp } from '../lib/app';
import { parseReviewPolicyPatch, type ReviewPolicyPatch } from '../review-policy';
import { readReviewPolicyView, writeReviewPolicyAsPerson } from '../review-policy-view';

export const REVIEW_POLICY_INVALID = 'REVIEW_POLICY_INVALID';

/** A body the route accepts, or the 400 it answers. Pure. */
export function reviewPolicyBodyResult(
  body: unknown,
): { ok: true; patch: ReviewPolicyPatch } | { ok: false; status: 400; body: { error: string; code: typeof REVIEW_POLICY_INVALID } } {
  const parsed = parseReviewPolicyPatch(body);
  if (parsed.ok) {
    if (Object.keys(parsed.patch).length === 0) {
      return { ok: false, status: 400, body: { error: 'Name at least one review policy setting to change.', code: REVIEW_POLICY_INVALID } };
    }
    return parsed;
  }
  return { ok: false, status: 400, body: { error: parsed.error, code: REVIEW_POLICY_INVALID } };
}

/**
 * The person's full identity, by the revert route's rule (`actsAsFullIdentity`):
 * a browser session or an unscoped personal access token, and not a project
 * session token. An agent session, a service account, a project-bound PAT, a
 * workspace key and a third-party OAuth token are refused. Pure.
 */
export function isPersonCaller(sessionPrincipal: boolean, authType: string | undefined, actor: Actor): boolean {
  return !sessionPrincipal && actsAsFullIdentity(authType, actor);
}

const policySchema = z.object({
  reminders: z.boolean(),
  stale_dismiss_days: z.number().int().nullable(),
});

const RESPONSE = json(z.object({ review_policy: policySchema }), '`{ review_policy }`: the effective policy.');

export function registerReviewPolicyRoutes(): void {
  // GET /v1/workspaces/:workspaceId/review-policy
  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/review-policy',
      operationId: 'review.policy.get',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_GITOPS_READ,
      'x-kortix-exposure': 'agent',
      tags: ['change-requests'],
      summary: 'Read the review policy',
      ...auth,
      request: { params: z.object({ workspaceId: z.string() }) },
      responses: { 200: RESPONSE, ...errors(403, 404) },
    }),
    async (c: Context<AppEnv>) => {
      const projectId = workspaceIdParam(c);
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_GITOPS_READ);
      const view = await readReviewPolicyView(projectId);
      if (!view) return c.json({ error: 'Not found' }, 404);
      return c.json({ review_policy: view });
    },
  );

  // PATCH /v1/workspaces/:workspaceId/review-policy
  projectsApp.openapi(
    createRoute({
      method: 'patch',
      path: '/{workspaceId}/review-policy',
      operationId: 'review.policy.update',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_GITOPS_MERGE,
      'x-kortix-exposure': 'human',
      tags: ['change-requests'],
      summary: 'Change the review policy',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string() }),
        body: {
          content: {
            'application/json': {
              schema: lenientBody({
                reminders: z.boolean().optional(),
                stale_dismiss_days: z.number().int().nullable().optional().openapi({ description: 'Null never dismisses; else 1 to 365.' }),
              }),
            },
          },
        },
      },
      responses: { 200: RESPONSE, ...errors(400, 403, 404) },
    }),
    async (c: Context<AppEnv>) => {
      const projectId = workspaceIdParam(c);
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_GITOPS_MERGE);
      // A person's decision: an agent never sets how Kortix treats waiting changes.
      const actor = await actorOf(c, loaded.row.accountId);
      if (!isPersonCaller(isProjectSessionPrincipal(c), c.get('authType') as string | undefined, actor)) {
        throw buildDenialError(PROJECT_ACTIONS.PROJECT_GITOPS_MERGE, 'agent_human_only_action');
      }

      const result = reviewPolicyBodyResult(await readJsonObject(c));
      if (!result.ok) return c.json(result.body, result.status);
      const view = await writeReviewPolicyAsPerson(projectId, result.patch);
      if (!view) return c.json({ error: 'Not found' }, 404);
      return c.json({ review_policy: view });
    },
  );

}
