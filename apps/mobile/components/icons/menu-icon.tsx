import Svg, { Path } from 'react-native-svg';

import type { AppIconProps } from '@/lib/icons';

/**
 * The app hamburger: two left-aligned rounded Keyline stroke bars on a 24×24
 * grid (`M4 8.5H20` and `M4 15.5H15`, `strokeWidth={2}`, `strokeLinecap="round"`).
 * Accepts `AppIconProps` (`size`, `color`, `style`) so it plugs directly into
 * `<Icon as={MenuIcon} />`.
 */
export function MenuIcon({ size = 24, color = 'currentColor', style }: AppIconProps) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" color={color} style={style}>
      <Path
        d="M4 8.5H20M4 15.5H15"
        stroke={color}
        strokeWidth={2}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </Svg>
  );
}
