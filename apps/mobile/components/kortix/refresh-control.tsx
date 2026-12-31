/**
 * AppRefreshControl — themed pull-to-refresh control for lists and scroll views.
 *
 * Applies theme-derived Android `colors` + `progressBackgroundColor` and iOS
 * `tintColor` so pull-to-refresh matches the active light/dark surface on both
 * platforms instead of Android's unthemed default spinner.
 */
import * as React from 'react';
import { RefreshControl, type RefreshControlProps } from 'react-native';

import { useThemePalette } from '@/lib/utils/use-theme-palette';

export type AppRefreshControlProps = RefreshControlProps;

export function AppRefreshControl({
  tintColor,
  colors,
  progressBackgroundColor,
  ...props
}: AppRefreshControlProps) {
  const palette = useThemePalette();
  return (
    <RefreshControl
      tintColor={tintColor ?? palette.mutedForeground}
      colors={colors ?? [palette.mutedForeground]}
      progressBackgroundColor={progressBackgroundColor ?? palette.card}
      {...props}
    />
  );
}
