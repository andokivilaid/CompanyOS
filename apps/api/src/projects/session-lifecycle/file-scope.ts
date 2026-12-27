/**
 * Which of its person's own files a new session sees (Drive-style Access Plan
 * A5.5, decision AD25), decided once for every creator: `createSession` runs
 * this first, so the sessions route, goals, triggers and reminders, chat
 * channels, Bots, chat posts, build fixes, evals and the workspace-cache build
 * get one rule. A queued create stores the answer in its payload, so the drain
 * creates what was decided here.
 *
 * `drives/own-file-defaults.ts` `resolveSessionFileScope` decides:
 *
 * - a session started from inside another sees at most that session's part:
 *   its parent (`callerSessionId`), the session that asked for it without
 *   becoming its parent (`fileScopeFromSessionId`), the session the request's
 *   own credential is bound to, and the session that emitted the event that
 *   caused it (`fileScopeCauseEventId`), all at once (`fileScopeCallers`);
 * - else the create's `file_scope`, else the person's saved default for the
 *   agent, else the whole folder;
 * - a session of one goal also keeps that goal's folder
 *   (`fileScopeGoalFolder`, drives/own-files.ts `withGoalFolder`).
 *
 * `path_access` off and no `file_scope` in the body: the command comes back
 * unchanged and nothing is read, so the create runs the SQL it ran before.
 */

import { FILE_SCOPE_MAX_PATHS, SessionCreateInputSchema } from '@kortix/api-contract';
import { type FileScopeCallers, resolveSessionFileScope } from '../../drives/own-file-defaults';
import { FILE_SCOPE_METADATA_KEY, goalScopeFolder } from '../../drives/own-files';
import { resolveFeatureFlag } from '../../feature-flags/registry';
import { requestCredentialSessionId } from '../../lib/request-context';
import { normalizeString } from '../lib/serializers';
import type { SessionCreateError } from '../lib/session-create';
import type { CreateSessionCommand } from './types';

export async function scopeCreateSessionCommand(
  command: CreateSessionCommand,
): Promise<{ command: CreateSessionCommand } | { error: SessionCreateError }> {
  const pathAccess = resolveFeatureFlag(command.project.metadata, 'path_access');
  const { file_scope: requested, ...body } = command.body;
  if (!pathAccess && requested === undefined) return { command };
  const parsed = SessionCreateInputSchema.shape.file_scope.safeParse(requested);
  if (!parsed.success) {
    return { error: { status: 400, body: { error: `file_scope is a list of at most ${FILE_SCOPE_MAX_PATHS} paths in your folder, or null`, code: 'invalid_file_scope' } } };
  }
  const resolved = await resolveSessionFileScope({
    pathAccess,
    projectId: command.project.projectId,
    userId: command.userId,
    agentName: normalizeString(body.agent_name ?? body.agentName),
    requested: parsed.data,
    callers: fileScopeCallers(command),
  });
  if ('refused' in resolved) return { error: { status: resolved.refused.status, body: { error: resolved.refused.error, code: resolved.refused.code } } };
  if (!pathAccess) return { command: { ...command, body } };
  // Server-managed: whatever the creator put under the key gives way to the decision.
  const { [FILE_SCOPE_METADATA_KEY]: _given, ...metadata } = command.metadata ?? {};
  // A session of one goal keeps that goal's folder beside its picks (`withGoalFolder`).
  const goalFolder = resolved.scope ? goalScopeFolder(command.fileScopeGoalFolder) : null;
  const scope = resolved.scope && goalFolder ? { ...resolved.scope, goal_folder: goalFolder } : resolved.scope;
  return {
    command: {
      ...command,
      body,
      metadata: scope ? { ...metadata, [FILE_SCOPE_METADATA_KEY]: scope } : metadata,
    },
  };
}

/**
 * The sessions a create is cut to. The request's credential counts whatever
 * the creator names, so a creator that forgets its calling session (or names
 * none on purpose, like a trigger replay) still never widens a narrowed
 * session's reach: a session's own token can start nothing that sees more of
 * its person's files than the session. The one exception is a Bot chat
 * (`botChatId`): its owner's shared session, never cut by whoever opened it
 * (PR7f decision Q2).
 */
function fileScopeCallers(command: CreateSessionCommand): FileScopeCallers {
  const named = [command.callerSessionId, command.fileScopeFromSessionId].filter((id): id is string => !!id);
  return {
    named,
    credential: command.botChatId ? null : requestCredentialSessionId(),
    causeEventId: command.fileScopeCauseEventId ?? null,
  };
}
