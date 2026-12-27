/**
 * Whether a person's prompt asks the agent to act in a browser: the signal that
 * starts the session's cloud browser ahead of the agent (the API's prewarm,
 * apps/api/src/connectors/kortix-agent/browser/session.ts) and connects the
 * box's agent-browser to it (kortixd's browser warm). A miss costs one cold start later; a
 * false hit costs one idle browser until its idle timeout. Pure: no database,
 * no network.
 *
 * A prompt asks for the browser when it names a browser action (open, visit,
 * browse, click, fill, submit, sign in or log in, buy, book, screenshot) or the
 * browser itself. A web address alone does not: reading a public page is
 * `scrape_webpage`'s job, with no browser, so "what's the price of <url>?" starts
 * nothing. The browser's own name and "screenshot" match with one typo (one letter
 * added, dropped, changed, or two swapped: "broswer"), because people type prompts
 * fast; the other words only exactly ("summit" is not "submit").
 */

/** Words that ask for a browser action, or name the browser. Each is matched as a whole word. */
const ACTIONS = [
  'open',
  'opens',
  'visit',
  'visits',
  'browse',
  'browser',
  'browsers',
  'browsing',
  'click',
  'clicks',
  'fill',
  'fills',
  'submit',
  'submits',
  'buy',
  'buys',
  'purchase',
  'screenshot',
  'screenshots',
  'login',
  'signin',
] as const;

/** The words that also match with one typo. */
const TYPO_TOLERANT: ReadonlySet<string> = new Set(['browse', 'browser', 'browsers', 'browsing', 'screenshot', 'screenshots']);

/** An action word followed by one of these means something else: "open source", "an open question". */
const NOT_BEFORE: Readonly<Record<string, readonly string[]>> = {
  open: ['source', 'sourced', 'question', 'questions', 'ended', 'issue', 'issues'],
  opens: ['source'],
};

/** Two-word actions: the first word counts only before one of these ("sign in", "log into", "book a table"; not "the book"). */
const PHRASES: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['sign', ['in', 'into', 'on', 'up']],
  ['log', ['in', 'into', 'on']],
  ['book', ['a', 'an', 'the', 'me', 'my', 'us', 'our', 'tickets', 'ticket', 'flights', 'flight', 'hotel', 'table', 'room', 'seat', 'seats']],
];

/** Damerau-Levenshtein distance capped at 2 (enough to tell "one typo" from "another word"). */
function typoDistance(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 1) return 2;
  const rows = a.length + 1;
  const cols = b.length + 1;
  const d: number[][] = Array.from({ length: rows }, (_, i) => Array.from({ length: cols }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i < rows; i++) {
    for (let j = 1; j < cols; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, d[i - 2]![j - 2]! + 1);
      d[i]![j] = v;
    }
  }
  return Math.min(2, d[a.length]![b.length]!);
}

/** True when the prompt asks for a browser action (see the module doc). */
export function asksForWebsite(text: string): boolean {
  if (!text) return false;
  const tokens = text.slice(0, 4_000).toLowerCase().match(/[a-z]+/g) ?? [];
  for (let i = 0; i < tokens.length; i++) {
    const word = tokens[i]!;
    const next = tokens[i + 1] ?? '';
    for (const [first, seconds] of PHRASES) {
      if (word === first && seconds.includes(next)) return true;
    }
    for (const action of ACTIONS) {
      const hit = word === action || (TYPO_TOLERANT.has(action) && typoDistance(word, action) <= 1);
      if (hit && !(NOT_BEFORE[action] ?? []).includes(next)) return true;
    }
  }
  return false;
}
