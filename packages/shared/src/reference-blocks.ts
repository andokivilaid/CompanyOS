import { referenceHeaders, removeSpans, selfClosingTags } from './tag-blocks';

/**
 * The blocks a composer appends to a message for its `@` mentions: a
 * `Referenced <noun> (…):` header, then one self-closing tag per mention. They
 * are for the agent. The person typed `@name`, which stays in the text.
 */
const REFERENCE_BLOCKS = [
  ['project_ref', 'projects'],
  ['file_ref', 'files'],
  ['drive_ref', 'Drive files'],
  ['agent_ref', 'agents'],
  ['session_ref', 'sessions'],
] as const;

/** A person's message without its reference blocks: what a chat, a quote or a preview shows. A text with none is unchanged. */
export function stripReferenceBlocks(text: string): string {
  let out = text;
  for (const [tag, noun] of REFERENCE_BLOCKS) {
    const tags = selfClosingTags(out, tag);
    // A header with no tag is something a person typed.
    if (tags.length === 0) continue;
    out = removeSpans(out, tags);
    out = removeSpans(out, referenceHeaders(out, noun));
  }
  return out === text ? text : out.trim();
}
