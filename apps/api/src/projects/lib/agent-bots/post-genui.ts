/**
 * Generative UI in an agent's post (`kortix board post`). A post is an outcome
 * line, then at most what shows it: files, artifacts, or ```openui blocks in
 * the text (`@kortix/sdk/genui`; web and mobile draw them). The renderer drops
 * the parts of a block it cannot read without a word, so a block that does not
 * render as written is refused here, and the agent reads why and posts again.
 */
import { parseGenui, separateGenuiClosers, splitGenui } from '@kortix/sdk/genui';

/** The issues one refusal names: enough to fix a block, short enough to read. */
const ISSUES_MAX = 5;
/** A fence inside a list item or a quote: clients draw it, and {@link splitGenui} reads only top-level ones. */
const NESTED_BLOCK = /^[ \t]*(?:>|[-*+]|\d{1,9}[.)])[ \t>]*(?:`{3,}|~{3,})[ \t]*openui/im;

/** Why the ```openui blocks of `text` cannot be posted, as one line the agent can act on; null: they can. Pure. */
export function genuiPostProblem(text: string): string | null {
  if (!/openui/i.test(text)) return null;
  if (NESTED_BLOCK.test(text)) return 'Put the ```openui block at the top level of the message, not inside a list or a quote.';
  const segments = splitGenui(separateGenuiClosers(text));
  const blocks = segments.filter((segment) => segment.kind === 'genui');
  if (blocks.length === 0) return null;
  if (!segments.some((segment) => segment.kind === 'markdown' && segment.text.trim())) {
    return 'Start the message with one line that says the outcome, then the ```openui block.';
  }
  for (const [index, block] of blocks.entries()) {
    const name = blocks.length > 1 ? `openui block ${index + 1}` : 'The openui block';
    if (!block.closed) return `${name} is not closed: put \`\`\` on its own line after the last statement.`;
    const { root, issues, pending } = parseGenui(block.code, block.version);
    const problems = [...new Set([...issues.map((issue) => issue.message), ...pending.map((id) => `${id} is used but never defined`)])];
    if (root && problems.length === 0) continue;
    return `${name} does not show as written: ${problems.slice(0, ISSUES_MAX).join('; ') || 'it has no root'}. Fix it (syntax: the kortix-genui skill) and post again.`;
  }
  return null;
}
