/**
 * The tabs of a doc, in its one Markdown file. A doc with one unnamed tab is
 * plain Markdown, byte for byte. A doc with more tabs, a named tab, or its
 * tabs shown on the page starts every tab with a marker line, an HTML comment
 * a Markdown reader does not show:
 *
 *   <!-- kortix:tabs show -->         (first line, only when shown on the page)
 *   <!-- kortix:tab "Overview" -->
 *   …the tab's Markdown…
 *   <!-- kortix:tab "Notes" -->
 *   …
 *
 * The editor holds one tab at a time and never sees a marker.
 */

export type DocTab = { name: string; markdown: string };
export type DocTabs = { tabs: DocTab[]; show: boolean };

const SHOW_LINE = '<!-- kortix:tabs show -->';
const TAB_LINE = /^<!-- kortix:tab "((?:[^"\\]|\\.)*)" -->[ \t\r]*$/;
const SHOW_RE = /^<!-- kortix:tabs show -->[ \t\r]*$/;
/** A code fence's opening line (a backtick fence's info has no backtick). A marker inside a fence is code, not a tab. */
const FENCE_OPEN = /^ {0,3}(`{3,}(?!.*`)|~{3,})/;
/** The line that closes an open fence: the same character, at least as long, nothing after it. */
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t\r]*$/;

/** The fence open after `line`, given the one open before it (null: none). */
function fenceAfter(line: string, open: string | null): string | null {
  if (open) {
    const close = FENCE_CLOSE.exec(line)?.[1];
    return close && close[0] === open[0] && close.length >= open.length ? null : open;
  }
  return FENCE_OPEN.exec(line)?.[1] ?? null;
}

/** The name a tab gets when none is written: "Tab 1", "Tab 2", … */
export const defaultTabName = (index: number) => `Tab ${index + 1}`;

const escapeName = (name: string) => name.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
const unescapeName = (name: string) => name.replace(/\\(.)/g, '$1');

/** A name fit for a marker line: one line, trimmed, never empty. */
export function cleanTabName(name: string, index: number): string {
  const one = name.replace(/\s+/g, ' ').trim();
  return one || defaultTabName(index);
}

export function parseDocTabs(text: string): DocTabs {
  const lines = text.split('\n');
  let show = false;
  let start = 0;
  if (lines.length && SHOW_RE.test(lines[0]!)) {
    show = true;
    start = 1;
  }
  const tabs: DocTab[] = [];
  let current: { name: string; lines: string[] } | null = null;
  const lead: string[] = [];
  let fence: string | null = null;
  for (let i = start; i < lines.length; i += 1) {
    const line = lines[i]!;
    const marker = fence ? null : TAB_LINE.exec(line);
    fence = fenceAfter(line, fence);
    if (marker) {
      if (current) tabs.push({ name: current.name, markdown: trimBody(current.lines) });
      current = { name: unescapeName(marker[1]!), lines: [] };
      continue;
    }
    (current ? current.lines : lead).push(line);
  }
  if (current) tabs.push({ name: current.name, markdown: trimBody(current.lines) });
  // No marker at all: the whole file is one tab, exactly as written.
  if (!tabs.length) return { tabs: [{ name: defaultTabName(0), markdown: show ? lines.slice(1).join('\n') : text }], show };
  // Text before the first marker (a hand edit): it belongs to the first tab.
  const before = trimBody(lead);
  if (before) {
    const first = tabs[0]!;
    tabs[0] = { ...first, markdown: first.markdown ? `${before}\n${first.markdown}` : before };
  }
  return { tabs, show };
}

/** The tab's body without the blank lines that only separate it from the markers. */
function trimBody(lines: string[]): string {
  let a = 0;
  let b = lines.length;
  while (a < b && !lines[a]!.trim()) a += 1;
  while (b > a && !lines[b - 1]!.trim()) b -= 1;
  return a === b ? '' : `${lines.slice(a, b).join('\n')}\n`;
}

export function composeDocTabs({ tabs, show }: DocTabs): string {
  const only = tabs.length === 1 ? tabs[0]! : null;
  if (only && !show && only.name === defaultTabName(0)) return only.markdown;
  const parts = tabs.map((tab, i) => {
    const marker = `<!-- kortix:tab "${escapeName(cleanTabName(tab.name, i))}" -->`;
    // Only blank lines around the body go; an indented first line (a code block) stays.
    let body = trimBody(tab.markdown.split('\n'));
    // A fence left open would swallow the next marker: close it.
    const open = body.split('\n').reduce<string | null>((f, line) => fenceAfter(line, f), null);
    if (open) body += `${open}\n`;
    return body ? `${marker}\n\n${body}` : `${marker}\n`;
  });
  return `${show ? `${SHOW_LINE}\n` : ''}${parts.join('\n')}`;
}

/**
 * The doc's title: the text of its first line when that line is a level-1
 * heading (`# Plan`), with inline Markdown marks removed. Only the first tab
 * has the title line: an empty first tab has no title. Null otherwise.
 */
export function docHeadingTitle(text: string): string | null {
  let markers = 0;
  for (const line of text.split('\n')) {
    if (TAB_LINE.test(line)) {
      markers += 1;
      if (markers > 1) return null;
      continue;
    }
    if (!line.trim() || SHOW_RE.test(line)) continue;
    const heading = /^#[ \t]+(.+?)(?:[ \t]+#+)?[ \t\r]*$/.exec(line);
    if (!heading) return null;
    // Escaped characters (`\*`) are text: set aside before marks go, put back after.
    const kept: string[] = [];
    const plain = heading[1]!
      .replace(/\\(.)/g, (_, c: string) => `\u0000${kept.push(c) - 1}\u0000`)
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
      // Emphasis and code marks only when they wrap text: `Cost * qty`, `C#` and `snake_case` stay.
      .replace(/(\*\*|\*|~~|`)(\S(?:.*?\S)?)\1/g, '$2')
      .replace(/(^|\W)(__?)(\S(?:.*?\S)?)\2(?=\W|$)/g, '$1$3')
      .replace(/\u0000(\d+)\u0000/g, (_, n: string) => kept[Number(n)]!)
      .trim();
    return plain || null;
  }
  return null;
}
