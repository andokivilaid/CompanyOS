/**
 * The app's own number pad for entering a code: 1 to 9, 0, with Paste at the
 * bottom left and Delete at the bottom right. Bare digits, no key fills; a
 * press shows a round `secondary` highlight.
 *
 * Gesture Handler's `Pressable`: each key tracks its own finger, so two-thumb
 * typing never drops a digit (React Native's responder takes one touch at a
 * time).
 */

import * as React from 'react';
import { StyleSheet, useWindowDimensions, View } from 'react-native';
import { Pressable } from 'react-native-gesture-handler';

import { Text } from '@/components/ui/text';
import { haptics } from '@/lib/haptics';
import { BackspaceIcon, ClipboardIcon } from '@/lib/icons';
import { useThemePalette } from '@/lib/utils/use-theme-palette';

const DIGIT_ROWS = [
  ['1', '2', '3'],
  ['4', '5', '6'],
  ['7', '8', '9'],
] as const;

/** Row pitch: the roomy one, and the one for phones shorter than 700pt. */
const ROW_HEIGHT = 76;
const COMPACT_ROW_HEIGHT = 64;
const COMPACT_BELOW = 700;

interface NumberPadProps {
  onDigit: (digit: string) => void;
  onDelete: () => void;
  onPaste: () => void;
  /** Nothing to delete: the key is hidden and its slot stays. */
  canDelete: boolean;
  disabled?: boolean;
  deleteLabel: string;
  pasteLabel: string;
}

export function NumberPad({
  onDigit,
  onDelete,
  onPaste,
  canDelete,
  disabled = false,
  deleteLabel,
  pasteLabel,
}: NumberPadProps) {
  const { height } = useWindowDimensions();
  const colors = useThemePalette();
  const size = height < COMPACT_BELOW ? COMPACT_ROW_HEIGHT : ROW_HEIGHT;

  const key = (label: string, onPress: () => void, children: React.ReactNode) => (
    <View key={label} style={styles.slot}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{ disabled }}
        disabled={disabled}
        onPress={() => {
          haptics.selection();
          onPress();
        }}
        style={({ pressed }) => [
          styles.key,
          { width: size, height: size, borderRadius: size / 2 },
          pressed && { backgroundColor: colors.secondary },
        ]}>
        {children}
      </Pressable>
    </View>
  );
  const digit = (d: string) =>
    key(
      d,
      () => onDigit(d),
      <Text className="font-roobert-semibold" style={styles.digit} maxFontSizeMultiplier={1.3}>
        {d}
      </Text>
    );

  return (
    <View style={styles.pad}>
      {DIGIT_ROWS.map((row) => (
        <View key={row[0]} style={styles.row}>
          {row.map(digit)}
        </View>
      ))}
      <View style={styles.row}>
        {key(pasteLabel, onPaste, <ClipboardIcon size={24} color={colors.mutedForeground} />)}
        {digit('0')}
        {canDelete ? (
          key(deleteLabel, onDelete, <BackspaceIcon size={26} color={colors.foreground} />)
        ) : (
          <View style={styles.slot} />
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  pad: { width: '100%', maxWidth: 360, alignSelf: 'center' },
  row: { flexDirection: 'row' },
  slot: { flex: 1, alignItems: 'center' },
  key: { alignItems: 'center', justifyContent: 'center' },
  digit: { fontSize: 30, lineHeight: 36, fontVariant: ['tabular-nums'] },
});
