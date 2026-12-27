/**
 * The world of the own-files flows (DRIVE-11, DRIVE-30..33): a workspace whose
 * config is served from the config volume, a plain member allowed to run the
 * agent `worker`, and private sessions of that member bound to a credential
 * the way a sandbox holds its token. The local profile has no sandbox, so a
 * session is a row plus a session-bound credential, never a create.
 * Every fixture is synthetic.
 */
import { randomUUID } from 'node:crypto';
import { waitForStatus } from '../core/poll';
import type { FlowContext } from '../core/types';
import { type AgentPrincipalsWorld, openWorld } from './agent-principals';
import { asPlatformAdmin } from './enterprise-access';
import { setFeatureAsOperator } from './feature-flags';
import { lockProjectFirst } from './token-binding-lock';

export const OWN_FILES_AGENT = 'worker';

/** A split config: the root imports `agents/`; the agent `worker` in its own file. */
export const OWN_FILES_SPLIT: Record<string, string> = {
  'kortix.yaml': ['project:', '  name: example-org-own-files', `default_agent: ${OWN_FILES_AGENT}`, 'imports:', '  - agents/', ''].join('\n'),
  [`agents/${OWN_FILES_AGENT}.yaml`]: ['agents:', `  ${OWN_FILES_AGENT}:`, '    description: The sessions agent.', '    tools: "*"', '    kortix_permissions: [project.read, project.file.read]', ''].join('\n'),
};

export const check = (ok: boolean, what: string, got: unknown) => {
  if (!ok) throw new Error(`${what}; got ${typeof got === 'string' ? got : JSON.stringify(got)}`);
};

/** The workspace with its config (`opts.files`, default the split config) served from the config volume; `path_access` off. */
export async function ownFilesWorld(ctx: FlowContext, opts: { files?: Record<string, string> } = {}) {
  const { team, project, world } = await openWorld(ctx);
  const member = await team.addMember('member');
  await team.grantProjectRole(project.id, member.userId!, 'member');
  await world.commitToMain(opts.files ?? OWN_FILES_SPLIT, 'ke2e: a split config for own files');
  (await asPlatformAdmin(ctx).post('/v1/admin/api/projects/:id/config-volume/import', undefined, { params: { id: project.id } }))
    .status(200)
    .body()
    .has('$.status', 'imported');
  // Drive-style access held back (an operator's rollback): config_volume on alone would switch it too (the fold, A8.5).
  await setFeatureAsOperator(ctx, project.id, 'path_access', false);
  await setFeatureAsOperator(ctx, project.id, 'config_volume', true);
  await world.grantRun(OWN_FILES_AGENT, member);
  // Each API process caches membership and IAM policies for up to 15 s.
  await waitForStatus(() => ctx.client.as(member).get('/v1/drives', { query: { projectId: project.id } }), 200);
  return { team, project, world, member };
}

/**
 * A private running session `userId` started, with a live sandbox row and a
 * credential bound to it. `opts.agentName` names its agent (default `worker`);
 * `opts.agentGrant` is the grant the session mint writes on the token (My
 * Kortix: `{ agent: 'mykortix', permissions: 'all', … }`, no service account).
 */
export async function boundSession(
  ctx: FlowContext,
  world: AgentPrincipalsWorld,
  as: Parameters<FlowContext['client']['as']>[0],
  userId: string,
  metadata: Record<string, unknown>,
  opts: { agentName?: string; agentGrant?: Record<string, unknown> } = {},
) {
  const minted = (await ctx.client.as(as).post('/v1/accounts/tokens', { name: ctx.fixtures.name('own-files') })).status(201).json<{ token_id: string; secret_key: string }>();
  world.tokens.push(minted.token_id);
  const sessionId = randomUUID();
  world.sessions.push(sessionId);
  await world.db.query(
    `INSERT INTO kortix.project_sessions (session_id, account_id, project_id, branch_name, agent_name, status, created_by, visibility, origin, metadata)
     VALUES ($1, $2, $3, $1, $5, 'running', $4, 'private', 'user', $6::jsonb)`,
    [sessionId, world.accountId, world.projectId, userId, opts.agentName ?? OWN_FILES_AGENT, JSON.stringify(metadata)],
  );
  await world.db.query(
    `INSERT INTO kortix.session_sandboxes (sandbox_id, session_id, account_id, project_id, status) VALUES ($1::uuid, $1, $2, $3, 'active')`,
    [sessionId, world.accountId, world.projectId],
  );
  await world.db.query(
    lockProjectFirst('UPDATE kortix.account_tokens SET account_id = $2, project_id = $3, session_id = $4, agent_grant = $5::jsonb WHERE token_id = $1'),
    [minted.token_id, world.accountId, world.projectId, sessionId, opts.agentGrant ? JSON.stringify(opts.agentGrant) : null],
  );
  return { client: ctx.client.withBearer(minted.secret_key, 'MEMBER_SESSION'), sessionId };
}

/** A save of `text` at `path` in Files through `client`. */
export function putFile(client: ReturnType<FlowContext['client']['as']>, driveId: string, path: string, text = '# synthetic\n') {
  return client.put('/v1/drives/:driveId/files/content', text, {
    params: { driveId },
    query: { path },
    headers: { 'content-type': 'application/octet-stream' },
    raw: true,
  });
}
