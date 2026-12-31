/**
 * SessionRetryDisplay — the gateway is retrying the turn.
 *
 * Mirrors apps/web `features/session/session-error-banner.tsx`
 * `SessionRetryDisplay`: the shared error row with no status tile (a retry is
 * not a verdict), a spinner, then three registers — title "Retrying in Ns" /
 * "Retrying now" (tabular), the reason in plain words, and the technical record
 * ("Attempt N · provider · code · request", the failure chain) under Details.
 *
 * Web draws its `Loading variant="spokes"` spinner. Mobile's loading rule
 * (apps/mobile/AGENTS.md → Loading) allows only `KortixLoader` or `Skeleton`,
 * so the spinner is `KortixLoader` at the same `size-4`.
 *
 * `useRetrySecondsLeft` ticks the countdown once a second (web
 * session-chat.tsx), so "Retrying in 7s" counts down live.
 */

import { memo, useEffect, useState } from 'react';
import { View, type StyleProp, type ViewStyle } from 'react-native';
import { useTranslation } from 'react-i18next';
import type { GatewayErrorDetails, RetryInfo } from '@kortix/sdk';

import { FirstLine } from '@/components/kortix/first-line';
import { KortixLoader } from '@/components/kortix/kortix-loader';
import { TURN_SPACE } from '@/components/session/tool/shared/styles';
import {
  ErrorDetails,
  ErrorRow,
  ItemContent,
  ItemDescription,
  ItemTitle,
  ITEM_TITLE_TYPE,
} from '@/components/session/turn/error-row';
import { retrySecondsLeft, retryTitle } from '@/lib/session/busy-status';
import { readsAsProse, turnProblem } from '@/lib/session/session-issue';
import { webSpace } from '@/lib/session/user-message';

export interface SessionRetryDisplayProps {
  /** `getRetryMessage(sessionStatus)`. Empty → renders nothing. */
  message: string;
  attempt: number;
  /** `useRetrySecondsLeft(retryInfo)`. */
  secondsLeft: number;
  details?: GatewayErrorDetails;
  style?: StyleProp<ViewStyle>;
}

function SessionRetryDisplayImpl({ message, attempt, secondsLeft, details, style }: SessionRetryDisplayProps) {
  const { t } = useTranslation();
  if (!message) return null;
  const prose = readsAsProse(message);
  return (
    <ErrorRow accessibilityRole="summary" style={style}>
      <FirstLine lineHeight={ITEM_TITLE_TYPE.lineHeight}>
        <KortixLoader customSize={TURN_SPACE.icon} />
      </FirstLine>
      <ItemContent gap={webSpace(1)}>
        <ItemTitle tabular>{retryTitle(secondsLeft)}</ItemTitle>
        <ItemDescription>{prose ? message : t(`turnProblem.${turnProblem(message)}.title`)}</ItemDescription>
        <ErrorDetails text={prose ? undefined : message} leading={`Attempt ${attempt}`} details={details} />
      </ItemContent>
    </ErrorRow>
  );
}

export const SessionRetryDisplay = memo(SessionRetryDisplayImpl);
SessionRetryDisplay.displayName = 'SessionRetryDisplay';

/** Whole seconds until the scheduled retry, re-read every second. 0 without a retry. */
export function useRetrySecondsLeft(retryInfo: Pick<RetryInfo, 'next'> | null | undefined): number {
  const next = retryInfo?.next;
  const [secondsLeft, setSecondsLeft] = useState(() => (next === undefined ? 0 : retrySecondsLeft(next, Date.now())));
  useEffect(() => {
    if (next === undefined) {
      setSecondsLeft(0);
      return;
    }
    const update = () => setSecondsLeft(retrySecondsLeft(next, Date.now()));
    update();
    const timer = setInterval(update, 1000);
    return () => clearInterval(timer);
  }, [next]);
  return secondsLeft;
}
