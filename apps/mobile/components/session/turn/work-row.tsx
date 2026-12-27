/**
 * The "Worked for 2m 14s" row over a settled turn's work (KRTX-2113).
 *
 * Same shape as web `packages/ui/src/session/turn/turn-work-accordion.tsx`:
 * the label (`text-sm text-muted-foreground/70`), a trailing caret
 * (`size-3.5 text-muted-foreground/40`).
 *
 * A turn's own row never expands its work inline: without `open` it is a
 * button that opens the activity sheet with the turn's steps (`SessionTurn`
 * → `showWork`), and the caret always points right. Only an agent run's row
 * (`label`, KRTX-4732) still folds in place, because it folds other turns'
 * reports, not steps: with `open`, a full-width hairline under the opened row
 * marks where the work starts. Instant, no fold animation.
 */

import { Pressable, StyleSheet } from 'react-native';
import { workedForLabel } from '@kortix/sdk';
import { Text } from '@/components/ui/text';
import { CaretDownIcon, CaretRightIcon } from '@/lib/icons';
import { TURN_SPACE, TURN_TYPE, useTurnPalette } from '@/components/session/tool/shared/styles';

export function WorkRow({
  label,
  durationMs,
  open,
  onPress,
}: {
  /** The row's words in place of "Worked for …": an agent run's (`sessionLogAgentRunLabel`, KRTX-4732). */
  label?: string;
  /** `turnDurationMs(turn)`; `null` reads "Worked". */
  durationMs: number | null;
  /** An agent run's fold state. Omitted: the row opens the activity sheet (`onPress`). */
  open?: boolean;
  onPress: () => void;
}) {
  const palette = useTurnPalette();
  const Caret = open ? CaretDownIcon : CaretRightIcon;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={open === undefined ? undefined : { expanded: open }}
      accessibilityHint={open === undefined ? 'Opens the activity' : undefined}
      hitSlop={{ top: 6 }}
      onPress={onPress}
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        gap: TURN_SPACE.gap2,
        ...(open && {
          paddingBottom: TURN_SPACE.gap2,
          borderBottomWidth: StyleSheet.hairlineWidth,
          borderBottomColor: palette.border,
        }),
      }}
    >
      <Text variant="muted" numberOfLines={1} style={[TURN_TYPE.sm, TABULAR, { flexShrink: 1, color: palette.muted70 }]}>
        {label ?? workedForLabel(durationMs)}
      </Text>
      <Caret size={TURN_SPACE.caret} color={palette.muted40} />
    </Pressable>
  );
}

const TABULAR = { fontVariant: ['tabular-nums' as const] };
