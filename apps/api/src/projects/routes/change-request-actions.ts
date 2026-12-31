/** Change request resolution: merge, revert, close, and reopen. Each reads the request first, as GET does (`readableCr`). */
import { resolveFeatureFlag } from '../../feature-flags/registry';
import { createRoute, z } from '@hono/zod-openapi';
import { PROJECT_ACTIONS } from '../../iam';
import { getAgentGrant, isProjectSessionPrincipal } from '../../iam/agent-scope';
import { agentListAllows } from '../../iam/kortix-rules';
import { refusesSelfMerge } from '../change-request-policy';
import { mergeChangeRequest } from '../change-request-merge';
import { alreadyRevertedRefusal, revertChangeRequest } from '../change-request-revert';
import { annotateAuditEvent } from '../../shared/audit-scope';
import { actorOf } from '../../iam/actor';
import { callerKortixSessionId } from '../../middleware/caller-session';
import { auth, errors, json, lenientBody } from '../../openapi';
import { closeChangeRequest, getCrById, isHeldChangeRequest, reopenChangeRequest, serializeChangeRequest } from '../change-requests';
import { actsAsPerson, heldChangeOf, heldMergeRunsOn, isPersonSuggestion, mergeHeldChange, personSuggests } from '../held-changes';
import { mayAcceptSuggestion } from '../../iam/path-access';
import { assertProjectCapability, loadProjectForUser } from '../lib/access';
import { projectsApp } from '../lib/app';
import { mergeNoticeFilterFor } from '../lib/change-request-prompt';
import { changeRequestHideAt, changeRequestReadFilter, heldChangeScope, ownHeldChangeRequest, readableCr } from '../lib/change-request-read';
import { sessionReadsConfigOnly } from '../lib/http-project-access';
import { viewHeldRecordHides, viewHistoryHides } from '../lib/workspace-git-access';
import { normalizeString } from '../lib/serializers';
import { readJsonObject } from '../../shared/http-body';
import { workspaceIdParam } from '../../shared/route-params';
import { failureNames } from '../../shared/error-cause';
import { logger } from '../../lib/logger';
import { RequestDeadlineHTTPException, beforeRequestDeadline, claimRequestAnswer } from '../../middleware/request-deadline';
import { DISMISS_REASONS, dismissalOf, parseDismissInput } from '../change-request-dismissal';

export function registerChangeRequestActionsRoutes(): void {
  // POST /v1/projects/:projectId/change-requests/:crId/merge
  // Body: { message?: string }

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/change-requests/{crId}/merge',
      operationId: 'change_requests.merge',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_GITOPS_MERGE,
      'x-kortix-exposure': 'agent',
      tags: ['change-requests'],
      summary: 'Merge a change request',
      description:
        'A merge of a held config change that runs past the request deadline (25 s) answers 409 `CR_HELD_MERGE_BUSY`, as a second merge does, and runs on. Read the request: `merging` is there until it ended; `status` is then `merged`, or `open` and it can merge again.',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string(), crId: z.string() }),
        body: { content: { 'application/json': { schema: lenientBody({
            message: z.string().optional().openapi({ description: 'Merge commit message. Optional; the body itself is optional.' }),
            max_risk: z.enum(['low']).optional().openapi({
              description:
                "Merge only if the server rates the change low risk for the exact commits it lands; else 409 `CR_RISK_NOT_LOW` and nothing is merged. Review's Merge all sends it.",
            }),
            allow_secrets: z.boolean().optional().openapi({
              description:
                'Merge although the secret check flags what the change adds (409 `CR_SECRET_DETECTED`). A person only: any other credential gets 403 `CR_SECRET_OVERRIDE_REFUSED`. A change the check could not read in full needs no override from a person; it is recorded in `metadata.secret_scan_skipped`.',
            }),
            expected_revision: z.number().int().min(1).optional().openapi({
              description:
                "A person's suggestion (`head_ref` `held:person`): the revision the caller read (`metadata.held_change.revision`). A later write of its author joins the suggestion as a new revision; when the suggestion is at another revision, 409 `suggestion_changed`, nothing merged. With `path_access` on it is required: without it, 400 `expected_revision_required` (with `revision`, the one it is at), nothing merged. Ignored for any other request.",
            }),
          }) } } },
      },
      responses: {
        200: json(z.any(), '`{change_request, merge, also_merged}`. `also_merged` lists the other open requests on the same base whose commits the merge carried and that the caller may read; each is now merged.'),
        ...errors(400, 403, 404, 409, 422, 502, 503),
      },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const crId = c.req.param('crId');
      const body = await readJsonObject(c);
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);

      // Human-side capability gate: merging lands code on the base branch.
      // Managers hold project.gitops.merge today; a custom role can OMIT it to take
      // Git-Ops merge away from a department without touching the rest of write.
      // With `path_access` on, a person's merge of a held change (a suggestion) is
      // decided by their level on every held path instead (AD17, held-changes.ts):
      // the gate's refusal waits until the request is read.
      // In view mode a session reaches its own held config change (A4.6), which lives on the config volume and in
      // Postgres, never in git: it gets the answer below that a person merges it, never git's refusal (M1).
      const ownHeld = ownHeldChangeRequest(c, loaded, crId);
      let mergeGate: unknown = null;
      try {
        await assertProjectCapability(
          c,
          loaded.userId,
          loaded.row.accountId,
          projectId,
          PROJECT_ACTIONS.PROJECT_GITOPS_MERGE,
          undefined,
          undefined,
          ownHeld,
        );
      } catch (err) {
        const ownHeldRead = sessionReadsConfigOnly(c);
        if (!ownHeldRead && (!personSuggests(loaded.row) || isProjectSessionPrincipal(c) || !actsAsPerson(await actorOf(c, loaded.row.accountId)))) throw err;
        mergeGate = err;
      }

      // Per-agent gate: merging a CR lands code on the base branch — the canonical
      // destructive action. An agent-session token must be granted
      // `project.gitops.merge` (default-deny). `project.cr.merge` was the same
      // capability under a second name and is gone from the catalog (spec §2.4); a
      // manifest still spelling it that way is rewritten on input by
      // `canonicalizeGrantActions`. Non-agent tokens (human dashboard / laptop
      // CLI) pass through.

      const cr = await readableCr(c, loaded, crId, ownHeld);
      // A request the caller does not read answers 404 (a suggestion they may not accept, AD17); any other the gate's 403.
      if (mergeGate && cr && !isHeldChangeRequest(cr)) throw mergeGate;
      if (!cr) return c.json({ error: 'Change request not found' }, 404);
      if (cr.status !== 'open') {
        return c.json({ error: `Change request is ${cr.status}` }, 409);
      }

      const held = isHeldChangeRequest(cr);
      // A person's suggestion is accepted by a person only (AD17): no session, service account or bot key merges it.
      if (isPersonSuggestion(cr) && !mayAcceptSuggestion({ person: actsAsPerson(await actorOf(c, loaded.row.accountId)), session: isProjectSessionPrincipal(c) })) {
        return c.json(
          {
            error: `Change request #${cr.number} holds a person's suggestion. A person accepts it.`,
            code: 'CR_HELD_NEEDS_PERSON',
          },
          403,
        );
      }
      // An agent's held config change waits for a person (held-changes.ts): no session merges it, whatever its grant;
      // with `path_access` on, no service account or bot key either, as for a person's suggestion.
      if (held && (isProjectSessionPrincipal(c) || (personSuggests(loaded.row) && !actsAsPerson(await actorOf(c, loaded.row.accountId))))) {
        return c.json(
          {
            error: `Change request #${cr.number} holds an agent's config change that waits for a person. A person merges it.`,
            code: 'CR_HELD_NEEDS_PERSON',
          },
          403,
        );
      }

      // An explicit agent grant permits self merge. A session with no list
      // (ungoverned) keeps the protection.
      const agentGrant = getAgentGrant(c);
      if (
        refusesSelfMerge({
          actingSessionId: (c.get('sessionId') as string | null | undefined) ?? null,
          originSessionId: cr.originSessionId ?? null,
          hasExplicitMergeGrant: agentGrant !== null
            && agentListAllows(agentGrant, PROJECT_ACTIONS.PROJECT_GITOPS_MERGE),
        })
      ) {
        return c.json(
          {
            error:
              `Change request #${cr.number} was opened by this session. ` +
              'Self merge requires an explicit project.gitops.merge grant in kortix.yaml.',
            code: 'CR_SELF_MERGE_REFUSED',
          },
          403,
        );
      }

      if (!held && cr.originSessionId && resolveFeatureFlag(loaded.row.metadata, 'review_outcome') && (isProjectSessionPrincipal(c) || !actsAsPerson(await actorOf(c, loaded.row.accountId)))) {
        const { requiresMergeReview } = await import('../review-automation');
        if (await requiresMergeReview(projectId, cr.originSessionId, cr.metadata)) {
          return c.json({ code: 'CR_REVIEW_REQUIRED', error: 'This change needs review before it can merge.' }, 403);
        }
      }

      // `max_risk: 'low'` (Review's Merge all): a held config change is a config change, never rated low.
      if (held && body.max_risk === 'low') {
        return c.json(
          {
            error: `Change request #${cr.number} is no longer low risk. Nothing was merged.`,
            code: 'CR_RISK_NOT_LOW',
            level: 'medium',
            reasons: [{ code: 'config', count: 0, paths: [] }],
          },
          409,
        );
      }
      // In view mode, for a caller without `project.file.read` (M1, `viewHistoryHides`): no answer names a path, an
      // agent or a skill the request's diff or record leaves out for them. Null, with no query, outside view mode.
      const viewHides = await viewHistoryHides(loaded.actor, loaded.row);
      const recordHides = await viewHeldRecordHides(loaded.actor, loaded.row);
      // From here the handler answers for a held merge, not the deadline: a merge that outlasts the request runs on, so
      // its caller hears that. A request the deadline answered already starts none.
      if (held && !claimRequestAnswer(c)) throw new RequestDeadlineHTTPException();
      const merging = held
        ? // `applyConfigChange` with the held files and base, as this person, within their agent and skill scope:
          // a held path it hides answers 404, as the diff leaves it out (held-changes.ts). In view mode a held path
          // the diff leaves out for the person's level answers 403 (`viewHistoryHides`, M1).
          mergeHeldChange({
            actor: await actorOf(c, loaded.row.accountId),
            authType: c.get('authType') as string | undefined,
            project: loaded.row,
            cr,
            message: normalizeString(body.message),
            allowSecrets: body.allow_secrets === true,
            mergedBy: loaded.userId,
            scope: heldChangeScope(loaded, 'write'),
            viewHides,
            recordHides,
            ...(typeof body.expected_revision === 'number' ? { expectedRevision: body.expected_revision } : {}),
          })
        : mergeChangeRequest({
            caller: {
              actor: await actorOf(c, loaded.row.accountId),
              authType: c.get('authType') as string | undefined,
              isSessionPrincipal: isProjectSessionPrincipal(c),
              agentGrant,
              sessionId: callerKortixSessionId(c),
            },
            project: loaded.row,
            cr,
            message: normalizeString(body.message),
            allowSecrets: body.allow_secrets === true,
            ...(body.max_risk === 'low' ? { maxRisk: 'low' as const } : {}),
            mode: 'manual',
            mergedBy: loaded.userId,
            // A session token's merge notice reaches only a session it may message.
            mayNotifySession: mergeNoticeFilterFor(c, loaded),
            // `also_merged` names only what the caller may read, as GET does.
            visibleTo: await changeRequestReadFilter(c, loaded),
            // A conflict, a refused path or a finding names only what the caller's diff names.
            ...(viewHides ? { hideAt: changeRequestHideAt(loaded, viewHides) } : {}),
          });
      const inTime = held ? await beforeRequestDeadline(c, merging) : await merging;
      if (!inTime) {
        // No caller hears how it ends: the request does (`merging`, `status`), and the log says why it did not land.
        const failed = (code: string) => logger.warn('[held-changes] a held change merge that outlasted its request did not land', { projectId, crId: cr.crId, code });
        void merging.then(
          (late) => (late.ok ? undefined : failed(late.code)),
          (error: unknown) => failed(failureNames(error)),
        );
      }
      const merged = inTime ?? heldMergeRunsOn(cr);
      if (!merged.ok) {
        if (merged.rethrow) throw merged.rethrow;
        // Header inline, never `c.header(...)` first — same race as the
        // journal 429 (KRTX-2737): the deadline may have answered already.
        return c.json(merged.body, merged.status, merged.headers);
      }
      // The merged request as GET serves it to this caller.
      return c.json(recordHides ? { ...merged.body, change_request: serializeChangeRequest(merged.row, null, recordHides) } : merged.body);
    },
  );

  // POST /v1/projects/:projectId/change-requests/:crId/revert
  // Body: { allow_secrets?: boolean }

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/change-requests/{crId}/revert',
      operationId: 'change_requests.revert',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_GITOPS_MERGE,
      'x-kortix-exposure': 'agent',
      tags: ['change-requests'],
      summary: 'Revert a merged change request',
      description:
        'Adds one commit to the base branch that takes back exactly what the merge brought in, on top of the branch as it is now: later commits stay. The same permission, checks and retry as a merge. The request stays `merged` and gains `revert`.',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string(), crId: z.string() }),
        body: { content: { 'application/json': { schema: lenientBody({
            allow_secrets: z.boolean().optional().openapi({
              description:
                'Revert although the secret check flags what the revert adds back (409 `CR_SECRET_DETECTED`). A person only, as on a merge: any other credential gets 403 `CR_SECRET_OVERRIDE_REFUSED`.',
            }),
          }) } } },
      },
      responses: {
        200: json(z.any(), '`{change_request, revert: {commit_sha, merge_commit_sha, base_sha_before, base_sha_after}, also_reverted}`. `also_reverted` lists the other requests the same merge carried that the caller may read; the revert undid them too.'),
        ...errors(403, 404, 409, 422, 502, 503),
      },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const crId = c.req.param('crId');
      const body = await readJsonObject(c);
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);

      // A revert lands a commit on the base branch: the merge's permission,
      // for people and agents alike.
      await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_GITOPS_MERGE);

      const cr = await readableCr(c, loaded, crId);
      if (!cr) return c.json({ error: 'Change request not found' }, 404);
      annotateAuditEvent({ metadata: { change_request: { cr_id: cr.crId, number: cr.number } } });
      if (cr.status !== 'merged') {
        return c.json(
          {
            error: `Only a merged change request can be reverted. Change request #${cr.number} is ${cr.status}.`,
            code: 'CR_NOT_MERGED',
          },
          409,
        );
      }
      if (cr.revertCommitSha) {
        const refused = alreadyRevertedRefusal(cr);
        return c.json(refused.body, 409);
      }
      if (isHeldChangeRequest(cr)) {
        // A held config change merged as a config version, not a commit: no merge commit to take back.
        // The config version routes take it back: the restore route, or the revert of that one version.
        const version = heldChangeOf(cr)?.version_id ?? null;
        const config = `/v1/workspaces/${loaded.row.projectId}/config`;
        return c.json(
          {
            error:
              `Change request #${cr.number} was merged as a config version${version ? ` (${version})` : ''}, not a commit: there is no merge commit to revert. ` +
              `Restore the files to the version before it with POST ${config}/restore` +
              (version ? `, or undo that version with POST ${config}/versions/${version}/revert.` : '.'),
            code: 'CR_REVERT_UNAVAILABLE',
            ...(version ? { version_id: version } : {}),
          },
          409,
        );
      }

      // The self-merge rule, for the revert of the session's own request.
      const agentGrant = getAgentGrant(c);
      if (
        refusesSelfMerge({
          actingSessionId: (c.get('sessionId') as string | null | undefined) ?? null,
          originSessionId: cr.originSessionId ?? null,
          hasExplicitMergeGrant: agentGrant !== null
            && agentListAllows(agentGrant, PROJECT_ACTIONS.PROJECT_GITOPS_MERGE),
        })
      ) {
        return c.json(
          {
            error:
              `Change request #${cr.number} was opened by this session. ` +
              'Reverting it requires an explicit project.gitops.merge grant in kortix.yaml.',
            code: 'CR_SELF_MERGE_REFUSED',
          },
          403,
        );
      }

      // In view mode, for a caller without `project.file.read`: no answer names a path its diff leaves out (M1).
      const viewHides = await viewHistoryHides(loaded.actor, loaded.row);
      const reverted = await revertChangeRequest({
        caller: {
          actor: await actorOf(c, loaded.row.accountId),
          authType: c.get('authType') as string | undefined,
          isSessionPrincipal: isProjectSessionPrincipal(c),
          agentGrant,
          sessionId: callerKortixSessionId(c),
        },
        project: loaded.row,
        cr,
        allowSecrets: body.allow_secrets === true,
        revertedBy: loaded.userId,
        // `also_reverted` and the carrier of a refusal name only what the caller may read.
        visibleTo: await changeRequestReadFilter(c, loaded),
        ...(viewHides ? { hideAt: changeRequestHideAt(loaded, viewHides) } : {}),
      });
      if (!reverted.ok) {
        if (reverted.rethrow) throw reverted.rethrow;
        // A revert recorded late: the refusal's row names its commit.
        if (reverted.audit) annotateAuditEvent({ metadata: reverted.audit });
        return c.json(reverted.body, reverted.status, reverted.headers);
      }
      annotateAuditEvent({ metadata: reverted.audit });
      // The reverted request as GET serves it to this caller.
      const recordHides = await viewHeldRecordHides(loaded.actor, loaded.row);
      return c.json(recordHides ? { ...reverted.body, change_request: serializeChangeRequest(reverted.row, null, recordHides) } : reverted.body);
    },
  );

  // POST /v1/projects/:projectId/change-requests/:crId/close

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/change-requests/{crId}/close',
      operationId: 'change_requests.close',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_GITOPS_PUSH,
      'x-kortix-exposure': 'agent',
      tags: ['change-requests'],
      summary: 'Close a change request',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string(), crId: z.string() }),
        body: { content: { 'application/json': { schema: lenientBody({
            reason: z.enum(DISMISS_REASONS).optional().openapi({
              description: 'Why it did not need the person. Stored in `metadata.dismissal` with the close.',
            }),
            note: z.string().max(500).optional(),
          }) } } },
      },
      responses: {
        200: json(
          z.any(),
          'The change request. A `reason` or `note` is stored in `metadata.dismissal`.',
        ),
        ...errors(400, 404, 409),
      },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const crId = c.req.param('crId');
      const dismiss = parseDismissInput(await readJsonObject(c));
      if (!dismiss.ok) return c.json({ error: dismiss.error, code: 'CR_DISMISS_INVALID' }, 400);
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      // Managing a CR's lifecycle is part of the change-request capability,
      // `project.gitops.push`, for humans and agents alike. In view mode a session closes its own held config change
      // (A4.6, no git), and only that one (M1).
      const ownHeld = ownHeldChangeRequest(c, loaded, crId);
      await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_GITOPS_PUSH, undefined, undefined, ownHeld);

      const cr = await readableCr(c, loaded, crId, ownHeld);
      if (!cr) return c.json({ error: 'Change request not found' }, 404);
      if (cr.status === 'merged') {
        return c.json({ error: 'Cannot close a merged change request', code: 'CR_NOT_OPEN', status: cr.status }, 409);
      }

      // The reason is stored with the close, in the same statement.
      const dismissal = dismissalOf(dismiss, loaded.userId);
      // Bind the write to the resolved row's canonical id (see the merge route).
      const closed = await closeChangeRequest(cr.crId, loaded.userId, dismissal ? { metadataPatch: { dismissal } } : {});
      if (!closed.applied) {
        // The row moved after the read: a merge that raced the close wins,
        // and a close that raced another close answers with that close.
        const now = await getCrById(cr.crId, projectId);
        if (now?.status === 'closed') return c.json(serializeChangeRequest(now, null, await viewHeldRecordHides(loaded.actor, loaded.row)));
        // Still open: a merge of its held config change claims it (P4.4). No version lands on a closed request.
        if (now?.status === 'open' && isHeldChangeRequest(now)) {
          return c.json(
            {
              error: `A person is merging change request #${now.number} right now. Nothing was closed. Try again after the merge.`,
              code: 'CR_HELD_MERGE_BUSY',
            },
            409,
          );
        }
        return c.json({ error: 'Cannot close a merged change request', code: 'CR_NOT_OPEN', status: now?.status ?? null }, 409);
      }
      const row = closed.row;
      return c.json(serializeChangeRequest(row, null, await viewHeldRecordHides(loaded.actor, loaded.row)));
    },
  );

  // POST /v1/projects/:projectId/change-requests/:crId/reopen

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/change-requests/{crId}/reopen',
      operationId: 'change_requests.reopen',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_GITOPS_PUSH,
      'x-kortix-exposure': 'agent',
      tags: ['change-requests'],
      summary: 'Reopen a change request',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string(), crId: z.string() }),
      },
      responses: {
        200: json(z.any(), 'OK'),
        ...errors(404, 409),
      },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const crId = c.req.param('crId');
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      // Managing a CR's lifecycle is part of the change-request capability,
      // `project.gitops.push`, for humans and agents alike.
      await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_GITOPS_PUSH);

      const cr = await readableCr(c, loaded, crId);
      if (!cr) return c.json({ error: 'Change request not found' }, 404);
      if (cr.status !== 'closed') {
        return c.json({ error: `Cannot reopen a ${cr.status} change request` }, 409);
      }
      if (isHeldChangeRequest(cr)) {
        // Its held files were deleted when it closed (held-changes.ts).
        return c.json(
          {
            error: `Change request #${cr.number} held an agent's config change, which was deleted when it closed. The agent makes the change again.`,
            code: 'CR_HELD_REOPEN_REFUSED',
          },
          409,
        );
      }

      // Bind the write to the resolved row's canonical id (see the merge route).
      const reopened = await reopenChangeRequest(cr.crId);
      if (!reopened.applied) {
        const now = await getCrById(cr.crId, projectId);
        return c.json({ error: `Cannot reopen a ${now?.status ?? cr.status} change request` }, 409);
      }
      const row = reopened.row;
      return c.json(serializeChangeRequest(row, null, await viewHeldRecordHides(loaded.actor, loaded.row)));
    },
  );
}
