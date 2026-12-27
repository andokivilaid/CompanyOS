import { describe, expect, test } from 'bun:test';

import { noteTime, readNotes, withNote, withNoteText, withoutNote } from './note-lines';

const BODY = '- Reviews go out before 3 pm — Mara Lind, 2026-12-20\n- Red is for deleting — Theo Banks, 2026-12-22 (from Launch — plan (v2))\n- Filed by hand\n';

describe('readNotes', () => {
  test('one note per line, with who, when and where from', () => {
    expect(readNotes(BODY)?.map(({ text, author, date, session }) => ({ text, author, date, session }))).toEqual([
      { text: 'Reviews go out before 3 pm', author: 'Mara Lind', date: '2026-12-20', session: null },
      { text: 'Red is for deleting', author: 'Theo Banks', date: '2026-12-22', session: 'Launch — plan (v2)' },
      { text: 'Filed by hand', author: null, date: null, session: null },
    ]);
  });
  test('a dash inside the note stays in the note', () => {
    expect(readNotes('- Ship Tuesday — never Friday — Mara Lind, 2026-12-20')?.[0]).toMatchObject({ text: 'Ship Tuesday — never Friday', author: 'Mara Lind' });
  });
  test('the same line twice is two notes', () => {
    const [a, b] = readNotes('- a\n- a\n')!;
    expect(a!.id).not.toBe(b!.id);
  });
  test('a page that is more than a list of lines is a page', () => {
    expect(readNotes('## Heading\n- a')).toBeNull();
    expect(readNotes('- a\n  - nested')).toBeNull();
    expect(readNotes('')).toEqual([]);
  });
});

describe('writing a note back', () => {
  test('new words keep the author and the date', () => {
    const note = readNotes(BODY)![1]!;
    const next = withNoteText(BODY, note, 'Red means\ndelete')!;
    expect(next.body).toBe(BODY.replace('Red is for deleting', 'Red means delete'));
    expect(readNotes(next.body)![1]!.id).toBe(next.id);
  });
  test('removed, then put back where it stood', () => {
    const notes = readNotes(BODY)!;
    const without = withoutNote(BODY, notes[1]!);
    expect(readNotes(without)?.map((note) => note.text)).toEqual(['Reviews go out before 3 pm', 'Filed by hand']);
    expect(withNote(without, notes[1]!)).toBe(BODY);
    expect(withNote('', { ...notes[1]!, index: 4 })).toBe(`${notes[1]!.raw}\n`);
  });
  test('a note that is gone changes nothing', () => {
    const note = readNotes(BODY)![0]!;
    expect(withoutNote('- other\n', note)).toBe('- other\n');
    expect(withNoteText('- other\n', note, 'new')).toBeNull();
  });
});

test('a note is as old as its day', () => {
  const now = Date.parse('2026-12-25T10:00:00Z');
  expect(noteTime('2026-12-25', 'en', now)).toBe('today');
  expect(noteTime('2026-12-24', 'en', now)).toBe('yesterday');
  expect(noteTime('2026-12-20', 'en', now)).toBe('5d ago');
});
