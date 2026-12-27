/**
 * RiskSignal — a change request's risk as four signal bars (web parity:
 * `RiskSignal` in `packages/ui/src/workspace/review/review-center.tsx`).
 * More and warmer bars, more risk: 1 blue = none, 2 green = low, 3 orange =
 * medium, 4 red = high. Unfilled bars are neutral. A finished change draws its
 * filled bars in the muted ink: colour marks only what still waits on you.
 *
 * `md` is 20pt square, the size of the review list's row icon. `sm` is 12pt,
 * inside the detail sheet's risk badge.
 */
import * as React from 'react';
import { View } from 'react-native';
import type { ReviewItemRisk } from '@kortix/sdk';

import { RISK_BAR_COUNT, riskSignal } from '@/lib/review/review-risk';
import { THEME, withAlpha } from '@/lib/utils/theme';
import { useTone } from '@/lib/utils/tone';

const SIZES = {
  md: { box: 20, bar: 3, gap: 2, pad: 2, heights: [6, 9, 12, 15] },
  sm: { box: 12, bar: 2, gap: 1, pad: 1, heights: [3, 5, 7, 9] },
} as const;

export function RiskSignal({
  risk,
  pending,
  accessibilityLabel,
  size = 'md',
}: {
  risk: ReviewItemRisk;
  pending: boolean;
  accessibilityLabel?: string;
  size?: keyof typeof SIZES;
}) {
  const box = SIZES[size];
  const scheme = useTone();
  const { bars, tone } = riskSignal(risk);
  const filled = pending ? THEME.accent[scheme][tone] : THEME[scheme].mutedForeground;
  const empty = withAlpha(THEME[scheme].foreground, 0.15);
  return (
    <View
      accessible={!!accessibilityLabel}
      accessibilityRole="image"
      accessibilityLabel={accessibilityLabel}
      style={{
        width: box.box,
        height: box.box,
        flexDirection: 'row',
        alignItems: 'flex-end',
        justifyContent: 'center',
        gap: box.gap,
        paddingBottom: box.pad,
      }}>
      {Array.from({ length: RISK_BAR_COUNT }, (_, index) => (
        <View
          key={index}
          style={{
            width: box.bar,
            height: box.heights[index],
            borderRadius: 1,
            backgroundColor: index < bars ? filled : empty,
          }}
        />
      ))}
    </View>
  );
}
