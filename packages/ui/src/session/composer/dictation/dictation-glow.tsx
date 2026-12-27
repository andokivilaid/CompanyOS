'use client';

import { memo, useMemo } from 'react';
import { VoiceBeam } from 'voice-glow';

import { useIsDark } from '../../../hooks/use-is-dark';
import { useReducedMotion } from '../../../lib/reduced-motion';
import { cn } from '../../../lib/utils';
import { RING_BLUE, useWallpaperPalette } from './voice-palette';

/**
 * Seven glow lobes (centre first, then pairs outward) and the band from a
 * palette ordered faint edge → core: the core sits in the centre and the
 * fainter colours spread to the sides, like the wallpaper's own shape.
 */
function glowColors(palette: readonly string[]) {
  const coreFirst = [...palette].reverse();
  const at = (i: number) => coreFirst[Math.min(coreFirst.length - 1, i)]!;
  return {
    colors: Array.from({ length: 7 }, (_, lobe) => at(Math.ceil(lobe / 2))),
    bandColors: { core: at(0), above: at(1), mid: at(2), below: at(coreFirst.length - 1) },
  };
}

/** On light the glow stays low so the bars keep their contrast. */
const LIGHT_TUNING = { reach: 1.2, innerOpacity: 0.6, bloomOpacity: 0.5, bandStrength: 1 };
/** On dark, sustained speech otherwise blooms into a bright patch over half the card. */
const DARK_TUNING = { reach: 1.2, innerOpacity: 0.6, bloomOpacity: 0.5 };

/**
 * The composer card's voice glow: light that rises from the card's bottom
 * edge with the speaker's level while a dictation take runs (`voice-glow`).
 * It fills the card behind its content, takes no pointer events, and runs no
 * animation frame while `active` is false. Reduced motion draws nothing.
 */
// Memoized: the meter re-renders the card every 60 ms, and VoiceBeam rebuilds its stylesheet on render.
export const DictationGlow = memo(function DictationGlow({
  active,
  level,
  radiusClassName,
}: {
  active: boolean;
  /** The microphone level now, 0..1. Sampled once per frame, no re-render. */
  level: () => number;
  /** The card's own corner class, so the glow's edge stroke follows it. */
  radiusClassName: string;
}) {
  const dark = useIsDark();
  const wallpaperPalette = useWallpaperPalette(dark);
  const palette = useMemo(() => glowColors(wallpaperPalette ?? RING_BLUE), [wallpaperPalette]);
  const reduceMotion = useReducedMotion();
  if (reduceMotion) return null;
  return (
    <VoiceBeam
      aria-hidden
      active={active}
      level={level}
      theme={dark ? 'dark' : 'light'}
      // The wallpaper's colours, held still: a hue drift would wander off them.
      staticColors
      colors={palette.colors}
      bandColors={palette.bandColors}
      {...(dark ? DARK_TUNING : LIGHT_TUNING)}
      // Behind the card's content (`z-[1]`), above its background.
      style={{ position: 'absolute', inset: 0, zIndex: 0, pointerEvents: 'none' }}
    >
      <div className={cn('size-full', radiusClassName)} />
    </VoiceBeam>
  );
});
