/**
 * Settled turn's work row (`Worked 42s ›`): the shared `LedgerLine`. Tapping opens the activity sheet.
 */

import { Pressable, StyleSheet } from 'react-native';
import { workedForLabel } from '@kortix/sdk';
import { CaretDownIcon, CaretRightIcon } from '@/lib/icons';
import { TURN_SPACE, useTurnPalette } from '@/components/session/tool/shared/styles';
import { LedgerLine } from './ledger-line';

export function WorkRow({
  label,
  durationMs,
  open,
  onPress,
}: {
  /** The row's words in place of "Worked …": an agent run's (`sessionLogAgentRunLabel`, KRTX-4732). */
  label?: string;
  /** `turnDurationMs(turn)`; `null` reads "Worked". */
  durationMs: number | null;
  /** An agent run's fold state. Omitted: the row opens the activity sheet (`onPress`). */
  open?: boolean;
  onPress: () => void;
}) {
  const palette = useTurnPalette();
  const text = (label ?? workedForLabel(durationMs)).replace(/^Worked\s+for\s+/, 'Worked ');

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={text}
      accessibilityState={open === undefined ? undefined : { expanded: open }}
      accessibilityHint={open === undefined ? 'Opens the activity' : undefined}
      hitSlop={WORK_ROW_HIT_SLOP}
      onPress={onPress}
      className="active:opacity-60"
      style={
        open && {
          paddingBottom: TURN_SPACE.gap2,
          borderBottomWidth: StyleSheet.hairlineWidth,
          borderBottomColor: palette.border,
        }
      }
    >
      <LedgerLine caret={open ? CaretDownIcon : CaretRightIcon} text={text} />
    </Pressable>
  );
}

/** Expands the 20pt summary row to a >=44pt vertical touch target. */
const WORK_ROW_HIT_SLOP = { top: 12, bottom: 12 } as const;
