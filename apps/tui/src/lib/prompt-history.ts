/**
 * ↑ / ↓ through earlier prompts, OpenCode's rules (`prompt/history.tsx`):
 * index 0 is the unsent draft, ↑ walks back newest first, ↓ walks forward and
 * returns the draft, and an edited recalled prompt stops the walk so the edit
 * is never lost.
 *
 * The entries are the open session's own user prompts (its transcript), not a
 * file on this computer: a cloud session is the same on every machine, and a
 * reopened one recalls what was sent in it.
 */

/** The history the input walks: these prompts, a repeat of the one before dropped. */
export function historyEntries(prompts: readonly string[]): string[] {
  const entries: string[] = [];
  for (const prompt of prompts) {
    const text = prompt.trim();
    if (text && entries.at(-1) !== text) entries.push(text);
  }
  return entries;
}

export function createHistoryCursor(initial: readonly string[]) {
  let entries = [...initial];
  let index = 0;
  let draft = '';
  return {
    /** The text to show, or undefined to leave the input alone. */
    move(direction: 1 | -1, input: string): string | undefined {
      const next = index + direction;
      if (next < -entries.length || next > 0) return undefined;
      if (index < 0 && entries.at(index) !== input) return undefined;
      if (index === 0) draft = input;
      index = next;
      return next === 0 ? draft : entries.at(next);
    },
    /** New entries. A walk in progress starts again from the draft. */
    reset(next: readonly string[]) {
      entries = [...next];
      index = 0;
      draft = '';
    },
    walking(): boolean {
      return index !== 0;
    },
  };
}
