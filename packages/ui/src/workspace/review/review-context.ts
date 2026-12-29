import type { ReviewItem } from './types';

/**
 * What the person has on screen, for the agent only (the chat hides the block).
 * A change it makes comes back as the next version of the same review.
 */
export function reviewContext(item: ReviewItem): string {
  const work = item.kind === 'output' ? item.detail.work : undefined;
  // `<` is escaped: a title cannot end the block early.
  const fields = JSON.stringify({ review_item_id: item.id, title: item.title, revision: work?.revision }).replace(/</g, '\\u003c');
  const open = item.status === 'needs_you' || item.status === 'waiting';
  return [
    '<kortix_system type="session-context" source="kortix-review">',
    'The person wrote this message while looking at this submitted work in Review. It is a message, not a review decision: it approves nothing.',
    fields,
    ...(work && open
      ? [`If it asks for a change, return the revised files to this review: submit with review_item_id ${item.id} and expected_revision ${work.revision}.`]
      : []),
    '</kortix_system>',
  ].join('\n');
}

/** What the chat beside `item` needs of it. */
export const chatAbout = (item: ReviewItem) => ({ agent: item.agent, about: reviewContext(item) });
