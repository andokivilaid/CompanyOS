import { describe, expect, test } from 'bun:test';

import { parseOutcomeLine } from './outcome-line';

describe('parseOutcomeLine', () => {
  test('reads a path and its note, and leaves a sentence alone', () => {
    expect(parseOutcomeLine('docs/plan.md: The plan')).toEqual({
      path: 'docs/plan.md',
      description: 'The plan',
    });
    expect(parseOutcomeLine('`index.html`: Landing page')).toEqual({
      path: 'index.html',
      description: 'Landing page',
    });
    expect(parseOutcomeLine('- out/a.pdf')).toEqual({ path: 'out/a.pdf' });
    expect(parseOutcomeLine('- `deck/pitch.pptx`: 12 slides')).toEqual({
      path: 'deck/pitch.pptx',
      description: '12 slides',
    });
    expect(parseOutcomeLine('New page community/board.md: purpose, members')).toEqual({
      path: 'community/board.md',
      description: 'New page · purpose, members',
    });
    expect(parseOutcomeLine('Format script in package.json')).toEqual({
      path: 'package.json',
      description: 'Format script in package.json',
    });
    expect(parseOutcomeLine('Note: nothing else changed')).toBeNull();
    expect(parseOutcomeLine('Adds a yearly toggle')).toBeNull();
    expect(parseOutcomeLine('Bumped the plan to v2.0')).toBeNull();
    expect(parseOutcomeLine('See https://example.test: docs')).toBeNull();
  });

  test('a path needs a character after a slash, or a name before an extension of at most 8 characters', () => {
    expect(parseOutcomeLine('a/')).toBeNull();
    expect(parseOutcomeLine('//')).toEqual({ path: '//' });
    expect(parseOutcomeLine('.gitignore')).toBeNull();
    expect(parseOutcomeLine('a..md')).toEqual({ path: 'a..md' });
    expect(parseOutcomeLine('x.abcdefgh')).toEqual({ path: 'x.abcdefgh' });
    expect(parseOutcomeLine('x.abcdefghi')).toBeNull();
  });

  test('a lead-in is at most 40 characters, and a note follows a colon and a space', () => {
    expect(parseOutcomeLine(`${'a'.repeat(40)} x.md: n`)?.description).toBe(
      `${'a'.repeat(40)} · n`,
    );
    expect(parseOutcomeLine(`${'a'.repeat(41)} x.md: n`)).toBeNull();
    expect(parseOutcomeLine('a.md:x')).toBeNull();
    expect(parseOutcomeLine('a.md:')).toBeNull();
    expect(parseOutcomeLine('`a.md` : n')).toEqual({ path: 'a.md', description: 'n' });
    expect(parseOutcomeLine('New` a.md')).toBeNull();
  });

  test('a bullet that leaves no file is read as part of the name', () => {
    expect(parseOutcomeLine('-a.md')).toEqual({ path: 'a.md' });
    expect(parseOutcomeLine('-.md')).toEqual({ path: '-.md' });
  });

  test('a line made to backtrack reads as plain text', () => {
    expect(parseOutcomeLine(`9${'\t'.repeat(50_000)}:`)).toBeNull();
    expect(parseOutcomeLine(`${'/'.repeat(50_000)} `)).toEqual({ path: '/'.repeat(50_000) });
  });
});
