/**
 * Find in chat on the session page: the search pill that takes the header's
 * place, and the scroll that brings the current match into view. State and
 * matching are in `lib/session/find-in-chat.ts`; the highlight itself is drawn
 * by the text (`FindUnit` → `MarkedText`, and the user bubble).
 */
import * as React from 'react';
import { BackHandler, Dimensions, Keyboard, Pressable, View, type FlatList } from 'react-native';
import Animated, { FadeIn, FadeOut } from 'react-native-reanimated';
import { useReduceMotion } from '@/lib/ui/reduce-motion';
import { useTranslation } from 'react-i18next';
import type { SessionLogTurn } from '@kortix/sdk';

import { LiquidGlass, useLiquidGlassAvailable } from '@/components/kortix/liquid-glass';
import { FindReporterContext, FindScopeContext } from '@/components/markdown/marked-text';
import { eachMarkdownText } from '@/components/markdown/markdown-parse';
import { Icon } from '@/components/ui/icon';
import { Input } from '@/components/ui/input';
import { Text } from '@/components/ui/text';
import { haptics } from '@/lib/haptics';
import { CaretDownIcon, CaretUpIcon, MagnifyingGlassIcon, XIcon, type AppIcon } from '@/lib/icons';
import { countSessionMatches, totalMatches, useFindInChat, useFindScope, type FindUnit as Unit } from '@/lib/session/find-in-chat';
import type { Command } from '@/lib/session/runtime-data';

/** Highlights the query in one piece of the transcript. `id` is its `FindUnit.key`. */
export function FindUnit({ id, children }: { id: string | null; children: React.ReactNode }) {
  return <FindScopeContext.Provider value={useFindScope(id)}>{children}</FindScopeContext.Provider>;
}

/** What a unit is searched in: a prompt's words, an answer's blocks as a reader sees them. */
const textsOf = (unit: Unit): Iterable<string> => (unit.kind === 'prompt' ? [unit.text] : eachMarkdownText(unit.text));

/** Typing rests this long before the session is searched. */
const TYPING_REST_MS = 90;
/** The session changed under a finished count (a reply streams): count again after this. */
const RECOUNT_MS = 250;
/** The menu that opened the bar gives the keyboard back only once it has closed. */
const FOCUS_AFTER_MENU_MS = 380;
const BAR_RADIUS = 24;
const ENTER = FadeIn.duration(180);
const EXIT = FadeOut.duration(130);

export function FindInChatBar({
  turns,
  commands,
  foldsStartedWork,
}: {
  turns: readonly SessionLogTurn[];
  commands?: readonly Command[];
  /** The turn's agent rows fold too (`AgentRunRowProps.foldStartedWork`). */
  foldsStartedWork?: (turnId: string) => boolean;
}) {
  const { t } = useTranslation();
  const glassy = useLiquidGlassAvailable();
  const [typed, setTyped] = React.useState('');
  const query = typed.trim();
  const { setResults, step, close } = useFindInChat.getState();
  const total = useFindInChat((state) => totalMatches(state.groups));
  const index = useFindInChat((state) => state.index);
  const answered = useFindInChat((state) => state.query === query);

  // A streaming reply changes `turns` every ~64 ms, faster than typing rests:
  // the session data is read through a ref, and a change never cancels a count
  // under way. It counts again once that one is done; unchanged messages keep
  // their counts, so only the growing reply is read again.
  const data = React.useRef({ turns, commands, foldsStartedWork });
  data.current = { turns, commands, foldsStartedWork };
  const dataChanged = React.useRef<(() => void) | null>(null);
  React.useEffect(() => {
    if (!query) {
      setResults('', []);
      return;
    }
    let cancel: (() => void) | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let counted: typeof data.current | null = null;
    const changedSince = (then: typeof data.current | null) =>
      !then ||
      then.turns !== data.current.turns ||
      then.commands !== data.current.commands ||
      then.foldsStartedWork !== data.current.foldsStartedWork;
    const later = (ms: number) => {
      if (timer === null && cancel === null) timer = setTimeout(count, ms);
    };
    const count = () => {
      timer = null;
      const snapshot = data.current;
      counted = snapshot;
      let finished = false;
      const stop = countSessionMatches(snapshot.turns, snapshot.commands, snapshot.foldsStartedWork, query, textsOf, (groups) => {
        finished = true;
        cancel = null;
        setResults(query, groups);
        if (changedSince(counted)) later(RECOUNT_MS);
      });
      if (!finished) cancel = stop;
    };
    timer = setTimeout(count, TYPING_REST_MS);
    dataChanged.current = () => {
      if (counted !== null && changedSince(counted)) later(RECOUNT_MS);
    };
    return () => {
      dataChanged.current = null;
      if (timer) clearTimeout(timer);
      cancel?.();
    };
  }, [query, setResults]);
  React.useEffect(() => {
    dataChanged.current?.();
  }, [turns, commands, foldsStartedWork]);

  const inputRef = React.useRef<React.ComponentRef<typeof Input>>(null);
  React.useEffect(() => {
    const timer = setTimeout(() => inputRef.current?.focus(), FOCUS_AFTER_MENU_MS);
    return () => clearTimeout(timer);
  }, []);
  // Android's Back closes the search, not the session. Leaving the page closes it too.
  React.useEffect(() => {
    const back = BackHandler.addEventListener('hardwareBackPress', () => {
      close();
      return true;
    });
    return () => {
      back.remove();
      close();
    };
  }, [close]);

  const move = (by: 1 | -1) => {
    haptics.selection();
    step(by);
  };
  const status = !query || !answered ? null : total > 0 ? t('findInChat.position', { index: index + 1, total }) : t('findInChat.none');

  const row = (
    <View className="h-12 flex-row items-center pl-4 pr-1.5">
      <Icon as={MagnifyingGlassIcon} size={20} className="text-muted-foreground" />
      <Input
        ref={inputRef}
        value={typed}
        onChangeText={setTyped}
        placeholder={t('findInChat.title')}
        accessibilityLabel={t('findInChat.title')}
        autoFocus
        autoCorrect={false}
        autoCapitalize="none"
        returnKeyType="search"
        // Search moves on to the next match, like the ↓ button; the keyboard stays.
        blurOnSubmit={false}
        onSubmitEditing={() => (total > 0 ? move(1) : undefined)}
        className="ml-2.5 h-full flex-1 rounded-none bg-transparent px-0"
      />
      {status ? (
        <Text accessibilityLiveRegion="polite" className="px-2 text-[15px] tabular-nums text-muted-foreground" numberOfLines={1}>
          {status}
        </Text>
      ) : null}
      <BarButton icon={CaretDownIcon} label={t('findInChat.next')} disabled={total === 0} onPress={() => move(1)} />
      <BarButton icon={CaretUpIcon} label={t('findInChat.previous')} disabled={total === 0} onPress={() => move(-1)} />
      <BarButton
        icon={XIcon}
        label={t('findInChat.close')}
        onPress={() => {
          Keyboard.dismiss();
          close();
        }}
      />
    </View>
  );

  return (
    <Animated.View entering={ENTER} exiting={EXIT} className="flex-1">
      {glassy ? (
        <LiquidGlass radius={BAR_RADIUS} interactive={false}>
          {row}
        </LiquidGlass>
      ) : (
        <View className="rounded-full border border-border bg-card">{row}</View>
      )}
    </Animated.View>
  );
}

function BarButton({ icon, label, disabled, onPress }: { icon: AppIcon; label: string; disabled?: boolean; onPress: () => void }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: !!disabled }}
      disabled={disabled}
      onPress={onPress}
      hitSlop={{ top: 4, bottom: 4 }}
      className={`h-10 w-9 items-center justify-center active:opacity-50${disabled ? ' opacity-35' : ''}`}>
      <Icon as={icon} size={20} className="text-foreground" />
    </Pressable>
  );
}

// ─── Scroll ──────────────────────────────────────────────────────────────────

/** A row that is mounted answers with its place well before this. */
const ANSWER_MS = 140;
/** Rows above settle to their real heights: look again. */
const RECHECK_MS = 220;
const MAX_TRIES = 12;
/** Space kept between the match and the header above or the keyboard below. */
const EDGE = 28;
/** The match rests this far down the free space. */
const REST = 0.3;

export type ScrollToIndexFailure = { index: number; averageItemLength: number };

/**
 * Wraps the session's list. On each move to a match, the match's own text says
 * where it is (`FindReporterContext`). A match in a row the list has not
 * mounted cannot answer, so the list first goes to that row.
 */
export function FindScroll({
  listRef,
  turnsRef,
  offsetRef,
  top,
  anchorOf,
  onMove,
  failureRef,
  children,
}: {
  listRef: React.RefObject<FlatList | null>;
  turnsRef: React.RefObject<readonly SessionLogTurn[]>;
  /** The list's scroll offset. */
  offsetRef: React.RefObject<number>;
  /** Where the header ends, in the window. */
  top: number;
  /** The row that draws a folded turn. */
  anchorOf?: (turnId: string) => string | undefined;
  /** The page is about to be scrolled: it stops following the end. */
  onMove?: () => void;
  /** The list's `onScrollToIndexFailed`. */
  failureRef: React.RefObject<((failure: ScrollToIndexFailure) => boolean) | null>;
  children: React.ReactNode;
}) {
  const reduceMotion = useReduceMotion();
  const jump = useFindInChat((state) => (state.place ? state.jump : 0));
  const pending = React.useRef<{ key: string; answered: boolean; far: boolean; tries: number } | null>(null);
  const timers = React.useRef<ReturnType<typeof setTimeout>[]>([]);
  const clear = React.useCallback(() => {
    timers.current.forEach(clearTimeout);
    timers.current = [];
  }, []);
  const latest = React.useRef({ top, anchorOf, onMove, reduceMotion });
  latest.current = { top, anchorOf, onMove, reduceMotion };

  const goToRow = React.useCallback(
    (turnId: string) => {
      const target = latest.current.anchorOf?.(turnId) ?? turnId;
      const index = turnsRef.current.findIndex((turn) => turn.id === target);
      const state = pending.current;
      if (index < 0 || !state || state.tries++ >= MAX_TRIES) return;
      state.far = true;
      listRef.current?.scrollToIndex({ index, animated: false, viewOffset: latest.current.top + EDGE });
      timers.current.push(
        setTimeout(() => {
          if (pending.current === state && !state.answered) goToRow(turnId);
        }, ANSWER_MS),
      );
    },
    [listRef, turnsRef],
  );

  React.useEffect(() => {
    clear();
    const place = useFindInChat.getState().place;
    if (jump === 0 || !place) {
      pending.current = null;
      return;
    }
    const id = `${place.key}#${place.ordinal}`;
    const before = pending.current;
    // A recheck of the same match keeps its count of tries.
    pending.current = { key: id, answered: false, far: false, tries: before?.key === id && before.far ? before.tries : 0 };
    const state = pending.current;
    latest.current.onMove?.();
    timers.current.push(
      setTimeout(() => {
        if (pending.current === state && !state.answered) goToRow(place.turnId);
      }, ANSWER_MS),
    );
    return clear;
  }, [jump, clear, goToRow]);

  React.useEffect(() => {
    failureRef.current = ({ index, averageItemLength }) => {
      if (!pending.current) return false;
      // Not measured yet: go near it, and the pending timer asks again.
      listRef.current?.scrollToOffset({ offset: Math.max(0, averageItemLength * index), animated: false });
      return true;
    };
    return () => {
      failureRef.current = null;
    };
  }, [failureRef, listRef]);

  const report = React.useMemo(() => {
    if (jump === 0) return null;
    return (windowY: number) => {
      const state = pending.current;
      if (!state || state.answered) return;
      state.answered = true;
      const from = latest.current.top + EDGE;
      const to = Dimensions.get('window').height - (Keyboard.metrics()?.height ?? 0) - EDGE * 2;
      if (windowY < from || windowY > to) {
        const offset = Math.max(0, offsetRef.current + windowY - (from + (to - from) * REST));
        latest.current.onMove?.();
        listRef.current?.scrollToOffset({ offset, animated: !state.far && !latest.current.reduceMotion });
      }
      if (state.far && state.tries < MAX_TRIES) {
        timers.current.push(setTimeout(() => useFindInChat.getState().recheck(), RECHECK_MS));
      }
    };
  }, [jump, listRef, offsetRef]);

  return <FindReporterContext.Provider value={report}>{children}</FindReporterContext.Provider>;
}
