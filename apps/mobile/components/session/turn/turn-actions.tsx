/**
 * TurnActions — the action bar under a finished assistant turn: Copy, the
 * pages the response read (`TurnSources`) and the ⋯ turn details.
 *
 * Mirrors apps/web `session-chat.tsx` (the `!working` action bar):
 * - `flex items-center gap-0.5`, always visible on a phone (web
 *   `max-md:opacity-100`: hover-to-reveal is a desktop affordance).
 * - Copy is a ghost icon button. On copy the glyph swaps to a check with a
 *   spring (0.3s, no bounce): the outgoing glyph scales to 0.25 and fades, the
 *   incoming one scales from 0.25 and fades in. Web also blurs 4px → 0; React
 *   Native views have no CSS blur, so mobile animates opacity + scale only.
 *   The check reverts after 2s.
 * - Copy renders only when there is a response to copy; the details button
 *   hides itself when the turn has no rows.
 */

import * as React from 'react';
import { View } from 'react-native';
import Reanimated, { useAnimatedStyle, useSharedValue, withSpring } from 'react-native-reanimated';
import * as Clipboard from 'expo-clipboard';
import { genuiToMarkdown } from '@kortix/sdk/genui';

import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { CheckIcon, CopyIcon } from '@/lib/icons';
import type { SessionLogTurn, TurnSource } from '@kortix/sdk';
import { turnDurationMs, turnEndedAt, type TurnMetaCost } from '@/lib/session/turn-meta';
import { THEME } from '@/lib/utils/theme';
import { useTone } from '@/lib/utils/tone';

import { SessionTurnMeta } from './session-turn-meta';
import { TurnSources } from './turn-sources';
import { useReduceMotion } from '@/lib/ui/reduce-motion';

const NO_SOURCES: readonly TurnSource[] = [];

/** How long the check stays before it swaps back to Copy (web: 2000ms). */
const COPIED_MS = 2000;
/** Spring duration for Copy → Check swap (300ms, critically damped). */
const SWAP_SPRING_MS = 300;
const SWAP_SPRING = { duration: SWAP_SPRING_MS, dampingRatio: 1 } as const;
/** Web: `scale: 0.25` at the hidden end of the swap. */
const HIDDEN_SCALE = 0.25;
/** Compact 16pt Keyline icon inside a 32pt (`icon-sm`) button with 44pt vertical touch target. */
const ACTION_ICON_SIZE = 16;
const ACTION_HIT_SLOP = { top: 6, bottom: 6, left: 2, right: 2 } as const;

interface TurnActionsProps {
  /** The response text Copy writes to the clipboard. Empty → no Copy button. */
  response: string;
  /** The turn: the details sheet derives Finished and Duration exactly like
   * web (`sessionTurnEndedAt` / `sessionTurnDurationMs`). */
  turn: SessionLogTurn;
  costInfo?: TurnMetaCost;
  /** The web pages this response read (`deriveTurnSources`). None → no button. */
  sources?: readonly TurnSource[];
}

export function TurnActions({ response, turn, costInfo, sources = NO_SOURCES }: TurnActionsProps) {
  return (
    // `icon-sm` (32pt) buttons with 16pt glyphs and tight `gap-1` spacing; `-ml-2`
    // aligns the 16pt Copy glyph flush with the assistant prose left edge.
    <View className="-ml-2 flex-row items-center gap-1" testID="session-turn-actions">
      {response ? <CopyResponseButton response={response} /> : null}
      <TurnSources sources={sources} />
      <SessionTurnMeta endedAt={turnEndedAt(turn)} durationMs={turnDurationMs(turn)} cost={costInfo} />
    </View>
  );
}

function CopyResponseButton({ response }: { response: string }) {
  const tone = useTone();
  const color = THEME[tone].mutedForeground;
  const reduceMotion = useReduceMotion();
  const [copied, setCopied] = React.useState(false);
  const timerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  // 0 = Copy showing, 1 = Check showing. Starts settled: web `initial={false}`.
  const progress = useSharedValue(0);

  React.useEffect(() => {
    const target = copied ? 1 : 0;
    progress.value = reduceMotion ? target : withSpring(target, SWAP_SPRING);
  }, [copied, progress, reduceMotion]);

  React.useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    },
    [],
  );

  const handleCopy = React.useCallback(async () => {
    // A generative UI block pastes as its markdown, not as OpenUI source.
    await Clipboard.setStringAsync(genuiToMarkdown(response));
    setCopied(true);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setCopied(false), COPIED_MS);
  }, [response]);

  const copyStyle = useAnimatedStyle(() => ({
    opacity: 1 - progress.value,
    transform: [{ scale: 1 - (1 - HIDDEN_SCALE) * progress.value }],
  }));
  const checkStyle = useAnimatedStyle(() => ({
    opacity: progress.value,
    transform: [{ scale: HIDDEN_SCALE + (1 - HIDDEN_SCALE) * progress.value }],
  }));

  return (
    <Button
      variant="ghost"
      size="icon-sm"
      hitSlop={ACTION_HIT_SLOP}
      onPress={handleCopy}
      accessibilityLabel={copied ? 'Copied' : 'Copy response'}
      testID="session-turn-copy">
      <View style={{ width: ACTION_ICON_SIZE, height: ACTION_ICON_SIZE }}>
        <Reanimated.View style={[ABSOLUTE_CENTER, copyStyle]}>
          <Icon as={CopyIcon} size={ACTION_ICON_SIZE} color={color} />
        </Reanimated.View>
        <Reanimated.View style={[ABSOLUTE_CENTER, checkStyle]}>
          <Icon as={CheckIcon} size={ACTION_ICON_SIZE} color={color} />
        </Reanimated.View>
      </View>
    </Button>
  );
}

const ABSOLUTE_CENTER = {
  position: 'absolute',
  top: 0,
  right: 0,
  bottom: 0,
  left: 0,
  alignItems: 'center',
  justifyContent: 'center',
} as const;
