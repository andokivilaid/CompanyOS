/**
 * The compiled config one session's box carries: the one helper of the box
 * env build, the hot push after a save, and the reload's etag (Drive-style
 * Access Plan A5.1, gap G1).
 *
 * Not view mode (`path_access` off for the workspace, or the workspace not
 * seeded: read from the project row's metadata with no query): the compile
 * of today. A session without repository access gets its agent's own
 * compile, any other session the whole project's.
 *
 * View mode, with the config volume serving the workspace: the compile of
 * the session's view (`viewSessionGovernance`), byte for byte the one its
 * release carries, so the etag the reload compares and the release's agree.
 */
import { projectSessions } from '@kortix/db';
import { isMyKortixAgentName } from '@kortix/shared';
import { eq } from 'drizzle-orm';
import { viewModeOn } from '../../config-releases/view-mode';
import { db } from '../../shared/db';
import type { GitBackedProject } from '../git/types';
import { RUNTIME_BUILTIN_AGENT_NAMES } from '../agents/grants';
import { CompileAgentConfigError, EMPTY_GOVERNANCE, resolveCompiledAgentConfigForSession, resolveSelectedAgentConfigForSession } from './compile-agent-config';
import { buildMyKortixConfig } from './my-kortix-agent';

type CompileRead = NonNullable<Parameters<typeof resolveCompiledAgentConfigForSession>[2]>;

export interface GovernedSession {
  /** Read only for the view of a workspace that declares no agents: its owner's. */
  sessionId: string | null;
  /**
   * The agent the caller compiles for when the session has no repository
   * access: the env build's `agent_name ?? 'default'`, the push's and the
   * reload's `agent_name || null` (null: the whole project's compile).
   */
  agentName: string | null;
  repositoryAccess: boolean;
}

/** `project_sessions.created_by` of `sessionId`. */
async function sessionOwner(sessionId: string | null): Promise<string | null> {
  if (!sessionId) return null;
  const [row] = await db.select({ createdBy: projectSessions.createdBy }).from(projectSessions).where(eq(projectSessions.sessionId, sessionId)).limit(1);
  return row?.createdBy ?? null;
}

/**
 * The compiled config the box of `session` carries, compiled at `ref`.
 *
 * An agent the manifest no longer runs (not declared, disabled, or off)
 * compiles to the no-agent config, the one its config release serves
 * (`orphaned` in config-releases/session-agent.ts). The session's grant is
 * then deny-all (`grantFromLoadedAgents`), so the box boots with no agent
 * access instead of failing the start.
 *
 * A runtime built-in (`compaction`, …) is never dropped: its config release
 * keeps it (`resolveSessionReleaseAgent` answers `declared`) and compiles it,
 * so its compile failure fails the box build too, as the release does.
 */
export async function sessionGovernance(
  project: GitBackedProject & { metadata?: unknown },
  session: GovernedSession,
  ref: string | null | undefined,
  read: CompileRead = {},
): Promise<string | null> {
  return compileSessionGovernance(project, session, ref, read).catch((error: unknown) => {
    if (
      error instanceof CompileAgentConfigError &&
      error.agent !== undefined &&
      error.agent === session.agentName &&
      !RUNTIME_BUILTIN_AGENT_NAMES.has(error.agent)
    ) {
      return EMPTY_GOVERNANCE;
    }
    throw error;
  });
}

async function compileSessionGovernance(
  project: GitBackedProject & { metadata?: unknown },
  session: GovernedSession,
  ref: string | null | undefined,
  read: CompileRead = {},
): Promise<string | null> {
  // My Kortix is the platform's agent: no manifest declares it, so it never
  // compiles from one. Its config is the `mykortix` release variant's.
  if (isMyKortixAgentName(session.agentName)) return buildMyKortixConfig();
  if (viewModeOn(project)) {
    // Loaded on use: the config release modules reach back into projects/ (the cycle desired.ts names).
    const { viewSessionGovernance } = await import('../../config-releases/view-governance');
    const own = await viewSessionGovernance(project, { agentName: session.agentName, owner: () => sessionOwner(session.sessionId) }, ref, read);
    if (own !== undefined) return own;
  }
  return !session.repositoryAccess && session.agentName !== null
    ? resolveSelectedAgentConfigForSession(project, session.agentName, ref, read)
    : resolveCompiledAgentConfigForSession(project, ref, read);
}
