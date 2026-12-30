import { Marked } from 'marked';

const escapeHtml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Only addresses that work outside the app stay links. */
const OUTSIDE = /^(https?:|mailto:)/i;

const parser = new Marked({
  renderer: {
    // A reply's own HTML is words, never markup.
    html: ({ text }) => escapeHtml(text),
    link({ href, tokens }) {
      const words = this.parser.parseInline(tokens);
      return OUTSIDE.test(href) ? `<a href="${escapeHtml(href)}">${words}</a>` : words;
    },
    image: ({ text }) => escapeHtml(text),
  },
});

/** A reply as HTML for the clipboard: a document or an email keeps its headings, lists, tables and links. Pure. */
export function replyHtml(markdown: string): string {
  return parser.parse(markdown, { async: false });
}
