import type { MenuRow, MenuRowKind, MentionSection } from './menu-items';

/** Between the words of a name: `kortix-` finds "Kortix landing page", `q3_report` finds "Q3 report". */
const BETWEEN = /[\s\-_.:;]+/;

/** How well a name answers what was typed: 0 is the name itself, higher is a weaker match, null is no match. */
export function matchRank(name: string | null | undefined, query: string): number | null {
  const text = (name ?? '').toLowerCase();
  const typed = query.trim().toLowerCase();
  if (!typed) return 0;
  if (!text) return null;
  const words = typed.split(BETWEEN).filter(Boolean);
  const plain = words.join(' ');
  const parts = text.split(BETWEEN).filter(Boolean);
  const spaced = parts.join(' ');
  if (text === typed || (plain && spaced === plain)) return 0;
  if (text.startsWith(typed) || (plain && spaced.startsWith(plain))) return 1;
  if (plain && ` ${spaced}`.includes(` ${plain}`)) return 2;
  if (text.includes(typed)) return 3;
  // The words in any order, each the start of one: `kortix-de` is not "kortix-slides".
  return words.length > 0 && words.every((word) => ` ${spaced}`.includes(` ${word}`)) ? 4 : null;
}

/** Of two kinds that match equally well, the one listed first. A file comes last: a config file must not hide the work. */
const KIND_ORDER: readonly MenuRowKind[] = ['category', 'agent', 'artifact', 'app', 'skill', 'goal', 'review', 'session', 'person', 'file', 'drive'];

/** The rows the open agent made or uses, in a search over every kind. */
const OWN_LIMIT = 6;

export interface RankOptions {
  query: string;
  /** `@skills:` lists one kind: every own row leads it. */
  scoped: boolean;
  /** Heading over the rows of the open agent. */
  ownHeading: string;
}

/** What a row is found by: a file by its own name, the rest by the label. */
function rowRank(row: MenuRow, query: string): number {
  const name = row.kind === 'file' ? (row.label.replace(/\/$/, '').split('/').pop() ?? row.label) : row.label;
  return matchRank(name, query) ?? 5;
}

/**
 * Best match first. The open agent's own rows lead in a section of their own; the kinds after it stand by their
 * best row. Rows are numbered again, in the order they are drawn: the arrow keys follow that number.
 */
export function rankMentions(sections: readonly MentionSection[], { query, scoped, ownHeading }: RankOptions): MentionSection[] {
  const typed = query.trim();
  const order = (kind: MenuRowKind) => KIND_ORDER.indexOf(kind);
  const best = (rows: readonly MenuRow[]) => Math.min(...rows.map((row) => rowRank(row, typed)));
  // `sort` is stable: equal matches keep the order they arrived in.
  const sorted = (rows: readonly MenuRow[]) => (typed ? [...rows].sort((a, b) => rowRank(a, typed) - rowRank(b, typed)) : [...rows]);

  const found = sections.filter((section) => section.kind !== 'category');
  const own = sorted(found.flatMap((section) => section.items.filter((row) => row.own)).sort((a, b) => order(a.kind) - order(b.kind)))
    .slice(0, scoped ? undefined : OWN_LIMIT);
  const lead = new Set(own);
  const rest = found
    .map((section) => ({ ...section, items: sorted(section.items.filter((row) => !lead.has(row))) }))
    .filter((section) => section.items.length > 0);
  if (typed) rest.sort((a, b) => best(a.items) - best(b.items) || order(a.kind) - order(b.kind));

  let index = 0;
  return [
    ...sections.filter((section) => section.kind === 'category'),
    ...(own.length ? [{ kind: own[0].kind, own: true, heading: ownHeading, items: own }] : []),
    ...rest,
  ].map((section) => ({ ...section, items: section.items.map((row) => ({ ...row, index: index++ })) }));
}
