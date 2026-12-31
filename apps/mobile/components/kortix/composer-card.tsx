/**
 * The composer card's shared surfaces: the one card class and the card view.
 * `SessionConnecting` reuses the card for the session failure views,
 * `ComposerStatusPill` draws it as the status row, and the floating popovers
 * (`components/kortix/composer-popover.tsx`) draw it around their capped
 * list — so the surfaces never drift from the composer
 * (`components/kortix/composer.tsx`).
 *
 * On iOS 26 Liquid Glass, `ComposerCard` wraps its surface in `LiquidGlass`
 * (`radius={24}`, `interactive={false}`), matching the composer card itself.
 * `./liquid-glass` is lazy-required on iOS only so Android and lightweight bun
 * test graphs never pull native modules.
 */
import * as React from 'react';
import { Platform, View } from 'react-native';

type LiquidGlassMod = typeof import('./liquid-glass');

const glassMod: LiquidGlassMod | null = (() => {
  if (Platform?.OS !== 'ios') return null;
  try {
    return require('./liquid-glass') as LiquidGlassMod;
  } catch {
    return null;
  }
})();

/** Fixed corner radius matching `rounded-3xl` (24pt) on the composer card. */
export const COMPOSER_CARD_RADIUS = 24;

/**
 * The composer card's surface: corners, hairline border, page colour, inset.
 * A view that takes the composer's slot (the session failure card) uses it so
 * the two never drift.
 */
export const COMPOSER_CARD_CLASS = 'rounded-3xl border border-border bg-background p-2';
const COMPOSER_GLASS_CARD_CLASS = 'rounded-3xl p-2';

/** Reactive Liquid Glass availability for composer-card surfaces. */
export function useComposerCardGlass(): boolean {
  // `glassMod` is constant per platform/runtime, so hook call order never changes.
  return glassMod ? glassMod.useLiquidGlassAvailable() : false;
}

/** The composer card as a view: Liquid Glass on iOS 26, `COMPOSER_CARD_CLASS` elsewhere. */
export function ComposerCard({ className, children }: { className?: string; children: React.ReactNode }) {
  const glass = useComposerCardGlass();
  if (glass && glassMod) {
    const { LiquidGlass } = glassMod;
    return (
      <LiquidGlass radius={COMPOSER_CARD_RADIUS} interactive={false}>
        <View className={className ? `${className} ${COMPOSER_GLASS_CARD_CLASS}` : COMPOSER_GLASS_CARD_CLASS}>
          {children}
        </View>
      </LiquidGlass>
    );
  }
  return <View className={className ? `${className} ${COMPOSER_CARD_CLASS}` : COMPOSER_CARD_CLASS}>{children}</View>;
}
