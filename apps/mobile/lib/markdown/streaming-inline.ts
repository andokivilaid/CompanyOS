/**
 * Closes the inline markdown a stream has opened but not finished, so
 * `**bold` is bold from its first word instead of showing its asterisks until
 * the closing pair lands. Only the paragraph, item or cell still being written
 * is read; everything before it is complete.
 *
 * Text that must not be shown half-written is held back: a link target, an
 * HTML tag, a formula. It appears with the word that completes it.
 *
 * Linear in the open segment: it runs every streaming tick on what may be a
 * 1 MB paragraph. Tags and formulas match in place (sticky regexes), a `[` the
 * loop drops is recorded rather than cut out of the line, and a link label
 * that runs to the end of the line is read once, not once per `[` in it.
 */

const BLOCK_START = /^[ \t]*(?:[*+-][ \t]|\d{1,9}[.)][ \t]|#{1,6}[ \t]|>|\|)/;
const LINE_MARKER = /^[ \t]*(?:(?:>[ \t]?)*(?:[*+-]|\d{1,9}[.)])[ \t]+|#{1,6}[ \t]+|(?:>[ \t]?)+)/;
const PAIRED_TAG = /<(\/?)(u|ins|mark|b|strong|i|em|s|del|strike|code|kbd|sub|sup)>/iy;
// A price is text; TeX has a command, a subscript or a power in it.
const TEX_START = /\$+[^\s\d][^$]*[\\^_{]/y;
const PARTIAL_TAG = /<\/?[a-z]{0,6}$/i;

const isSpace = (char: string | undefined) => char === undefined || char === ' ' || char === '\n' || char === '\t';
const isWord = (char: string | undefined) => char !== undefined && /[\p{L}\p{N}]/u.test(char);
/** What `.` does not match in a regex without the `s` flag. */
const isLineTerminator = (char: string | undefined) =>
  char === '\n' || char === '\r' || char === '\u2028' || char === '\u2029';

function stickyAt(pattern: RegExp, text: string, at: number): RegExpExecArray | null {
  pattern.lastIndex = at;
  return pattern.exec(text);
}

/**
 * `[label](target)` read from `line[at]`, as
 * `/^\[((?:[^\]\\]|\\.)*)(?:\](?:\(([^)]*)(\))?)?)?/` reads it, by index.
 * `labelEnd` is where the label stops; `targetEnd` is set when a `(` follows a
 * closed label, and `targetClosed` when its `)` has arrived.
 */
interface LinkScan {
  labelEnd: number;
  closed: boolean;
  targetEnd?: number;
  targetClosed?: boolean;
}

function scanLink(line: string, at: number): LinkScan {
  let k = at + 1;
  while (k < line.length) {
    const char = line[k];
    if (char === ']') break;
    if (char === '\\') {
      if (k + 1 < line.length && !isLineTerminator(line[k + 1])) {
        k += 2;
        continue;
      }
      break;
    }
    k += 1;
  }
  return withTarget(line, k);
}

function withTarget(line: string, labelEnd: number): LinkScan {
  if (line[labelEnd] !== ']') return { labelEnd, closed: false };
  if (line[labelEnd + 1] !== '(') return { labelEnd, closed: true };
  const paren = line.indexOf(')', labelEnd + 2);
  return paren < 0
    ? { labelEnd, closed: true, targetEnd: line.length, targetClosed: false }
    : { labelEnd, closed: true, targetEnd: paren + 1, targetClosed: true };
}

/** Where the construct still being written starts. */
function openSegmentStart(text: string): number {
  let start = text.lastIndexOf('\n') + 1;
  while (start > 0) {
    const lineEnd = text.indexOf('\n', start);
    const line = text.slice(start, lineEnd < 0 ? text.length : lineEnd);
    if (BLOCK_START.test(line)) return start;
    const previous = text.lastIndexOf('\n', start - 2) + 1;
    if (text.slice(previous, start - 1).trim() === '') return start;
    start = previous;
  }
  return 0;
}

export function closeStreamingInline(text: string): string {
  const start = openSegmentStart(text);
  const head = text.slice(0, start);
  let line = text.slice(start);
  const marker = LINE_MARKER.exec(line)?.[0].length ?? 0;

  line = line.replace(PARTIAL_TAG, '');
  const open: { mark: string; close: string; at: number }[] = [];
  // Each `[` the loop takes out, in order. The line keeps them until the end:
  // cutting each one out on the spot copied the line once per `[`.
  const dropped: number[] = [];
  /** The index of the character before `at` that is still in the line, or -1. */
  const keptBefore = (at: number) => {
    let k = at - 1;
    for (let d = dropped.length - 1; d >= 0 && dropped[d] === k; d--) k -= 1;
    return k;
  };
  const charBefore = (at: number) => {
    const k = keptBefore(at);
    return k < 0 ? undefined : line[k];
  };
  // Every `[` inside a label shares its end: the label after it stops at the same place.
  let link: LinkScan | null = null;
  let i = marker;
  while (i < line.length) {
    const char = line[i];
    if (char === '\\') {
      // `\(` and `\[` open a formula: hold it until it closes.
      if (line[i + 1] === '(' || line[i + 1] === '[') {
        const end = line.indexOf(line[i + 1] === '(' ? '\\)' : '\\]', i + 2);
        if (end < 0) {
          line = line.slice(0, i);
          break;
        }
        i = end + 2;
        continue;
      }
      i += 2;
      continue;
    }
    if (char === '`') {
      let run = i;
      while (line[run] === '`') run++;
      const ticks = line.slice(i, run);
      const end = line.indexOf(ticks, run);
      if (end >= 0) {
        i = end + ticks.length;
        continue;
      }
      if (line.slice(run).trim() === '') line = line.slice(0, i);
      else open.push({ mark: ticks, close: ticks, at: i });
      break;
    }
    if (char === '$') {
      const run = line[i + 1] === '$' ? 2 : 1;
      const end = line.indexOf('$'.repeat(run), i + run);
      if (end >= 0) {
        i = end + run;
        continue;
      }
      if (stickyAt(TEX_START, line, i)) {
        line = line.slice(0, i);
        break;
      }
      i += run;
      continue;
    }
    if (char === '<') {
      const tag = stickyAt(PAIRED_TAG, line, i);
      if (tag) {
        const name = tag[2].toLowerCase();
        if (tag[1]) {
          const at = open.findLastIndex((item) => item.mark === name);
          if (at >= 0) open.splice(at, 1);
        } else {
          open.push({ mark: name, close: `</${tag[2]}>`, at: i });
        }
        i += tag[0].length;
        continue;
      }
    }
    if (char === '[') {
      if (!link || i >= link.labelEnd) link = scanLink(line, i);
      const image = charBefore(i) === '!';
      if (!link.closed || (link.targetEnd !== undefined && !link.targetClosed)) {
        // `[label` and `[label](https://…`: the label alone, the link when it is whole.
        const labelLength = link.labelEnd - i - 1;
        const first = line[i + 1];
        const bare =
          labelLength === 0 ||
          (labelLength > 0 && first === '^') ||
          (labelLength === 1 && (first === ' ' || first === 'x' || first === 'X'));
        if (image || bare) {
          line = line.slice(0, image ? keptBefore(i) : i);
          continue;
        }
        if (link.labelEnd < line.length) line = line.slice(0, link.labelEnd);
        link = { labelEnd: link.labelEnd, closed: false };
        dropped.push(i);
        // The label may itself hold an open mark: read on from here.
        i += 1;
        continue;
      }
      i = link.targetEnd === undefined ? i + 1 : link.targetEnd;
      continue;
    }
    if (char === '*' || char === '_' || char === '~' || char === '=') {
      let run = i;
      while (line[run] === char) run++;
      let left = run - i;
      const previous = charBefore(i);
      const canOpen = !isSpace(line[run]) && (char !== '_' || !isWord(previous));
      const canClose = !isSpace(previous) && (char !== '_' || !isWord(line[run]));
      const sizes = char === '~' || char === '=' ? [2] : [2, 1];
      while (left > 0) {
        const last = open[open.length - 1];
        const size = sizes.find((n) => n <= left);
        if (!size) break;
        const at = canClose ? open.findLastIndex((item) => item.mark[0] === char && item.mark.length <= left) : -1;
        if (at >= 0) {
          left -= open[at].mark.length;
          open.splice(at, 1);
        } else if (canOpen && last?.mark !== char.repeat(size)) {
          open.push({ mark: char.repeat(size), close: char.repeat(size), at: run - left });
          left -= size;
        } else if (run === line.length && !canClose) {
          // Marks with nothing after them yet.
          line = line.slice(0, i);
          break;
        } else break;
      }
      i = Math.max(run, i + 1);
      continue;
    }
    i += 1;
  }

  if (dropped.length > 0) {
    const parts: string[] = [];
    let from = 0;
    for (const at of dropped) {
      if (at >= line.length) break;
      parts.push(line.slice(from, at));
      from = at + 1;
    }
    parts.push(line.slice(from));
    line = parts.join('');
  }
  if (open.length === 0) return head + line;
  const body = line.trimEnd();
  const tail = line.slice(body.length);
  return head + body + open.reverse().map((item) => item.close).join('') + tail;
}
