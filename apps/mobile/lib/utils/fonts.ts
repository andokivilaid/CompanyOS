/**
 * Roobert Font Configuration
 * 
 * This file defines all Roobert font variants used in the app.
 * Maps font weights to their corresponding Roobert font files.
 */

import { MONO_FONT_FAMILY } from './mono-font';

export { MONO_FONT_FAMILY };

export const ROOBERT_FONTS = {
  'Roobert-Regular': require('@/assets/font/Roobert/Roobert-Regular.ttf'),
  'Roobert-Medium': require('@/assets/font/Roobert/Roobert-Medium.ttf'),
  'Roobert-SemiBold': require('@/assets/font/Roobert/Roobert-SemiBold.ttf'),
  'Roobert-Italic': require('@/assets/font/Roobert/Roobert-Italic.ttf'),
  'Roobert-SemiBoldItalic': require('@/assets/font/Roobert/Roobert-SemiBoldItalic.ttf'),
  [MONO_FONT_FAMILY]: require('@/assets/font/Roobert/RoobertMono-Regular.ttf'),
};

/**
 * Font family names for use in styles.
 * Unused weights (`light`, `bold`, `heavy`) map to the bundled faces so
 * callers never reference an unbundled font family.
 */
export const FONT_FAMILY = {
  light: 'Roobert-Regular',
  regular: 'Roobert-Regular',
  medium: 'Roobert-Medium',
  semibold: 'Roobert-SemiBold',
  bold: 'Roobert-SemiBold',
  heavy: 'Roobert-SemiBold',
  italic: 'Roobert-Italic',
  semiboldItalic: 'Roobert-SemiBoldItalic',
} as const;

/**
 * Get font family based on font weight
 */
export function getRoobertFont(weight?: 'light' | 'regular' | 'medium' | 'semibold' | 'bold' | 'heavy'): string {
  switch (weight) {
    case 'light':
      return FONT_FAMILY.light;
    case 'medium':
      return FONT_FAMILY.medium;
    case 'semibold':
      return FONT_FAMILY.semibold;
    case 'bold':
      return FONT_FAMILY.bold;
    case 'heavy':
      return FONT_FAMILY.heavy;
    case 'regular':
    default:
      return FONT_FAMILY.regular;
  }
}

