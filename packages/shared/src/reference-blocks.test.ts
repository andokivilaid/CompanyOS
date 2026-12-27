import { describe, expect, test } from 'bun:test';

import { stripReferenceBlocks } from './reference-blocks';

describe('stripReferenceBlocks', () => {
  test('every block goes and the typed words stay', () => {
    const text = [
      'add the @Q3 deck to the tabs',
      'Referenced sessions (use the session_context tool to fetch details when needed):\n<session_ref id="ses_1" title="Plan" />',
      'Referenced files (the user has explicitly @-mentioned these — read it with `kortix files cat <path>`):\n<file_ref path="/Users/ana/Artifacts/q3" name="Q3 deck" artifact="a1" />\n<file_ref path="a.ts" name="a.ts" />',
      'Referenced Drive files (picked from Drive):\n<drive_ref path="/Company/a.png" name="a.png" file="a.png" />',
      'Referenced agents (delegate):\n<agent_ref name="reviewer" />',
    ].join('\n\n');
    expect(stripReferenceBlocks(text)).toBe('add the @Q3 deck to the tabs');
  });

  test('a text with no reference tag is unchanged, also one that types the header', () => {
    for (const text of ['  hi\n\n', 'Referenced files (mine):\nnotes.txt', 'a <b> c']) expect(stripReferenceBlocks(text)).toBe(text);
  });
});
