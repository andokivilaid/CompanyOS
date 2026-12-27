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
