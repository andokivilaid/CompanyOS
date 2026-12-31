/**
 * SessionBusyIndicator — quiet monochrome status line shown only before a turn
 * has an activity step burst or streaming reply text, or while a retry waits.
 *
 * The status shimmers (`TextShimmer`); a waiting retry is still, since nothing
 * runs. No dot matrix (`SessionDotMatrix`): once tool steps begin, the
 * Signature Work Ledger (`Working ›`) owns progress, and
 * once reply prose streams, no trailing status line competes with the text.
 * It renders nothing without an honest label or clock.
 */

import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { View, type StyleProp, type ViewStyle } from 'react-native';
import type { SessionLogBlock } from '@kortix/sdk';
import { busyStatusText } from '@/lib/session/turn-body';

import { TextShimmer } from '@/components/kortix/text-shimmer';
import { Text } from '@/components/ui/text';
import { FONT_MEDIUM, TURN_TYPE, useTurnPalette } from '@/components/session/tool/shared/styles';
import {
  BUSY_WORKING_LABEL,
  busyStatusLabels,
  statusElapsedFrame,
  statusThrottleDecision,
} from '@/lib/session/busy-status';
import { webSpace } from '@/lib/session/user-message';

interface SessionBusyIndicatorProps {
  /** The live status phrase. Empty draws nothing unless elapsed is present. */
  statusText?: string;
  /** Time on the current status, e.g. "24s". */
  elapsedLabel?: string;
  /** Set while a retry is scheduled ("Waiting to retry"); replaces the label. */
  retryLabel?: string;
  /** Kept for caller compatibility. */
  sessionId?: string;
  style?: StyleProp<ViewStyle>;
}

const STATUS_TYPE = { ...TURN_TYPE.sm, fontFamily: FONT_MEDIUM };

export function SessionStartingRow({ label }: { label: string }) {
  return (
    <View accessibilityLiveRegion="polite" style={{ paddingVertical: webSpace(0.5) }}>
      <TextShimmer variant="muted" numberOfLines={1} style={STATUS_TYPE}>{label}</TextShimmer>
    </View>
  );
}

function SessionBusyIndicatorImpl({ statusText, elapsedLabel, retryLabel, style }: SessionBusyIndicatorProps) {
  const palette = useTurnPalette();
  const retryText = retryLabel?.trim();
  const status = statusText?.trim();
  const elapsed = elapsedLabel?.trim();
  const label = retryText || status;
  if (!label && !elapsed) return null;

  return (
    <View
      testID="session-busy-indicator"
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel={label || elapsed}
      accessibilityLiveRegion="polite"
      style={[
        {
          flexDirection: 'row',
          alignItems: 'center',
          alignSelf: 'stretch',
          minWidth: 0,
          gap: webSpace(1.5),
          paddingVertical: webSpace(0.5),
        },
        style,
      ]}
    >
      {label && !retryText ? (
        <TextShimmer variant="muted" numberOfLines={1} style={STATUS_TYPE}>
          {label}
        </TextShimmer>
      ) : label ? (
        <Text
          variant="muted"
          numberOfLines={1}
          style={[
            TURN_TYPE.sm,
            {
              flexShrink: 1,
              fontFamily: FONT_MEDIUM,
              color: palette.mutedForeground,
            },
          ]}
        >
          {label}
        </Text>
      ) : null}
      {!retryText && elapsed ? (
        <Text
          variant="muted"
          style={[
            TURN_TYPE.sm,
            {
              flexShrink: 0,
              fontFamily: FONT_MEDIUM,
              color: palette.mutedForeground,
              fontVariant: ['tabular-nums'],
            },
          ]}
        >
          {elapsed}
        </Text>
      ) : null}
    </View>
  );
}

export const SessionBusyIndicator = memo(SessionBusyIndicatorImpl);
SessionBusyIndicator.displayName = 'SessionBusyIndicator';

/**
 * Web session-chat.tsx's busy status for one turn:
 * - the SDK's activity line (`busyStatusText`) only once the turn has an assistant message;
 * - a new status applies at most once per 2.5s, measured from mount;
 * - after 20s on one status, `elapsedLabel` carries the time and the phrase
 *   drops its trailing ellipsis.
 *
 * Pass the result straight to `SessionBusyIndicator`.
 */
export function useTurnBusyStatus({
  blocks,
  working,
  hasAssistantContent,
}: {
  /** Every reply block of the turn, reasoning included (its text never shows). */
  blocks: ReadonlyArray<SessionLogBlock>;
  working: boolean;
  hasAssistantContent: boolean;
}): { statusText: string | undefined; elapsedLabel: string | undefined } {
  const rawStatus = useMemo(
    () => (working && hasAssistantContent ? busyStatusText(blocks) : ''),
    [blocks, working, hasAssistantContent],
  );
  const [mountedAt] = useState(() => Date.now());
  const lastChangeRef = useRef(mountedAt);
  const blocksRef = useRef(blocks);
  blocksRef.current = blocks;
  const [throttledStatus, setThrottledStatus] = useState('');

  useEffect(() => {
    const decision = statusThrottleDecision({
      rawStatus,
      throttledStatus,
      lastChangeAtMs: lastChangeRef.current,
      nowMs: Date.now(),
    });
    if (decision.type === 'keep') return;
    if (decision.type === 'apply') {
      setThrottledStatus(rawStatus);
      lastChangeRef.current = Date.now();
      return;
    }
    const timer = setTimeout(() => {
      setThrottledStatus(busyStatusText(blocksRef.current));
      lastChangeRef.current = Date.now();
    }, decision.delayMs);
    return () => clearTimeout(timer);
  }, [blocks, rawStatus, throttledStatus]);

  const [elapsedState, setElapsedState] = useState(() =>
    statusElapsedFrame(undefined, { status: throttledStatus, working, nowMs: Date.now() }),
  );
  useEffect(() => {
    const update = () =>
      setElapsedState((previous) =>
        statusElapsedFrame(previous, { status: throttledStatus, working, nowMs: Date.now() }),
      );
    update();
    if (!working) return;
    const timer = setInterval(update, 1000);
    return () => clearInterval(timer);
  }, [working, throttledStatus]);

  const elapsedMs =
    elapsedState.status === throttledStatus && elapsedState.working === working ? elapsedState.elapsedMs : 0;
  const { phrase, elapsedLabel } = busyStatusLabels({ throttledStatus, working, elapsedMs });
  return { statusText: phrase || rawStatus || (working ? BUSY_WORKING_LABEL : undefined), elapsedLabel };
}
