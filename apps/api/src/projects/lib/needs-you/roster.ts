/** The project's Bots and default agent, as Needs you and Review name agents. */
import { logger } from '../../../lib/logger';
import { loadProjectAgents } from '../../agents';
import { withStaleMirrorReads } from '../../git/mirror';
import type { ProjectRow } from '../serializers';
import { type AgentRoster, rosterOf } from './attribution';

/**
 * An unreadable config reads as no Bots: items keep their agent, without a Bot.
 * It names agents and decides no access, so it reads the warm mirror as a page view does
 * (`allowStaleMirrorReads`) and does not hold a polled list for a fetch.
 */
export async function rosterFor(project: ProjectRow): Promise<AgentRoster> {
  const metadata = project.metadata && typeof project.metadata === 'object' ? (project.metadata as Record<string, unknown>) : {};
  try {
    return rosterOf(await withStaleMirrorReads(() => loadProjectAgents(project, { memoByCommit: true })), metadata.default_agent);
  } catch (error) {
    logger.warn('[needs-you] the agent config could not be read; no item is attributed to a Bot', {
      projectId: project.projectId,
      error: error instanceof Error ? error.message : String(error),
    });
    return rosterOf(null, metadata.default_agent);
  }
}
