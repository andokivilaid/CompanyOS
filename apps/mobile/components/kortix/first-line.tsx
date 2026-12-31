import type { ReactNode } from 'react';
import { useWindowDimensions, View } from 'react-native';

/**
 * Holds an icon, dot or spinner beside text that can wrap: as tall as the
 * text's first line at the person's text size, with the mark in its middle.
 */
export function FirstLine({ lineHeight, children }: { lineHeight: number; children: ReactNode }) {
  const { fontScale } = useWindowDimensions();
  return (
    <View
      style={{
        height: lineHeight * (fontScale || 1),
        alignSelf: 'flex-start',
        justifyContent: 'center',
        flexShrink: 0,
      }}>
      {children}
    </View>
  );
}
