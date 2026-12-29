/**
 * The palette's own match rule, one pair for every palette group: the query's
 * words, and a text that has every one of them, order irrelevant.
 */

/** The query's match unit: its words, lowercased, empties dropped. */
export function paletteWords(query: string): string[] {
  return query.trim().toLowerCase().split(/\s+/).filter(Boolean);
}

/** Every word appears somewhere in the text, order irrelevant. */
export function matchesAllWords(text: string, words: string[]): boolean {
  const haystack = text.toLowerCase();
  return words.every((word) => haystack.includes(word));
}

type AgentChatRow = { bot_id: string; name: string; description: string; archived_at?: string | null };

/** What an agent's row is found by: the word "agents", its name, its slug and what it is for. */
export function agentChatText(bot: AgentChatRow, heading: string): string {
  return `${bot.name} ${bot.bot_id} agents ${heading} chat ${bot.description}`;
}

/** The agents a query finds, those whose name has it first: at most `max`, and all of them for the word "agents". */
export function agentChatResults<T extends AgentChatRow>(bots: readonly T[], query: string, heading: string, max = 8): T[] {
  const words = paletteWords(query);
  if (words.length === 0) return [];
  const found = bots.filter((bot) => !bot.archived_at && matchesAllWords(agentChatText(bot, heading), words));
  const named = (bot: T) => matchesAllWords(bot.name, words);
  const all = matchesAllWords(`agents ${heading}`, words) && words.join('').length > 3;
  return [...found.filter(named), ...found.filter((bot) => !named(bot))].slice(0, all ? undefined : max);
}

export interface AgentSettingDef {
  id: string;
  label: string;
  keywords: string;
  /** My Kortix has this setting too: its page holds General and Memory only. */
  builtin?: boolean;
}

/**
 * One agent's settings, by name: "auto review", "triggers", "design triggers". The query must name the
 * setting; its other words name the agent. The open agent leads, then the roster's order, at most `max`.
 */
export function agentSettingResults<T extends AgentChatRow & { builtin?: boolean }, S extends AgentSettingDef>(
  bots: readonly T[],
  settings: readonly S[],
  query: string,
  currentBotId: string | null = null,
  max = 8,
): Array<{ bot: T; setting: S }> {
  const words = paletteWords(query);
  // Two letters light up half the list.
  if (words.join('').length < 3) return [];
  const starts = (text: string, word: string) => text.toLowerCase().split(/[\s-]+/).some((own) => own.startsWith(word));
  const live = bots.filter((bot) => !bot.archived_at);
  const ordered = [...live.filter((bot) => bot.bot_id === currentBotId), ...live.filter((bot) => bot.bot_id !== currentBotId)];
  return settings
    .map((setting) => ({ setting, names: (word: string) => starts(`${setting.label} ${setting.keywords}`, word) }))
    .filter(({ names }) => words.some(names))
    .flatMap(({ setting, names }) =>
      ordered.filter((bot) => (!bot.builtin || setting.builtin) && words.every((word) => names(word) || starts(`${bot.name} ${bot.bot_id}`, word))).map((bot) => ({ bot, setting })),
    )
    .slice(0, max);
}

/** True when the query names an agent or asks for agents at all: their rows then lead the page rows. */
export function namesAgents(rows: readonly AgentChatRow[], query: string, heading: string): boolean {
  const words = paletteWords(query);
  if (words.length === 0) return false;
  return rows.some((bot) => matchesAllWords(bot.name, words)) || matchesAllWords(`agents chat ${heading}`, words);
}

/** Edits between two words, a swapped pair counting as one; gives up past `max`. */
function editDistance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let before: number[] = [];
  let last = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      const swap = i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1] ? before[j - 2]! + 1 : Infinity;
      row[j] = Math.min(last[j]! + 1, row[j - 1]! + 1, last[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1), swap);
    }
    [before, last] = [last, row];
  }
  return last[b.length]!;
}

/**
 * The query with its typos put right against the words the rows are found by: "triger" → "trigger",
 * "reveiw" → "review", "autoreview" → "auto review". A word some row already has stays as typed, a word
 * under four letters is never guessed at, and the first letter must be right. Null: nothing to put right,
 * or a word that is close to none.
 */
export function correctQuery(query: string, texts: readonly string[]): string | null {
  const words = paletteWords(query);
  if (words.length === 0) return null;
  const all = texts.map((text) => text.toLowerCase());
  const candidates = new Map<string, string>();
  for (const text of all) {
    const own = text.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
    own.forEach((word, i) => {
      candidates.set(word, word);
      const next = own[i + 1];
      if (next && next !== word) candidates.set(`${word}${next}`, candidates.get(`${word}${next}`) ?? `${word} ${next}`);
    });
  }
  let changed = false;
  const fixed: string[] = [];
  for (const word of words) {
    if (all.some((text) => text.includes(word))) {
      fixed.push(word);
      continue;
    }
    if (word.length < 4) return null;
    const max = word.length >= 8 ? 2 : 1;
    let best = null as { text: string; distance: number; extra: number } | null;
    const weigh = (candidate: string, text: string, extra: number) => {
      const distance = editDistance(word, candidate, max);
      if (distance > max) return;
      if (!best || distance < best.distance || (distance === best.distance && extra < best.extra)) best = { text, distance, extra };
    };
    for (const [candidate, text] of candidates) {
      if (candidate[0] !== word[0]) continue;
      const extra = Math.abs(candidate.length - word.length);
      weigh(candidate, text, extra);
      // The start of a longer word, as a word still being typed: "triger" is "trigger", which "triggers" has.
      if (word.length < 5 || text !== candidate) continue;
      for (const size of [word.length - 1, word.length, word.length + 1]) {
        if (size < candidate.length) weigh(candidate.slice(0, size), candidate.slice(0, size), extra);
      }
    }
    if (!best) return null;
    changed = true;
    fixed.push(best.text);
  }
  return changed ? fixed.join(' ') : null;
}
