/**
 * The composer's popover: the card (`components/kortix/composer-card.tsx`)
 * with one capped list inside. The question's options (`QuestionPrompt`) and
 * the @/#// suggestions (`SuggestionCard`) draw it, so the floating lists
 * never drift from the composer (`components/kortix/composer.tsx`).
 *
 * On iOS 26 Liquid Glass, outer placement classes (`cardClassName`, e.g.
 * `mx-4 mb-2`) wrap the `LiquidGlass` `ComposerCard` (`radius={24}`,
 * `interactive={false}`) so the glass stays inset to the composer's edges.
 */
import * as React from 'react';
import { ScrollView, View } from 'react-native';

import { ComposerCard, useComposerCardGlass } from './composer-card';

/** About five option rows, then the list scrolls. */
const POPOVER_MAX_HEIGHT = 260;

/** The composer card's capped list: the option/suggestion rows scroll inside the popover card. */
export function ComposerList({ children, ...props }: React.ComponentProps<typeof ScrollView>) {
  return (
    <ScrollView
      style={{ maxHeight: POPOVER_MAX_HEIGHT }}
      keyboardShouldPersistTaps="always"
      showsVerticalScrollIndicator={false}
      {...props}
    >
      {children}
    </ScrollView>
  );
}

/**
 * The composer card floating above the input with one capped list inside
 * (about five option rows, then the list scrolls). `cardClassName` carries
 * the popover's own placement — the margin on the composer's edge, a clip.
 */
export function ComposerPopover({
  cardClassName,
  children,
  ...props
}: React.ComponentProps<typeof ScrollView> & { cardClassName?: string; children: React.ReactNode }) {
  const glass = useComposerCardGlass();
  if (glass) {
    return (
      <View className={cardClassName ? `${cardClassName} rounded-3xl` : 'rounded-3xl'}>
        <ComposerCard className="overflow-hidden">
          <ComposerList {...props}>{children}</ComposerList>
        </ComposerCard>
      </View>
    );
  }
  return (
    <ComposerCard className={cardClassName}>
      <ComposerList {...props}>{children}</ComposerList>
    </ComposerCard>
  );
}
