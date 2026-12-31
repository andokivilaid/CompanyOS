import { useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';

import { REVEAL_FADE_MS } from './reveal-fade';

function isAndroidRuntime(): boolean {
  try {
    // Loaded via `require` so tests that mock `react-native` with `AppState`
    // only (without `Platform`) do not fail ESM named-export resolution.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { Platform } = require('react-native') as { Platform?: { OS?: string } };
    return Platform?.OS === 'android';
  } catch {
    return false;
  }
}

/**
 * Mobile copy of apps/web/src/features/session/turn/streaming-cadence.ts.
 * Same algorithm and the same tests; keep the two in step. Differences, all
 * for native: renders at ~20 Hz instead of ~30 (each render re-parses the
 * tail block through markdown-it and rebuilds its native views), a
 * backgrounded app counts as a hidden tab, and a part never types the text it
 * mounts with (KRTX-2933, `initialReveal`).
 *
 * Streamed text reaches the client in network chunks of any size and at any
 * spacing: one token every 16 ms, or a paragraph after a 300 ms stall.
 * Painting each chunk as it lands is what made a reply arrive in lumps.
 *
 * The pacer reveals the received text word by word at the speed the text is
 * ARRIVING (measured over the last `ARRIVAL_WINDOW_MS`), and keeps a small
 * reserve in hand so the reveal does not stall in the gap between two chunks.
 * The reserve is sized from the largest recent gap. The result is one
 * steady velocity that follows the model's real speed — the reveal does not
 * surge after each chunk and then crawl while the reserve empties.
 */

/** Window over which the arrival speed and the chunk gaps are measured. */
const ARRIVAL_WINDOW_MS = 1200;
/** Bounds of the reserve, as time at the arrival speed. */
const MIN_RESERVE_MS = 90;
const MAX_RESERVE_MS = 450;
/** How hard the speed corrects toward the reserve: the error closes by ~63% in this time. */
const CORRECTION_MS = 350;
/** How fast the reveal speed follows its target. Without it a big chunk is a visible jump. */
const RATE_SMOOTHING_MS = 150;
/** Slowest reveal while text is waiting, so a small backlog never trickles letter by letter. */
export const STREAM_MIN_CPS = 30;
/** After the stream ends the rest drains at this time constant, so the end is not held back. */
export const STREAM_END_LAG_MS = 120;
/**
 * Minimum gap between two renders of the streaming message (~20 Hz on iOS,
 * ~15 Hz on Android). Each render re-splits the message (incrementally,
 * `split-blocks.ts`) and re-parses the tail block into native views: raising
 * Android to 64 ms trims JS-thread pressure while keeping word steps smooth.
 */
export const STREAM_COMMIT_MS = isAndroidRuntime() ? 64 : 48;
/** The last words finish their fade (`reveal-fade.ts`) before the message renders as settled. */
export const STREAM_FADE_MS = REVEAL_FADE_MS;
/**
 * KRTX-2933: text present when a part mounts shows at once; only text that
 * arrives after the mount is typed. A remount (a session switch, list
 * windowing) resumes from the length the part had revealed, unless more than
 * this many chars wait: then it snaps to the received text.
 */
export const RESUME_MAX_BACKLOG = 400;
/** Parts whose revealed length is remembered across remounts, most recent kept. */
export const REVEAL_MEMORY_SIZE = 200;
/** A frame gap longer than this (a stalled main thread) is not budget. */
const MAX_FRAME_MS = 100;

/**
 * A "word" that is only markdown syntax (`##`, `-`, `1.`, `>`, `|`, a fence)
 * renders as an empty block until its first real word arrives. Revealing it
 * together with that word keeps an empty heading or bullet from flashing in.
 */
const SYNTAX_ONLY = /^(?:[#>*+\-|`~=_:]+|\d+[.)])$/;

const isSpace = (ch: string | undefined) => ch === ' ' || ch === '\n' || ch === '\t' || ch === '\r';

/**
 * The end of the reveal for a char `budget` past `from`, on a word boundary.
 *
 * The cut extends to the end of the word it lands in, so a word never shows
 * half-written. While the stream is live the trailing word may still be
 * arriving: the cut stops before it (`final: false`). A syntax-only word
 * pulls the next word in with it (see `SYNTAX_ONLY`).
 */
export function revealCut(text: string, from: number, budget: number, final: boolean): number {
  const len = text.length;
  let cut = Math.min(len, from + Math.max(0, Math.floor(budget)));
  for (;;) {
    while (cut < len && !isSpace(text[cut])) cut++;
    if (cut === len && !final) {
      // The trailing word may be incomplete: back off to the space before it,
      // and past any syntax-only word that would then end the text.
      while (cut > from && !isSpace(text[cut - 1])) cut--;
      for (;;) {
        let end = cut;
        while (end > from && isSpace(text[end - 1])) end--;
        let start = end;
        while (start > from && !isSpace(text[start - 1])) start--;
        if (start === end || !SYNTAX_ONLY.test(text.slice(start, end))) return cut;
        cut = start;
      }
    }
    if (cut >= len) return len;
    let wordStart = cut;
    while (wordStart > from && !isSpace(text[wordStart - 1])) wordStart--;
    if (!SYNTAX_ONLY.test(text.slice(wordStart, cut))) return cut;
    while (cut < len && isSpace(text[cut])) cut++;
  }
}

export interface PacerClock {
  now: () => number;
  requestFrame: (fn: () => void) => unknown;
  cancelFrame: (id: never) => void;
  /** No frames run (a backgrounded app): the pacer shows the text at once. */
  hidden: () => boolean;
}

const defaultClock: PacerClock = {
  now: () => performance.now(),
  requestFrame: (fn) => requestAnimationFrame(fn),
  cancelFrame: (id) => cancelAnimationFrame(id),
  // A backgrounded app runs no frames; its text shows at once on return.
  hidden: () => AppState.currentState === 'background',
};

/**
 * Framework-free so the schedule is unit-tested with a manual clock.
 * `show(text, streaming)` receives every render; `streaming: false` is the
 * one final call once the text is complete and its last word has faded in.
 *
 * - `initial` shows at once.
 * - `push(text, true)` sets a new target. Text that does not extend the shown
 *   text (an edit, a revert) shows at once.
 * - `push(text, false)` ends the stream. The rest drains at the faster end
 *   rate and lands in full, so no text is dropped. A value that was never
 *   streamed shows at once.
 */
export function createStreamPacer(
  show: (text: string, streaming: boolean) => void,
  initial: string,
  clock: PacerClock = defaultClock,
) {
  let target = initial;
  let shown = initial;
  let active = false;
  let streamed = false;
  let settled = true;
  let rate = 0;
  let budget = 0;
  let lastFrameAt = 0;
  let lastCommitAt = -Infinity;
  let drainedAt = 0;
  let frame: unknown = null;
  /** (time, received length) per growth, oldest first, inside `ARRIVAL_WINDOW_MS`. */
  const arrivals: { at: number; len: number }[] = [];

  const emit = (text: string, streaming: boolean) => {
    shown = text;
    settled = !streaming;
    show(text, streaming);
  };
  const stop = () => {
    if (frame !== null) clock.cancelFrame(frame as never);
    frame = null;
  };
  /** Nothing more to reveal right now: the rest is a word still arriving. */
  const parked = () => active && revealCut(target, shown.length, Infinity, false) <= shown.length;

  /** Arrival speed (chars/s) and the largest gap between two chunks (ms). */
  const arrivalStats = (now: number) => {
    while (arrivals.length > 0 && now - arrivals[0].at > ARRIVAL_WINDOW_MS) arrivals.shift();
    if (arrivals.length < 2) return { cps: 0, maxGap: MIN_RESERVE_MS };
    const first = arrivals[0];
    let maxGap = now - arrivals[arrivals.length - 1].at;
    for (let i = 1; i < arrivals.length; i++) maxGap = Math.max(maxGap, arrivals[i].at - arrivals[i - 1].at);
    const cps = ((target.length - first.len) * 1000) / Math.max(now - first.at, 1);
    return { cps, maxGap };
  };

  const tick = () => {
    frame = null;
    const now = clock.now();
    const dt = Math.min(now - lastFrameAt, MAX_FRAME_MS);
    lastFrameAt = now;

    if (shown === target) {
      if (active || settled) return;
      // The last word is still fading in: settle once it has.
      if (now - drainedAt >= STREAM_FADE_MS) return emit(target, false);
      frame = clock.requestFrame(tick);
      return;
    }

    const backlog = target.length - shown.length;
    let desired: number;
    if (active) {
      const { cps, maxGap } = arrivalStats(now);
      const reserve = (cps * Math.min(MAX_RESERVE_MS, Math.max(MIN_RESERVE_MS, maxGap * 1.2))) / 1000;
      desired = Math.max(STREAM_MIN_CPS, cps + ((backlog - reserve) * 1000) / CORRECTION_MS);
      rate += (desired - rate) * Math.min(1, dt / RATE_SMOOTHING_MS);
    } else {
      desired = Math.max(STREAM_MIN_CPS, (backlog * 1000) / STREAM_END_LAG_MS);
      rate = Math.max(rate, desired);
    }
    // Unspent budget is capped at one long frame's worth, so a wait for a
    // word to finish arriving does not bank a burst for afterwards.
    budget = Math.min(budget + (rate * dt) / 1000, (rate * MAX_FRAME_MS) / 1000);

    if (now - lastCommitAt >= STREAM_COMMIT_MS) {
      const cut = revealCut(target, shown.length, budget, !active);
      if (cut > shown.length) {
        budget -= cut - shown.length;
        lastCommitAt = now;
        emit(target.slice(0, cut), true);
        if (shown === target) drainedAt = now;
      }
    }
    if (!parked()) frame = clock.requestFrame(tick);
  };

  const schedule = () => {
    if (frame !== null) return;
    // A restart from rest begins with an empty budget and a fresh frame clock.
    lastFrameAt = clock.now();
    budget = 0;
    frame = clock.requestFrame(tick);
  };

  return {
    push(text: string, isActive: boolean) {
      const grew = text.length > target.length;
      target = text;
      active = isActive;
      if (isActive) streamed = true;
      if (isActive && grew) arrivals.push({ at: clock.now(), len: text.length });
      if (!text.startsWith(shown) || !streamed || clock.hidden()) {
        stop();
        if (text !== shown || settled === isActive) emit(text, isActive);
        return;
      }
      if (text === shown) {
        // Fully revealed. If the stream just ended, let the last word fade first.
        if (!isActive && !settled && frame === null) {
          drainedAt = clock.now();
          schedule();
        }
        return;
      }
      if (!parked()) schedule();
    },
    dispose: stop,
  };
}

/**
 * Revealed length per part (`message_id:block_id`), outside React, so a
 * remount resumes instead of typing the reply again. Insertion order is
 * recency: a write moves the key to the end, the oldest key goes first.
 */
const revealed = new Map<string, number>();

export function rememberReveal(key: string, length: number): void {
  revealed.delete(key);
  revealed.set(key, length);
  if (revealed.size > REVEAL_MEMORY_SIZE) revealed.delete(revealed.keys().next().value as string);
}

/**
 * The text a part shows on its first frame. All of `value`, except a live
 * part this client was already revealing (`key` remembered): it resumes from
 * the remembered length when at most `RESUME_MAX_BACKLOG` chars wait.
 */
export function initialReveal(value: string, active: boolean, key?: string): string {
  const length = key === undefined ? undefined : revealed.get(key);
  if (!active || length === undefined || length > value.length) return value;
  return value.length - length > RESUME_MAX_BACKLOG ? value : value.slice(0, length);
}

/**
 * `value`, revealed at a steady pace while `active`, and whether the message
 * must still render as streaming. That stays true after `active` turns false
 * while the last of the text drains and its last word fades in (a few
 * hundred ms), so the switch to the settled render changes nothing visible.
 *
 * `revealKey` (`message_id:block_id`) remembers the revealed length across
 * remounts (`initialReveal`).
 */
export function useStreamingCadence(
  rawValue: string,
  active: boolean,
  revealKey?: string,
): { text: string; streaming: boolean } {
  // A part's text is typed as a string but arrives from the wire; anything
  // else renders as its string form instead of throwing in `startsWith`.
  const value = typeof rawValue === 'string' ? rawValue : String(rawValue ?? '');
  const [state, setState] = useState(() => {
    const text = initialReveal(value, active, revealKey);
    if (revealKey !== undefined) rememberReveal(revealKey, text.length);
    return { text, streaming: active };
  });
  const pacerRef = useRef<ReturnType<typeof createStreamPacer> | null>(null);
  if (pacerRef.current === null) {
    pacerRef.current = createStreamPacer((text, streaming) => {
      if (revealKey !== undefined) rememberReveal(revealKey, text.length);
      setState({ text, streaming });
    }, state.text);
  }

  useEffect(() => {
    pacerRef.current?.push(value, active);
  }, [value, active]);
  useEffect(() => () => pacerRef.current?.dispose(), []);

  const text = value.startsWith(state.text) ? state.text : value;
  return { text, streaming: active || state.streaming || text !== value };
}

/** Extracts the line ending at `lineEnd`, returning `[line, prevNewlineIndex]`. */
function lineEndingAt(text: string, lineEnd: number): [string, number] {
  const nl = lineEnd > 0 ? text.lastIndexOf('\n', lineEnd - 1) : -1;
  return [text.slice(nl + 1, lineEnd), nl];
}

/**
 * A table is plain text until its separator row (`|---|`) arrives: a header
 * row on its own renders as a paragraph of pipes, then jumps into a table.
 * While streaming, a trailing header row (and a half-written separator) is
 * held back until the separator is complete, so the table appears as a table.
 *
 * Inspects only the last 3 lines via `lastIndexOf('\n')` so cost is O(tail)
 * rather than splitting the entire message on every 48 ms reveal tick.
 */
export function holdBackTableHeader(text: string): string {
  if (text.length === 0) return text;
  const isRow = (line: string | undefined) => line?.trimStart().startsWith('|') ?? false;

  // Step 1: find effective last non-trailing-blank line.
  const nl0 = text.lastIndexOf('\n');
  const rawLast = text.slice(nl0 + 1);
  let endPos = text.length;
  if (rawLast.trim() === '') {
    if (nl0 === -1) return text;
    endPos = nl0;
  }

  const [last, lastPrevNl] = lineEndingAt(text, endPos);
  if (!isRow(last)) return text;

  // `| a | b |` with no table line above it: a header still waiting for its separator.
  const [header, headerPrevNl] = lastPrevNl >= 0 ? lineEndingAt(text, lastPrevNl) : [undefined, -1];
  if (!isRow(header)) {
    return lastPrevNl >= 0 ? text.slice(0, lastPrevNl) : '';
  }

  // A separator still being written under a header that starts the table.
  const [beforeHeader] = headerPrevNl >= 0 ? lineEndingAt(text, headerPrevNl) : [undefined, -1];
  const cells = (line: string) => line.trim().replace(/^\||\|$/g, '').split('|').length;
  const separatorDone = last.trim().endsWith('|') && cells(last) >= cells(header!);
  if (/^\s*\|[\s|:-]*$/.test(last) && !isRow(beforeHeader) && !separatorDone) {
    return headerPrevNl >= 0 ? text.slice(0, headerPrevNl) : '';
  }
  return text;
}
