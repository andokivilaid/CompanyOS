import { relativeTime } from '../../internal/lib/relative-time';

/**
 * One line of a layer's `Notes.md`, as the API writes it
 * (`apps/api/src/memory/files.ts`, `addNote`):
 * `- <text> — <name>, <YYYY-MM-DD>[ (from <session>)]`.
 */
export interface MemoryNote {
  /** The line itself, numbered when the same line stands twice. */
  id: string;
  /** Its place among the notes. */
  index: number;
  raw: string;
  text: string;
  author: string | null;
  /** `YYYY-MM-DD`. */
  date: string | null;
  session: string | null;
}

const SIGNED = /^(.*?\S)( — ([^—]+), (\d{4}-\d{2}-\d{2})(?: \(from (.+)\))?)$/;
/** The signature starts at the last ` — name, date`: a dash in the words before it is the note's own. */
const signed = (text: string) => SIGNED.exec(text);
const linesOf = (body: string) => body.split('\n').map((line) => line.trimEnd()).filter(Boolean);
const joined = (lines: readonly string[]) => (lines.length ? `${lines.join('\n')}\n` : '');

/** The notes of a page's body; null when the page is more than a flat list of lines, so it reads as a page. */
export function readNotes(body: string): MemoryNote[] | null {
  const lines = linesOf(body);
  if (!lines.every((line) => line.startsWith('- '))) return null;
  const seen = new Map<string, number>();
  return lines.map((raw, index) => {
    const count = (seen.get(raw) ?? 0) + 1;
    seen.set(raw, count);
    const text = raw.slice(2);
    const match = signed(text);
    return {
      id: count > 1 ? `${raw}#${count}` : raw,
      index,
      raw,
      text: match?.[1] ?? text,
      author: match?.[3] ?? null,
      date: match?.[4] ?? null,
      session: match?.[5] ?? null,
    };
  });
}

/** The line of `note` in `body` now: its own place when it still stands there, else the first line like it. */
function placeOf(lines: readonly string[], note: MemoryNote): number {
  return lines[note.index] === note.raw ? note.index : lines.indexOf(note.raw);
}

/** `body` with the note's words replaced, signature kept; `id` is the note's id in it. Null: the note is gone. */
export function withNoteText(body: string, note: MemoryNote, text: string): { body: string; id: string } | null {
  const lines = linesOf(body);
  const at = placeOf(lines, note);
  if (at < 0) return null;
  const signature = signed(note.raw.slice(2))?.[2] ?? '';
  lines[at] = `- ${text.replace(/\s+/g, ' ').trim()}${signature}`;
  const next = joined(lines);
  return { body: next, id: readNotes(next)?.[at]?.id ?? note.id };
}

export function withoutNote(body: string, note: MemoryNote): string {
  const lines = linesOf(body);
  const at = placeOf(lines, note);
  return at < 0 ? body : joined(lines.filter((_, index) => index !== at));
}

/** `body` with a removed note back where it stood. */
export function withNote(body: string, note: MemoryNote): string {
  const lines = linesOf(body);
  lines.splice(note.index, 0, note.raw);
  return joined(lines);
}

/** "today", "yesterday", "5d ago": a note knows its day, not its hour. The API writes a UTC day, so it is compared with one. */
export function noteTime(date: string, locale: string, now = Date.now()): string {
  const days = Math.floor(now / 86_400_000) - Date.parse(date) / 86_400_000;
  return days <= 0
    ? new Intl.RelativeTimeFormat(locale, { numeric: 'auto', style: 'narrow' }).format(0, 'day')
    : relativeTime(now - days * 86_400_000, locale, now);
}
