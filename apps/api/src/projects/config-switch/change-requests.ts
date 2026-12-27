/**
 * The open change requests of a workspace that leaves git. Each is a branch
 * of the repository, and its merge would land where nobody reads: the merge
 * refuses it (409 `served_from_config_volume`, or `default_branch_not_read`),
 * and until a person tries, nothing says so. So the switch writes it into the
 * description of each one, where the web app, the phone and the CLI show it.
 * None is closed. Turning the flag off takes the text out again.
 *
 * A held change (`head_ref` `held:…`) is the config volume's own, and merges.
 */
import { failureText } from '../../shared/error-cause';
import { changeRequests } from '@kortix/db';
import { and, eq, like, not, sql } from 'drizzle-orm';
import { logger } from '../../lib/logger';
import { db } from '../../shared/db';
import { HELD_HEAD_REF_PREFIX } from '../change-requests';

const NOTE_KEY = 'config_switch_note';
const NOTE = `

---

**This workspace now keeps its files in Kortix, not in the repository.** This change request is a branch of the repository, so it cannot be merged as it is. Nothing of it is lost: the branch still holds the change. To keep it, ask an agent to make the same change again in Kortix, then close this request. If GitHub sync is on, a request that changes no config can still be merged.
`;

const ofBranches = (projectId: string) => and(eq(changeRequests.projectId, projectId), eq(changeRequests.status, 'open'), not(like(changeRequests.headRef, `${HELD_HEAD_REF_PREFIX}%`)));

export const openChangeRequests = (projectId: string): Promise<number> => db.$count(changeRequests, ofBranches(projectId));

/** Say it on each open one, once. Never throws: the switch happened. */
export async function noteOpenChangeRequests(projectId: string): Promise<void> {
  try {
    const noted = await db
      .update(changeRequests)
      .set({ description: sql`${changeRequests.description} || ${NOTE}::text`, metadata: sql`coalesce(${changeRequests.metadata}, '{}'::jsonb) || jsonb_build_object(${NOTE_KEY}::text, ${NOTE}::text)` })
      .where(and(ofBranches(projectId), sql`(${changeRequests.metadata} -> ${NOTE_KEY}::text) is null`))
      .returning({ id: changeRequests.crId });
    if (noted.length) logger.info(`[config-switch] project ${projectId}: ${noted.length} open change request(s) say that they cannot be merged as they are`);
  } catch (err) {
    logger.error(`[config-switch] project ${projectId}: its open change requests do not say that they cannot be merged`, { error: failureText(err) });
  }
}

/** Git serves again: every request merges as before. Never throws. */
export async function clearChangeRequestNotes(projectId: string): Promise<void> {
  try {
    await db
      .update(changeRequests)
      .set({ description: sql`replace(${changeRequests.description}, ${changeRequests.metadata} ->> ${NOTE_KEY}::text, '')`, metadata: sql`${changeRequests.metadata} - ${NOTE_KEY}::text` })
      .where(and(eq(changeRequests.projectId, projectId), sql`(${changeRequests.metadata} -> ${NOTE_KEY}::text) is not null`));
  } catch (err) {
    logger.error(`[config-switch] project ${projectId}: change requests still say that they cannot be merged`, { error: failureText(err) });
  }
}
