import { reviewItems } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { logger } from '../lib/logger';
import { resolveFeatureFlag } from '../feature-flags/registry';
import { filterSessionRecipients, loadSessionAccessRows } from '../notifications/access';
import { deliver, type DeliverInput } from '../notifications/notifier';
import { WORK_DEDUPE_PREFIX } from '../notifications/push-payload';
import { errorMessage } from '../shared/error-message';
import { db } from '../shared/db';
import { loadProjectRow } from './lib/project-access';
import { heldByPerson, type ReviewWork } from './review-work';

/**
 * Tell the reviewer that an output waits for their decision (flag
 * `review_outcome`): once per version and per handoff, however often this
 * runs. Reads the review again, so an agent's answer that arrived meanwhile
 * decides what is said. Returns the people told. Never throws: the review is saved.
 */
export async function tellReviewer(
  reviewItemId: string,
  send: (input: DeliverInput) => Promise<unknown> = deliver,
): Promise<string[]> {
  try {
    const [row] = await db.select().from(reviewItems).where(eq(reviewItems.reviewItemId, reviewItemId));
    const work = row?.metadata?.work as ReviewWork | undefined;
    if (!row || !work || row.status !== 'needs_you' || !row.originSessionId) return [];
    const project = await loadProjectRow(row.projectId);
    if (!project || !resolveFeatureFlag(project.metadata, 'review_outcome')) return [];
    const session = (await loadSessionAccessRows([row.originSessionId])).get(row.originSessionId);
    if (!session) return [];
    const recipients = await filterSessionRecipients(session, [work.reviewer_id]);
    if (!recipients.length) return [];
    // Each handoff asks again; a note or a repeat of this pass does not.
    const handoffs = work.events.filter((event) => ['assign_agent', 'reassign', 'escalate'].includes(event.kind)).length;
    const body = heldByPerson(work) && work.events.at(-1)?.kind === 'escalate'
      ? 'The checking agent needs you to decide'
      : `Version ${work.revision} is ready for your review`;
    await send({
      kind: 'permission',
      accountId: row.accountId,
      projectId: row.projectId,
      sessionId: row.originSessionId,
      title: row.title,
      body,
      pushBody: body,
      dedupeKey: `${WORK_DEDUPE_PREFIX}${row.reviewItemId}:${work.revision}:${handoffs}:${work.reviewer_id}`,
      recipients,
    });
    return recipients;
  } catch (error) {
    logger.warn('[review] the reviewer was not told', { review_item_id: reviewItemId, error: errorMessage(error) });
    return [];
  }
}
