/**
 * Find in chat: the words of the open session a reader can search, where the
 * query stands in them, and which match they are on.
 *
 * The transcript is virtualized, so matches are counted from the session's data
 * (`findUnits`), never from what is mounted. Each unit has the key of the one
 * component that draws it: a unit reads its own scope (`useFindScope`), so a
 * step to the next match re-renders two messages, not the thread.
 *
 * What counts is what is on screen: the person's prompt and the agent's answer.
 * Work folded behind "Worked for" is not searched, its text is not in the thread.
 */
import { useMemo } from 'react';
import { create } from 'zustand';
import type { SessionLogTurn } from '@kortix/sdk';
import { parseChannelMessage, parsePeerMessagePrompt, parseReminderPrompt, parseTriggerEvent } from '@kortix/shared';

import { assistantSegments } from '@/lib/markdown/setup-links';
import { countFolded, foldForFind } from '@/lib/markdown/text-marks';
import type { Command } from '@/lib/session/runtime-data';
import { agentNoticeOf } from './agent-notice';
import { detectCommandFromText } from './detect-command';
import {
  answeredQuestionCalls,
  commandPromptText,
  inlineContentItems,
  segmentInputBlocks,
  textBlockRevealKey,
  turnBlocks,
  turnHasSteps,
  turnResponse,
  turnSegments,
  turnWorkSplit,
} from './turn-body';
import { commandMessageText, parseUserMessageBlocks } from './user-message';

// ─── What can be searched ────────────────────────────────────────────────────

export interface FindUnit {
  /** The turn's row in the list. */
  turnId: string;
  key: string;
  /** A prompt is plain text; an answer is markdown. */
  kind: 'prompt' | 'answer';
  text: string;
}

export const promptFindKey = (turnId: string): string => `${turnId}:prompt`;
export const answerFindKey = (revealKey: string, segment: number): string => `${revealKey}#${segment}`;

const NONE: ReadonlySet<string> = new Set();

/** The words the person's bubble shows, exactly as it shows them. Empty: no bubble. */
export function promptFindText(user: SessionLogTurn['user'], commands: readonly Command[] | undefined): string {
  for (const block of user.blocks) {
    if (block.type === 'text' && (agentNoticeOf(block.text) || parsePeerMessagePrompt(block.text))) return '';
  }
  const { rawText, content } = parseUserMessageBlocks(user.blocks);
  const special = parseChannelMessage(rawText)?.messageText ?? parseReminderPrompt(rawText)?.prompt ?? parseTriggerEvent(rawText)?.prompt;
  if (special !== undefined) return special;
  const command = detectCommandFromText(rawText, commands as Command[] | undefined);
  return command ? commandMessageText(command.name, command.args).body : content.text;
}

function answerUnits(turn: SessionLogTurn, commands: readonly Command[] | undefined, foldStartedWork: boolean): FindUnit[] {
  const units: FindUnit[] = [];
  const add = (text: string, revealKey: string) => {
    assistantSegments(text, false).forEach((segment, index) => {
      if (segment.type !== 'setup') {
        units.push({ turnId: turn.id, key: answerFindKey(revealKey, index), kind: 'answer', text: segment.text });
      }
    });
  };
  const blocks = turnBlocks(turn);
  const working = turn.live;
  const hasSteps = turnHasSteps(blocks);
  const answered = new Map(answeredQuestionCalls(turn.assistant, NONE).map((call) => [call.id, call]));
  const inline = hasSteps ? null : inlineContentItems(blocks, answered);
  if (inline) {
    for (const item of inline) {
      if (item.type === 'text') add(item.block.text.trim(), textBlockRevealKey(turn.assistant, item.block.id));
    }
    return units;
  }
  const prompt = commandPromptText(turn.user.blocks);
  const command = prompt ? detectCommandFromText(prompt, commands as Command[] | undefined) : undefined;
  if (command && command.source !== 'skill' && !hasSteps) {
    const response = turnResponse({ turn, blocks, working, hasSteps });
    if (response) add(response, `${turn.id}:response`);
    return units;
  }
  const segments = turnSegments(segmentInputBlocks(blocks, answered, false), NONE);
  const folded = new Set(turnWorkSplit(segments, working, foldStartedWork)?.work ?? []);
  for (const segment of segments) {
    if (segment.kind !== 'text' || folded.has(segment)) continue;
    const text = segment.block.text.trim();
    if (text) add(text, textBlockRevealKey(turn.assistant, segment.block.id));
  }
  return units;
}

type Cached = { commands: unknown; fold: boolean; units: FindUnit[] };
const unitCache = new WeakMap<SessionLogTurn, Cached>();

/** One turn's searchable texts, kept until the turn changes. */
function turnFindUnits(turn: SessionLogTurn, commands: readonly Command[] | undefined, fold: boolean): FindUnit[] {
  if (turn.compaction) return [];
  const cached = unitCache.get(turn);
  if (cached && cached.commands === commands && cached.fold === fold) return cached.units;
  const prompt = promptFindText(turn.user, commands);
  const units: FindUnit[] = [
    ...(prompt ? [{ turnId: turn.id, key: promptFindKey(turn.id), kind: 'prompt' as const, text: prompt }] : []),
    ...answerUnits(turn, commands, fold),
  ];
  unitCache.set(turn, { commands, fold, units });
  return units;
}

/** Every searchable text of the session, in reading order. A turn's units are kept until the turn changes. */
export function findUnits(
  turns: readonly SessionLogTurn[],
  commands: readonly Command[] | undefined,
  foldsStartedWork: (turnId: string) => boolean = () => false,
): FindUnit[] {
  return turns.flatMap((turn) => turnFindUnits(turn, commands, foldsStartedWork(turn.id)));
}

// ─── Matches ─────────────────────────────────────────────────────────────────

export interface FindGroup {
  turnId: string;
  key: string;
  count: number;
}

export interface FindPlace {
  turnId: string;
  key: string;
  /** Which match of its unit. */
  ordinal: number;
}

export function totalMatches(groups: readonly FindGroup[]): number {
  return groups.reduce((sum, group) => sum + group.count, 0);
}

/** The match at `index`, counted over the whole session. */
export function placeAt(groups: readonly FindGroup[], index: number): FindPlace | null {
  let left = index;
  if (left < 0) return null;
  for (const group of groups) {
    if (left < group.count) return { turnId: group.turnId, key: group.key, ordinal: left };
    left -= group.count;
  }
  return null;
}

/** Where a place now stands, after messages were added above or below it. -1: gone. */
export function indexOfPlace(groups: readonly FindGroup[], place: FindPlace): number {
  let before = 0;
  for (const group of groups) {
    if (group.key === place.key) return place.ordinal < group.count ? before + place.ordinal : -1;
    before += group.count;
  }
  return -1;
}

/** One frame's share of counting: a long session never holds up the keyboard. */
const SLICE_MS = 8;

/** Counts `query` in every unit, a slice per frame. Returns its cancel. */
export function countMatches(
  units: readonly FindUnit[],
  query: string,
  count: (unit: FindUnit, query: string) => number,
  done: (groups: FindGroup[]) => void,
): () => void {
  const groups: FindGroup[] = [];
  let next = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const slice = () => {
    const until = Date.now() + SLICE_MS;
    while (next < units.length) {
      const unit = units[next++];
      const matches = count(unit, query);
      if (matches > 0) groups.push({ turnId: unit.turnId, key: unit.key, count: matches });
      if (Date.now() >= until && next < units.length) {
        timer = setTimeout(slice, 0);
        return;
      }
    }
    done(groups);
  };
  slice();
  return () => {
    if (timer) clearTimeout(timer);
  };
}

/**
 * What a unit is searched in, folded (`foldForFind`), once its texts were read
 * whole. A unit is kept while its turn is unchanged, so a second query, and a
 * recount while the newest reply streams, read strings instead of markdown.
 */
const unitTexts = new WeakMap<FindUnit, (string | null)[]>();
/** The last query counted in a unit, and its count. */
const unitCounts = new WeakMap<FindUnit, { query: string; count: number }>();

function* searchSteps(
  turns: readonly SessionLogTurn[],
  commands: readonly Command[] | undefined,
  foldsStartedWork: (turnId: string) => boolean,
  query: string,
  textsOf: (unit: FindUnit) => Iterable<string>,
  groups: FindGroup[],
): Generator<void, void, void> {
  const needle = foldForFind(query);
  for (const turn of turns) {
    for (const unit of turnFindUnits(turn, commands, foldsStartedWork(turn.id))) {
      const known = unitCounts.get(unit);
      let count = 0;
      if (known && known.query === query) {
        count = known.count;
      } else {
        const kept = unitTexts.get(unit);
        if (kept) {
          for (const text of kept) count += countFolded(text, needle);
        } else {
          const read: (string | null)[] = [];
          for (const text of textsOf(unit)) {
            const folded = foldForFind(text);
            read.push(folded);
            count += countFolded(folded, needle);
            // A 1 MB message gives the frame back between its blocks.
            yield;
          }
          unitTexts.set(unit, read);
        }
        unitCounts.set(unit, { query, count });
      }
      if (count > 0) groups.push({ turnId: unit.turnId, key: unit.key, count });
    }
    yield;
  }
}

/**
 * Counts `query` over the whole session, a slice per frame: building each
 * turn's units, reading each message's texts (`textsOf`, one block at a time)
 * and counting all yield to the frame. Returns its cancel.
 */
export function countSessionMatches(
  turns: readonly SessionLogTurn[],
  commands: readonly Command[] | undefined,
  foldsStartedWork: ((turnId: string) => boolean) | undefined,
  query: string,
  textsOf: (unit: FindUnit) => Iterable<string>,
  done: (groups: FindGroup[]) => void,
): () => void {
  const groups: FindGroup[] = [];
  const steps = searchSteps(turns, commands, foldsStartedWork ?? (() => false), query, textsOf, groups);
  let timer: ReturnType<typeof setTimeout> | null = null;
  const slice = () => {
    timer = null;
    const until = Date.now() + SLICE_MS;
    for (;;) {
      if (steps.next().done) {
        done(groups);
        return;
      }
      if (Date.now() >= until) {
        timer = setTimeout(slice, 0);
        return;
      }
    }
  };
  slice();
  return () => {
    if (timer) clearTimeout(timer);
    timer = null;
    steps.return();
  };
}

// ─── State ───────────────────────────────────────────────────────────────────

interface FindState {
  /** The session being searched. Null: closed. */
  sessionId: string | null;
  /** The query `groups` answers; it trails what is typed by one count. */
  query: string;
  groups: readonly FindGroup[];
  index: number;
  place: FindPlace | null;
  /** Counts the moves to a match: the match on screen reports its place again. */
  jump: number;
  open: (sessionId: string) => void;
  close: () => void;
  setResults: (query: string, groups: readonly FindGroup[]) => void;
  /** 1: next, -1: previous. Wraps at both ends. */
  step: (by: 1 | -1) => void;
  /** Ask the current match for its place once more: the list has moved under it. */
  recheck: () => void;
}

const CLOSED = { sessionId: null, query: '', groups: [] as readonly FindGroup[], index: -1, place: null };

export const useFindInChat = create<FindState>((set) => ({
  ...CLOSED,
  jump: 0,
  open: (sessionId) => set((state) => (state.sessionId === sessionId ? state : { ...CLOSED, sessionId })),
  close: () => set(CLOSED),
  setResults: (query, groups) =>
    set((state) => {
      if (state.sessionId === null) return state;
      if (totalMatches(groups) === 0) return { query, groups, index: -1, place: null };
      // The same query over a longer session: the reader stays on their match.
      const kept = state.query === query && state.place ? indexOfPlace(groups, state.place) : -1;
      if (kept >= 0) return { groups, index: kept };
      return { query, groups, index: 0, place: placeAt(groups, 0), jump: state.jump + 1 };
    }),
  step: (by) =>
    set((state) => {
      const total = totalMatches(state.groups);
      if (total === 0) return state;
      const index = (state.index + by + total) % total;
      return { index, place: placeAt(state.groups, index), jump: state.jump + 1 };
    }),
  recheck: () => set((state) => (state.place ? { jump: state.jump + 1 } : state)),
}));

/** What one unit highlights. Null: Find in chat is closed, or nothing is typed. */
export function useFindScope(key: string | null): { query: string; active: number | null } | null {
  const query = useFindInChat((state) => (state.sessionId === null ? '' : state.query));
  const active = useFindInChat((state) => (key !== null && state.place?.key === key ? state.place.ordinal : null));
  return useMemo(() => (query ? { query, active } : null), [query, active]);
}
