/**
 * SessionBusyIndicator — the working row under a live turn.
 *
 * Mirrors the web busy row: dot matrix + static status label (no invented
 * default, no rolling animation), elapsed label in its own span, retry label
 * replacing the phrase. It renders nothing without an honest label/clock.
 * `useTurnBusyStatus` supplies the throttled activity phrase and fallback.
 */

import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { View, type StyleProp, type ViewStyle } from 'react-native';
import type { SessionLogBlock } from '@kortix/sdk';
import { busyStatusText } from '@/lib/session/turn-body';

import { Text } from '@/components/ui/text';
import { SessionDotMatrix } from '@/components/session/dot-matrix/session-dot-matrix';
import { TURN_TYPE, useTurnPalette } from '@/components/session/tool/shared/styles';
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
  /** Time on the current status, e.g. "24s". Never fold it into `statusText`. */
  elapsedLabel?: string;
  /** Set while a retry is scheduled ("Waiting to retry"); replaces the label. */
  retryLabel?: string;
  /** Keys the dot-matrix glyph. */
  sessionId?: string;
  style?: StyleProp<ViewStyle>;
}

export function SessionStartingRow({ label }: { label: string }) {
  return (
    <View accessibilityLiveRegion="polite" style={{ paddingVertical: webSpace(0.5) }}>
      <Text variant="muted" style={TURN_TYPE.sm}>{label}</Text>
    </View>
  );
}

function SessionBusyIndicatorImpl({ statusText, elapsedLabel, retryLabel, sessionId, style }: SessionBusyIndicatorProps) {
  const palette = useTurnPalette();
  const retryText = retryLabel?.trim();
  const status = statusText?.trim();
  const elapsed = elapsedLabel?.trim();
  const label = retryText || status;
  const mutedLine = [TURN_TYPE.sm, { color: palette.muted70, fontVariant: ['tabular-nums' as const] }];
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
      <SessionDotMatrix sessionId={sessionId} size={14} />
      <View style={{ flex: 1, minWidth: 0 }}>
        {retryText ? (
          <Text variant="muted" numberOfLines={1} style={mutedLine}>
            {label}
          </Text>
        ) : (
          <View style={{ flexDirection: 'row', alignItems: 'center', minWidth: 0, gap: webSpace(1.5) }}>
            {label ? (
              <View style={{ flex: 1, minWidth: 0, height: TURN_TYPE.sm.lineHeight, overflow: 'hidden' }}>
                <Text variant="muted" style={[TURN_TYPE.sm, { color: palette.mutedForeground }]} numberOfLines={1}>
                  {label}
                </Text>
              </View>
            ) : null}
            {elapsed ? (
              <Text variant="muted" style={[mutedLine, { flexShrink: 0 }]}>
                {elapsed}
              </Text>
            ) : null}
          </View>
        )}
      </View>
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
    // Only a working turn shows the line: a settled turn skips the whole-turn scan.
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
