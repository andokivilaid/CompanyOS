/**
 * Pasted text that is Markdown: the doc pastes it as blocks (headings, lists,
 * tables, code), not as the raw `## Title` text. A copy from a code editor or
 * a chat often carries both a plain-text and an HTML copy; the HTML copy only
 * wins when it already holds the structure (headings, lists, a table, code).
 */

/** A line that only Markdown starts this way: a heading, a list item, a quote, a fence, a table row. */
const BLOCK_LINE = /^ {0,3}(#{1,6}[ \t]+\S|[-*+][ \t]+\S|\d{1,9}[.)][ \t]+\S|>[ \t]?\S|```|~~~|\|.*\|[ \t]*$|[-*_]{3,}[ \t]*$)/m;
/** Inline marks that only Markdown writes: `**bold**`, `[text](url)`, `` `code` ``. */
const INLINE = /\*\*[^*\n]+\*\*|\[[^\]\n]+\]\([^)\s]+\)|`[^`\n]+`/;
/** HTML that already carries the structure: nothing to gain from the plain-text copy. */
const STRUCTURED_HTML = /<(h[1-6]|ul|ol|li|table|pre|blockquote)\b/i;

export function pasteAsMarkdown(text: string, html: string): boolean {
  if (!text.trim() || STRUCTURED_HTML.test(html)) return false;
  // One line of prose with a `**` in it is still prose unless it is a block line.
  return BLOCK_LINE.test(text) || (text.includes('\n') && INLINE.test(text));
}
