/**
 * Six rings, one per digit of a code. A ring gives way to its digit as the
 * code is typed; a wrong code turns the rings destructive.
 *
 * `NumberPad` enters the digits. A clear-ink TextInput also covers the row
 * with the system keyboard switched off (`showSoftInputOnFocus={false}`), for
 * a hardware keyboard and a long-press paste.
 */

import * as React from 'react';
import { StyleSheet, TextInput, View } from 'react-native';

import { Text } from '@/components/ui/text';
import { useThemePalette } from '@/lib/utils/use-theme-palette';

export const CODE_LENGTH = 6;

const SLOTS = Array.from({ length: CODE_LENGTH }, (_, i) => i);

/** The digits in `text`, at most one code long. */
export function codeDigits(text: string): string {
  return text.replace(/\D/g, '').slice(0, CODE_LENGTH);
}

interface CodeDotsProps {
  value: string;
  /** Receives digits only, at most `CODE_LENGTH`. */
  onChangeText: (code: string) => void;
  invalid?: boolean;
  editable?: boolean;
  accessibilityLabel?: string;
}

export function CodeDots({
  value,
  onChangeText,
  invalid = false,
  editable = true,
  accessibilityLabel,
}: CodeDotsProps) {
  const colors = useThemePalette();
  return (
    <View style={styles.row}>
      <View
        style={styles.slots}
        accessible={false}
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants">
        {SLOTS.map((i) => (
          <View key={i} style={styles.slot}>
            {value[i] ? (
              <Text className="font-roobert-semibold" style={styles.digit} maxFontSizeMultiplier={1.3}>
                {value[i]}
              </Text>
            ) : (
              <View
                style={[
                  styles.ring,
                  { borderColor: invalid ? colors.destructive : colors.mutedForeground },
                ]}
              />
            )}
          </View>
        ))}
      </View>
      <TextInput
        value={value}
        onChangeText={(text) => onChangeText(codeDigits(text))}
        showSoftInputOnFocus={false}
        autoFocus
        editable={editable}
        keyboardType="number-pad"
        textContentType="oneTimeCode"
        autoComplete="one-time-code"
        // The cursor is invisible: keep it at the end, so Delete always
        // removes the last digit.
        selection={{ start: value.length, end: value.length }}
        caretHidden
        selectionColor="transparent"
        accessibilityLabel={accessibilityLabel}
        style={[StyleSheet.absoluteFill, styles.input]}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignSelf: 'center' },
  slots: { flexDirection: 'row' },
  slot: { width: 32, height: 44, alignItems: 'center', justifyContent: 'center' },
  ring: { width: 13, height: 13, borderRadius: 6.5, borderWidth: 1.5 },
  digit: { fontSize: 26, lineHeight: 32, fontVariant: ['tabular-nums'] },
  // Clear ink, not `opacity: 0`: iOS delivers no touches to a view with alpha
  // below 0.01, so the field could not be long-pressed to paste.
  input: { color: 'transparent', backgroundColor: 'transparent' },
});
