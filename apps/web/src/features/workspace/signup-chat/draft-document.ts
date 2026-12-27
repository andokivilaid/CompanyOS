/**
 * The draft the API streams (`service.ts` `DRAFT_SYSTEM`): `# title`, a
 * numbered list of the four part names, then `## part one` and its text. The
 * names arrive first, so the document shows its whole outline while part one
 * is still being written.
 */
export interface DraftDocument {
  title: string;
  /** Part names; the first is the one that is written. Empty when the text has no outline. */
  parts: string[];
  /** Part one, Markdown, without its heading. */
  body: string;
}

const inline = (text: string) => text.replace(/[*_`]/g, '').trim();

export function parseDraft(text: string): DraftDocument {
  const lines = text.split('\n');
  const doc: DraftDocument = { title: '', parts: [], body: '' };
  const body: string[] = [];
  let inBody = false;
  for (const line of lines) {
    if (!inBody) {
      const title = /^#\s+(.+)/.exec(line);
      const part = /^\s*\d+[.)]\s+(.+)/.exec(line);
      const heading = /^##\s+(.+)/.exec(line);
      if (title) doc.title = inline(title[1]!);
      else if (heading) {
        inBody = true;
        if (doc.parts.length === 0) doc.parts = [inline(heading[1]!)];
      } else if (part) doc.parts.push(inline(part[1]!));
      else if (line.trim()) {
        // No outline: the text itself is the document.
        inBody = true;
        body.push(line);
      }
    } else body.push(line);
  }
  doc.body = body.join('\n').trim();
  return doc;
}

/** `Competitor brief: Q1` → `competitor-brief-q1.md`. Letters of every script stay. */
export function draftFileName(title: string): string {
  const slug = title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 60);
  return `${slug || 'draft'}.md`;
}
