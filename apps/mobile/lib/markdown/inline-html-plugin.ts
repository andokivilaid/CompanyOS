/**
 * The markdown extras a model writes that markdown-it leaves as plain text:
 *
 * - `<u>` `<ins>` underline, `<mark>` and `==text==` highlight, `<kbd>` a key,
 *   `<sub>` `<sup>`, and the HTML spellings of bold, italic, strike and code.
 * - `<br>` a line break; `<!-- … -->` draws nothing.
 * - `- [ ]` / `- [x]` task items (`meta.task`), `> [!NOTE]` callouts (`meta.alert`).
 * - `[^1]` and `[^1]: text` footnotes, as a raised number and a paragraph.
 *
 * HTML stays off in markdown-it: only the tags above are read, never their
 * attributes, and a tag without its closing pair stays the text it is.
 *
 * Nesting needs no guard here: `wrap` opens with `state.push(…, 1)`, which
 * raises `state.level`, and markdown-it stops running rules at `maxNesting`
 * (100). The closing-tag search is remembered per paragraph, so 200,000 tags
 * that never close cost one scan, not one scan each.
 */

interface Token {
  type: string;
  tag: string;
  nesting: number;
  content: string;
  markup: string;
  block: boolean;
  map: [number, number] | null;
  meta: unknown;
  level: number;
  children: Token[] | null;
}

interface InlineState {
  src: string;
  pos: number;
  posMax: number;
  md: { inline: { tokenize(state: InlineState): void } };
  push(type: string, tag: string, nesting: number): Token;
}

interface BlockState {
  src: string;
  bMarks: number[];
  eMarks: number[];
  tShift: number[];
  sCount: number[];
  blkIndent: number;
  line: number;
  push(type: string, tag: string, nesting: number): Token;
}

interface CoreState {
  tokens: Token[];
}

export interface InlineHtmlPluginHost {
  inline: { ruler: { before(name: string, rule: string, fn: (state: InlineState, silent: boolean) => boolean): void } };
  block: {
    ruler: {
      before(name: string, rule: string, fn: (state: BlockState, start: number, end: number, silent: boolean) => boolean): void;
    };
  };
  core: {
    ruler: {
      after(name: string, rule: string, fn: (state: CoreState) => void): void;
      push(rule: string, fn: (state: CoreState) => void): void;
    };
  };
}

/** Tag → the node type it renders as. `leaf` tags hold plain text only. */
const TAGS: Record<string, { type: string; leaf?: boolean }> = {
  u: { type: 'u' },
  ins: { type: 'u' },
  mark: { type: 'mark' },
  b: { type: 'strong' },
  strong: { type: 'strong' },
  i: { type: 'em' },
  em: { type: 'em' },
  s: { type: 's' },
  del: { type: 's' },
  strike: { type: 's' },
  code: { type: 'code_inline', leaf: true },
  kbd: { type: 'kbd', leaf: true },
  sub: { type: 'sub', leaf: true },
  sup: { type: 'sup', leaf: true },
};

const OPEN_TAG = /<([a-zA-Z]{1,6})>/y;
const BREAK_TAG = /<br\s*\/?>/iy;
const FOOTNOTE = /\[\^([^\]\s]{1,24})\]/y;
const FOOTNOTE_DEFINITION = /^\[\^([^\]\s]{1,24})\]:[ \t]*(.*)$/;
const TASK = /^\[([ xX])\](?:[ \t]+|$)/;
const ALERT = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*(?:\n|$)/i;

export type AlertKind = 'note' | 'tip' | 'important' | 'warning' | 'caution';

function match(pattern: RegExp, src: string, at: number): RegExpExecArray | null {
  pattern.lastIndex = at;
  return pattern.exec(src);
}

interface ClosingSearch {
  /** `src` in lower case, or null when that changed its length (`İ`): indices would not line up. */
  lower: string | null;
  /** Per closing tag: the first one at or after `from` is at `at` (-1: none). */
  found: Map<string, { from: number; at: number }>;
}
const closingSearches = new WeakMap<InlineState, ClosingSearch>();

/** Where `closing` first stands in `src[from, posMax)`, ignoring case; -1 if it does not. */
function findClosing(state: InlineState, closing: string, from: number, posMax: number): number {
  let search = closingSearches.get(state);
  if (!search) {
    const lower = state.src.toLowerCase();
    search = { lower: lower.length === state.src.length ? lower : null, found: new Map() };
    closingSearches.set(state, search);
  }
  if (search.lower === null) {
    const to = state.src.slice(from, posMax).toLowerCase().indexOf(closing);
    return to < 0 ? -1 : from + to;
  }
  const known = search.found.get(closing);
  let at: number;
  if (known && known.from <= from && (known.at < 0 || known.at >= from)) {
    at = known.at;
  } else {
    at = search.lower.indexOf(closing, from);
    search.found.set(closing, { from, at });
  }
  return at >= 0 && at + closing.length <= posMax ? at : -1;
}

/** Renders `src[from, to)` as inline markdown inside an open/close pair. */
function wrap(state: InlineState, type: string, markup: string, from: number, to: number): void {
  const max = state.posMax;
  const open = state.push(`${type}_open`, type, 1);
  open.markup = markup;
  state.pos = from;
  state.posMax = to;
  state.md.inline.tokenize(state);
  const close = state.push(`${type}_close`, type, -1);
  close.markup = markup;
  state.posMax = max;
}

function htmlTag(state: InlineState, silent: boolean): boolean {
  const { src, pos, posMax } = state;
  if (src.charCodeAt(pos) !== 0x3c) return false;

  if (src.startsWith('<!--', pos)) {
    const end = src.indexOf('-->', pos + 4);
    if (end < 0 || end + 3 > posMax) return false;
    state.pos = end + 3;
    return true;
  }
  const lineBreak = match(BREAK_TAG, src, pos);
  if (lineBreak) {
    if (!silent) state.push('softbreak', 'br', 0);
    state.pos = pos + lineBreak[0].length;
    return true;
  }

  const open = match(OPEN_TAG, src, pos);
  if (!open) return false;
  const tag = open[1].toLowerCase();
  const rule = Object.hasOwn(TAGS, tag) ? TAGS[tag] : undefined;
  if (!rule) return false;
  const from = pos + open[0].length;
  const closing = `</${tag}>`;
  const end = findClosing(state, closing, from, posMax);
  if (end < 0) return false;
  if (!silent) {
    if (rule.leaf) {
      const token = state.push(rule.type, rule.type, 0);
      token.content = src.slice(from, end);
      token.markup = tag;
    } else {
      wrap(state, rule.type, tag, from, end);
    }
  }
  state.pos = end + closing.length;
  return true;
}

function highlight(state: InlineState, silent: boolean): boolean {
  const { src, pos, posMax } = state;
  if (!src.startsWith('==', pos)) return false;
  const from = pos + 2;
  const first = src[from];
  // `a == b` and `===` are text.
  if (from >= posMax || first === '=' || /\s/.test(first)) return false;
  const end = src.indexOf('==', from + 1);
  if (end < 0 || end + 2 > posMax || /\s/.test(src[end - 1]) || src[end + 2] === '=') return false;
  if (!silent) wrap(state, 'mark', '==', from, end);
  state.pos = end + 2;
  return true;
}

function footnoteReference(state: InlineState, silent: boolean): boolean {
  if (state.src.charCodeAt(state.pos) !== 0x5b) return false;
  const found = match(FOOTNOTE, state.src, state.pos);
  if (!found || state.pos + found[0].length > state.posMax) return false;
  if (!silent) {
    const token = state.push('sup', 'sup', 0);
    token.content = found[1];
    token.markup = '[^';
  }
  state.pos += found[0].length;
  return true;
}

function footnoteDefinition(state: BlockState, start: number, _end: number, silent: boolean): boolean {
  if (state.sCount[start] - state.blkIndent > 3) return false;
  const line = state.src.slice(state.bMarks[start] + state.tShift[start], state.eMarks[start]);
  const found = FOOTNOTE_DEFINITION.exec(line);
  if (!found) return false;
  if (silent) return true;
  state.line = start + 1;
  state.push('paragraph_open', 'p', 1).map = [start, state.line];
  const inline = state.push('inline', '', 0);
  inline.content = `[^${found[1]}] ${found[2]}`;
  inline.map = [start, state.line];
  inline.children = [];
  state.push('paragraph_close', 'p', -1);
  return true;
}

/** Marks task items and callouts, and takes their marker out of the text. */
function markContainers(state: CoreState): void {
  const { tokens } = state;
  for (let i = 0; i + 2 < tokens.length; i++) {
    const container = tokens[i];
    const isItem = container.type === 'list_item_open';
    if (!isItem && container.type !== 'blockquote_open') continue;
    const inline = tokens[i + 2];
    if (tokens[i + 1].type !== 'paragraph_open' || inline.type !== 'inline') continue;
    const found = (isItem ? TASK : ALERT).exec(inline.content);
    if (!found) continue;
    inline.content = inline.content.slice(found[0].length);
    container.meta = isItem
      ? { task: true, checked: found[1] !== ' ' }
      : { alert: found[1].toLowerCase() as AlertKind };
  }
}

/**
 * A forced line break is a break in the text: react-native-markdown-display
 * makes `hardbreak` a block of its own, which would cut the paragraph in two.
 */
function softenBreaks(state: CoreState): void {
  for (const token of state.tokens) {
    for (const child of token.children ?? []) if (child.type === 'hardbreak') child.type = 'softbreak';
  }
}

export function inlineHtmlPlugin(md: InlineHtmlPluginHost): void {
  md.inline.ruler.before('link', 'kortix_footnote', footnoteReference);
  md.inline.ruler.before('autolink', 'kortix_html', htmlTag);
  md.inline.ruler.before('emphasis', 'kortix_highlight', highlight);
  md.block.ruler.before('reference', 'kortix_footnote_definition', footnoteDefinition);
  md.core.ruler.after('block', 'kortix_containers', markContainers);
  md.core.ruler.push('kortix_breaks', softenBreaks);
}

const SUPERSCRIPT: Record<string, string> = Object.fromEntries(
  [...'0123456789+-=()abcdefghijklmnoprstuvwxyz'].map((char, i) => [char, [...'⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾ᵃᵇᶜᵈᵉᶠᵍʰⁱʲᵏˡᵐⁿᵒᵖʳˢᵗᵘᵛʷˣʸᶻ'][i]]),
);
const SUBSCRIPT: Record<string, string> = Object.fromEntries(
  [...'0123456789+-=()aehijklmnoprstuvx'].map((char, i) => [char, [...'₀₁₂₃₄₅₆₇₈₉₊₋₌₍₎ₐₑₕᵢⱼₖₗₘₙₒₚᵣₛₜᵤᵥₓ'][i]]),
);

/**
 * `text` in Unicode raised or lowered characters, or null when one has none.
 * React Native text has no baseline shift, so this is how x² sits right.
 */
export function shiftedText(text: string, kind: 'sub' | 'sup'): string | null {
  const table = kind === 'sup' ? SUPERSCRIPT : SUBSCRIPT;
  let out = '';
  for (const char of text) {
    const shifted = char === ' ' ? ' ' : table[char];
    if (!shifted) return null;
    out += shifted;
  }
  return out;
}
