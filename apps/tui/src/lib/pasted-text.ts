/**
 * A long paste is one token in the input, OpenCode's rule
 * (`component/prompt/index.tsx` `pasteInputText`): 3 lines or more, or more
 * than 150 characters, shows as `[Pasted ~N lines]` and goes out in full when
 * the prompt is sent. The input stays a few rows high, and the draft readable.
 */

export function collapsesPaste(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.split('\n').length >= 3 || trimmed.length > 150;
}

/** The token for `text`, unique among `taken`. */
export function pasteToken(text: string, taken: ReadonlySet<string>): string {
  const lines = text.trim().split('\n').length;
  const base = `[Pasted ~${lines} line${lines === 1 ? '' : 's'}`;
  let token = `${base}]`;
  for (let n = 2; taken.has(token); n += 1) token = `${base} #${n}]`;
  return token;
}

/** The prompt with every token still in it replaced by its text. */
export function expandPastes(prompt: string, pastes: ReadonlyMap<string, string>): string {
  let out = prompt;
  for (const [token, text] of pastes) out = out.split(token).join(text);
  return out;
}
