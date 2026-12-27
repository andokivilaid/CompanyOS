/**
 * A session's repository access follows its agent's CURRENT grant.
 *
 * `project_sessions.metadata.repository_access` says whether a session may use
 * the repository: the Git proxy, the repository routes (`kortix cr`, files,
 * commits), the full config release and the project image. Session create
 * decides it (`repositoryAccessFor`): the agent's grant must allow
 * `project.gitops.read`, and the person who launched the session must hold
 * `project.file.read`. A service account is governed by its own grant alone.
 *
 * Until 2026-11-30 nothing decided it again. A long-lived session (a pinned
 * trigger session, a session that runs for days) kept the value of its create
 * day: a kortix.yaml merge that granted the agent the repository never reached
 * it, so it could not push its commits or open a change request, and no
 * restart helped. The reverse held too: a revoked grant left the session's
 * box served the full config release until it was replaced.
 *
 * Now the same rule runs again, against the default branch's kortix.yaml of
 * the moment, at these points:
 *
 *   - a repository gate that refuses (`sessionRepositoryAccessNow`): a session
 *     whose stored value is `false` is asked again before the refusal, so a
 *     merged grant works on the session's next push or `kortix cr`;
 *   - the daemon's config-release request (box boot, reload, convergence after
 *     a base move): both directions, so the release it is served matches;
 *   - a new box for an existing session (wake onto a new box, restart onto a
 *     new box): both directions, before the box env and image are chosen.
 *
 * It never widens on doubt: a manifest that cannot be read keeps the stored
 * value, and every repository route and the Git proxy still authorize the
 * session's actor (its owner's role ∩ its agent's grant) on every call.
 *
 * In view mode (`path_access` on, the workspace seeded, its config volume
 * serving it; Drive-style Access Plan A5.1) a session never gets the
 * repository: owner decision M1 (A4.5, replaces OQ3 / AD33). The clone holds
 * every agent, prompt and config file, so it would bypass every view; the
 * session's box holds its view, and git is for workspace owners and admins
 * (workspace-git-access.ts). View mode is decided in full
 * ({@link repositoryAccessDecidedByView}): outside it no query. A session
 * created before the flip holds a stored `true` (a legacy row holds no key,
 * which reads as `true`), so a repository gate decides every stored `true`
 * again against view mode: from the project row the route already read
 * (`project`), else from the row it loads. The Git proxy refuses every
 * session in view mode on its own (projects/lib/git.ts).
 */
import { projectSessions } from '@kortix/db';
import { and, eq, sql } from 'drizzle-orm';
import { logger } from '../../lib/logger';
import { isServiceAccountActive } from '../../repositories/service-accounts';
import { db } from '../../shared/db';
import { errorMessage } from '../../shared/error-message';
import { viewModeOn, viewModePossible } from '../../config-releases/view-mode';
// Types only: the agents module loads the manifest stack, and the session
// lifecycle modules that import this one must not pull it in at load time.
import type { LoadedAgents } from '../agents';
import { launcherMayReadRepository } from './launcher-repository-access';
import { loadGitProjectRow } from './project-git-row';
import { repositoryAccessFromSessionMetadata } from './session-sandbox-metadata';

/** `DEFAULT_AGENT_SENTINEL` (projects/agents/grants.ts): a session row with no agent name. */
const DEFAULT_AGENT = 'default';

/** Who launched the session, for the launcher half of the rule. */
export type RepositoryLauncher = { kind: 'service_account' } | { kind: 'person'; userId: string | null };

/**
 * THE rule, at create and at every refresh: the agent's grant allows
 * `project.gitops.read`, and the launcher is a service account or a person who
 * may read the files. In view mode: never (M1).
 */
export async function repositoryAccessFor(
  input: {
    agentName: string;
    loadedAgents: LoadedAgents;
    launcher: RepositoryLauncher;
    accountId: string;
    projectId: string;
    /** The project row: its `metadata` decides view mode (M1). Absent: the rule as with the flag off. */
    project?: ViewedProject;
  },
  deps: { launcherMayRead: typeof launcherMayReadRepository } = { launcherMayRead: launcherMayReadRepository },
): Promise<boolean> {
  // M1: in view mode no session gets the repository. Off or unseeded: no query.
  if (input.project && (await repositoryAccessDecidedByView(input.project))) return false;
  const { agentGrantAllowsRepository } = await import('../agents');
  if (!agentGrantAllowsRepository(input.agentName, input.loadedAgents)) return false;
  if (input.launcher.kind === 'person') {
    if (!input.launcher.userId) return false;
    if (!(await deps.launcherMayRead(input.launcher.userId, input.accountId, input.projectId))) return false;
  }
  return true;
}

/**
 * View mode, decided in full: `path_access` on, the workspace seeded, and its
 * config volume serving it (`viewVersion`, config-releases/view.ts). A
 * workspace whose volume no longer serves it keeps today's rule. Off or
 * unseeded: no query.
 */
export async function repositoryAccessDecidedByView(project: ViewedProject): Promise<boolean> {
  if (!viewModeOn(project)) return false;
  // Loaded on use: the config release modules must not load with the session lifecycle modules.
  const view = await import('../../config-releases/view');
  return (await view.viewVersion(project)) !== null;
}

/** The project fields the view reads. */
export interface ViewedProject {
  projectId: string;
  manifestPath?: string | null;
  metadata?: unknown;
}

export interface SessionRepositoryAccessRow {
  sessionId: string;
  projectId: string;
  accountId: string;
  agentName: string | null;
  createdBy: string | null;
  metadata: unknown;
}

export interface RefreshRepositoryAccessDeps {
  /** The agents, and the project row they were read for (`project`: its `metadata` decides view mode, M1). */
  loadAgents: (projectId: string) => Promise<(LoadedAgents & { project?: ViewedProject }) | null>;
  /** The project row, for a repository gate whose caller has none (a stored `true` is decided against view mode). Default: one row read. */
  loadProject?: (projectId: string) => Promise<ViewedProject | null>;
  isServiceAccount: (accountId: string, userId: string) => Promise<boolean>;
  launcherMayRead: typeof launcherMayReadRepository;
  /**
   * Store the decided value; `projectId` is the session's project. `byView`:
   * set ({@link REPOSITORY_ACCESS_BY_VIEW}) or clear the view-mode marker;
   * absent, leave it.
   */
  persist: (sessionId: string, access: boolean, projectId: string, byView?: boolean) => Promise<void>;
}

/**
 * The agents of the project's current manifest. `maxListPages` (a request's
 * gate): a compile of a config volume head that has no stored compile lists
 * each folder in at most that many pages, and past them the read fails, so
 * the stored value stands.
 */
async function loadAgentsForProject(projectId: string, maxListPages?: number): Promise<(LoadedAgents & { project: ViewedProject }) | null> {
  const project = await loadGitProjectRow(projectId);
  if (!project?.defaultBranch) return null;
  const { loadProjectAgents } = await import('../agents');
  // The read session create makes: the default branch, no `ls-remote` when the
  // tip was proven inside the refresh interval, and a read error rethrown.
  const loaded = await loadProjectAgents(
    {
      projectId,
      repoUrl: project.repoUrl ?? '',
      defaultBranch: project.defaultBranch,
      manifestPath: project.manifestPath ?? 'kortix.yaml',
      gitAuthToken: null,
      metadata: project.metadata,
    },
    { forceRefresh: 'tip-proof', rethrowReadErrors: true, ...(maxListPages !== undefined ? { maxListPages } : {}) },
  );
  // A copy: the loaded agents may be a shared memo entry.
  return { ...loaded, project: { projectId, manifestPath: project.manifestPath, metadata: project.metadata } };
}

/** The gate's read: the head compile a request may start is bounded as every compile on a request path (`CONFIG_LIST_MAX_PAGES` pages a listing, `CONFIG_COMPILE_MAX_LIST_PAGES` in all, `CONFIG_COMPILE_MAX_READ_BYTES` of files). */
async function loadAgentsAtGate(projectId: string): Promise<LoadedAgents | null> {
  const { CONFIG_LIST_MAX_PAGES } = await import('../config-volume');
  return loadAgentsForProject(projectId, CONFIG_LIST_MAX_PAGES);
}

/**
 * The session metadata key that marks repository access decided in view
 * mode: a refusal names its reason (M1, `git_needs_manage`). Session create
 * sets it in view mode, and every refresh sets or clears it with the
 * decision. A gate does not trust its absence: a session from before the
 * flip holds none.
 */
export const REPOSITORY_ACCESS_BY_VIEW = 'repository_access_view';

function decidedByView(metadata: unknown): boolean {
  return !!metadata && typeof metadata === 'object' && (metadata as Record<string, unknown>)[REPOSITORY_ACCESS_BY_VIEW] === true;
}

async function loadViewedProject(projectId: string): Promise<ViewedProject | null> {
  const project = await loadGitProjectRow(projectId);
  return project ? { projectId, manifestPath: project.manifestPath, metadata: project.metadata } : null;
}

/** One statement: a concurrent metadata write keeps every other key. */
async function persistRepositoryAccess(sessionId: string, access: boolean, projectId: string, byView?: boolean): Promise<void> {
  const patch = { repository_access: access, workspace_mode: access ? 'branch' : 'runtime', ...(byView === undefined ? {} : { [REPOSITORY_ACCESS_BY_VIEW]: byView }) };
  await db
    .update(projectSessions)
    .set({ metadata: sql`coalesce(${projectSessions.metadata}, '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb` })
    .where(eq(projectSessions.sessionId, sessionId));
  followRepositoryAccessLater(sessionId, projectId);
}

// replica-local: the mount follows this process started; tests await them (repositoryAccessFollowsSettled).
const following = new Set<Promise<void>>();

/**
 * The project folder mount follows repository access (drives/project-folder.ts),
 * after the answer: the caller never waits for a box. Loaded here: the drive
 * service must not load with the session lifecycle modules.
 */
function followRepositoryAccessLater(sessionId: string, projectId: string): void {
  const follow = import('../../drives/service')
    .then(({ followRepositoryAccess }) => followRepositoryAccess(sessionId, projectId))
    .catch((error: unknown) => {
      logger.warn('[session-repository-access] the project folder mount did not follow the change; the session\'s next mount pass brings it in line', {
        session_id: sessionId,
        error: errorMessage(error),
      });
    })
    .finally(() => following.delete(follow));
  following.add(follow);
}

/** Resolves when every project folder follow this process started has finished. */
export async function repositoryAccessFollowsSettled(): Promise<void> {
  await Promise.all([...following]);
}

const defaultDeps: RefreshRepositoryAccessDeps = {
  loadAgents: loadAgentsForProject,
  isServiceAccount: isServiceAccountActive,
  launcherMayRead: launcherMayReadRepository,
  persist: persistRepositoryAccess,
};

/** {@link defaultDeps} for a request's gate ({@link sessionRepositoryAccessNow}): its head read is bounded by pages ({@link loadAgentsAtGate}). */
const gateDeps: RefreshRepositoryAccessDeps = { ...defaultDeps, loadAgents: loadAgentsAtGate };

/**
 * Decide the session's repository access from the current kortix.yaml and
 * store it when it changed. Returns the value the caller must use now.
 *
 * `only: 'grant'` asks only to turn access on (a refusing gate); a stored
 * `true` is then returned as is, but in view mode: a session created before
 * the flip holds a stored `true` (a legacy row with no key too), and in view
 * mode no session gets the repository (M1), so the gate decides it again,
 * with no roster read. View mode is decided in full
 * ({@link repositoryAccessDecidedByView}) on `project`, the project row the
 * caller read: its flags decide with no query, and only a seeded workspace
 * with `path_access` on reads its volume head. A gate with no row loads it
 * (one read), unless no project of this platform can be in view mode
 * (`viewModePossible`). Outside view mode (the flag off, the workspace
 * unseeded, its volume no longer serving) a stored `true` stands, marker or
 * not.
 *
 * `project` also lets a refresh of both directions (a new box, the daemon's
 * config request) decide view mode first: in view mode it answers `false`
 * with no roster read, so no missing default branch or failed compile keeps
 * a stored `true`.
 *
 * A failed read decides nothing: the stored value stands. A view mode that
 * cannot be told (the row or the volume head read failed) fails closed
 * instead: `false` for this request, nothing stored.
 */
export async function refreshSessionRepositoryAccess(
  session: SessionRepositoryAccessRow,
  opts: { only?: 'grant'; project?: ViewedProject } = {},
  deps: RefreshRepositoryAccessDeps = defaultDeps,
): Promise<boolean> {
  return (await refreshSessionRepositoryVerdict(session, opts, deps)).access;
}

/** {@link refreshSessionRepositoryAccess}'s answer, and whether view mode decided it (M1): a refusal names its reason. */
export interface SessionRepositoryVerdict {
  access: boolean;
  /** View mode decided `access` (the session's marker, {@link REPOSITORY_ACCESS_BY_VIEW}, as stored after this call). */
  byView: boolean;
  /**
   * This call read that the workspace is in view mode now (M1 decided `access: false`), not a marker it kept. A
   * config request at the config volume head is then decided by the session's level (http-project-access.ts
   * `ConfigVolumeRequest`). False when view mode could not be told: the refusal stands.
   */
  viewMode: boolean;
}

/** {@link refreshSessionRepositoryAccess} with the reason of its answer ({@link SessionRepositoryVerdict}): the same reads and writes. */
export async function refreshSessionRepositoryVerdict(
  session: SessionRepositoryAccessRow,
  opts: { only?: 'grant'; project?: ViewedProject } = {},
  deps: RefreshRepositoryAccessDeps = defaultDeps,
): Promise<SessionRepositoryVerdict> {
  const stored = repositoryAccessFromSessionMetadata(session.metadata);
  const storedByView = decidedByView(session.metadata);
  const keep = (): SessionRepositoryVerdict => ({ access: stored, byView: storedByView, viewMode: false });
  const gate = opts.only === 'grant';
  // View mode first, from the caller's project row: in view mode nothing else decides (M1). A gate decides
  // every stored `true` against it, marker or not (a session from before the flip holds no marker: Strix,
  // PR5c round 3), and loads the row when the caller has none.
  let viewed = false;
  const viewKnown = !!opts.project || (gate && stored);
  if (viewKnown) {
    try {
      const project = opts.project ?? (viewModePossible() ? await (deps.loadProject ?? loadViewedProject)(session.projectId) : null);
      viewed = !!project && (await repositoryAccessDecidedByView(project));
    } catch (error) {
      // A failed project or volume head read: no access for this request, nothing stored.
      logger.warn('[session-repository-access] could not tell view mode; this request is refused, the stored value stays', {
        session_id: session.sessionId,
        project_id: session.projectId,
        error: errorMessage(error),
      });
      return { access: false, byView: true, viewMode: false };
    }
    if (gate && stored && !viewed) return { access: true, byView: storedByView, viewMode: false };
  }
  let byView = storedByView;
  let decided: boolean;
  if (viewed) {
    // M1: in view mode a session never gets the repository. Nothing to read.
    byView = true;
    decided = false;
  } else {
    try {
      const loadedAgents = await deps.loadAgents(session.projectId);
      // No default branch: no kortix.yaml to decide from. Keep what create decided.
      if (!loadedAgents) return keep();
      // Asked above from the caller's row: not in view mode.
      byView = !viewKnown && !!loadedAgents.project && (await repositoryAccessDecidedByView(loadedAgents.project));
      if (byView) {
        // M1: in view mode a session never gets the repository.
        decided = false;
      } else {
        // Trigger runs are re-owned to the agent's service account
        // (trigger-session-access.ts); that account is governed by its grant.
        const launcher: RepositoryLauncher =
          session.createdBy && (await deps.isServiceAccount(session.accountId, session.createdBy))
            ? { kind: 'service_account' }
            : { kind: 'person', userId: session.createdBy };
        // View mode is decided above: the rule with no project row.
        decided = await repositoryAccessFor(
          {
            agentName: session.agentName ?? DEFAULT_AGENT,
            loadedAgents,
            launcher,
            accountId: session.accountId,
            projectId: session.projectId,
          },
          { launcherMayRead: deps.launcherMayRead },
        );
      }
    } catch (error) {
      // Never decide on a failed read: nothing is stored.
      logger.warn('[session-repository-access] could not decide repository access; the stored value stands', {
        session_id: session.sessionId,
        project_id: session.projectId,
        error: errorMessage(error),
      });
      return keep();
    }
  }
  // `byView` was read in this call whenever it is true here: from the row (`viewed`) or from the agents' project.
  if (decided === stored && byView === storedByView) return { ...keep(), viewMode: byView };
  // The marker moves only when view mode did: outside it, the statement of today.
  await deps.persist(session.sessionId, decided, session.projectId, byView === storedByView ? undefined : byView);
  if (decided !== stored) {
    logger.info('[session-repository-access] repository access follows the current agent grant', {
      session_id: session.sessionId,
      project_id: session.projectId,
      agent: session.agentName,
      from: stored,
      to: decided,
    });
  }
  return { access: decided, byView, viewMode: byView };
}

/**
 * May this session use the repository right now? The stored value, and for a
 * stored `false` the rule asked again: a grant merged since the session started
 * takes effect at the gate that would otherwise refuse. The gate runs on a
 * request: when the config volume head has no stored compile, its compile
 * lists each folder in at most `CONFIG_LIST_MAX_PAGES` pages, all its folders
 * in at most `CONFIG_COMPILE_MAX_LIST_PAGES`, and reads at most
 * `CONFIG_COMPILE_MAX_READ_BYTES` of files; past one of them the stored value
 * stands until a full compile of the head is stored (a session start, the
 * publish after a save).
 */
export async function sessionRepositoryAccessNow(
  input: SessionRepositoryGateInput,
  deps?: RefreshRepositoryAccessDeps,
): Promise<boolean> {
  return (await sessionRepositoryVerdictNow(input, deps)).access;
}

/**
 * What a repository gate asks about: the session and its project, and the
 * project row the route already read (`project`): view mode is decided from
 * it with no read. Without it the gate loads the row for a stored `true`.
 */
export interface SessionRepositoryGateInput {
  sessionId: string;
  accountId: string;
  projectId: string;
  project?: ViewedProject;
}

/** {@link sessionRepositoryAccessNow} with the reason of its answer ({@link SessionRepositoryVerdict}): the same reads. */
export async function sessionRepositoryVerdictNow(
  input: SessionRepositoryGateInput,
  deps?: RefreshRepositoryAccessDeps,
): Promise<SessionRepositoryVerdict> {
  const [session] = await db
    .select({
      agentName: projectSessions.agentName,
      createdBy: projectSessions.createdBy,
      metadata: projectSessions.metadata,
    })
    .from(projectSessions)
    .where(
      and(
        eq(projectSessions.sessionId, input.sessionId),
        eq(projectSessions.accountId, input.accountId),
        eq(projectSessions.projectId, input.projectId),
      ),
    )
    .limit(1);
  if (!session) return { access: false, byView: false, viewMode: false };
  const { project, ...ids } = input;
  // The caller's row counts only for this project.
  const viewed = project && project.projectId === input.projectId ? { project } : {};
  return refreshSessionRepositoryVerdict({ ...ids, ...session }, { only: 'grant', ...viewed }, deps ?? gateDeps);
}
