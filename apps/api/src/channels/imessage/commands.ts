/** A text that is a line command, not a prompt for the Bot. */
export type ImessageCommand = { kind: 'help' } | { kind: 'stop' } | { kind: 'switch' } | { kind: 'pick'; index: number };

const WORDS: Record<string, ImessageCommand> = {
  help: { kind: 'help' },
  stop: { kind: 'stop' },
  switch: { kind: 'switch' },
};

/**
 * The command a whole message is, trimmed and case-insensitive, or null.
 * `pick` (1-based) only for one digit 1–9: the caller honors it only inside the
 * window after a `switch` reply, and sends it to the Bot otherwise.
 */
export function parseImessageCommand(text: string): ImessageCommand | null {
  const word = text.trim().toLowerCase();
  if (/^[1-9]$/.test(word)) return { kind: 'pick', index: Number(word) };
  return Object.hasOwn(WORDS, word) ? WORDS[word]! : null;
}
