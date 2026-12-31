/**
 * The project home's suggestion rows (Jay, 2026-12-21): up to four rows above
 * the composer, one per connected connector: its 22pt logo and a one- or
 * two-line title. No cards, no borders: the rows sit on the page.
 *
 * Connectors only (Jay, 2026-12-24): no default prompts, no skeleton. Home
 * shows the rows when `useHomeSuggestions` has any, else the Kortix logo.
 */
import * as React from 'react';
import { AppState, Pressable, View } from 'react-native';
import Animated, { FadeIn, FadeOut } from 'react-native-reanimated';
import { useFocusEffect } from 'expo-router/react-navigation';

import { ConnectorAppMark } from '@/components/session/connector-handshake';
import { Text } from '@/components/ui/text';
import { haptics } from '@/lib/haptics';
import { useConnectors } from '@/lib/projects/hooks';
import { isConnectorConnected } from '@/lib/session/connector-handoff';
import { buildHomeSuggestions, type HomeSuggestion } from '@/lib/session/home-suggestions';
import mobileType from '@/lib/ui/type-scale.json';

const MARK_SIZE = 22;
const ROW_STAGGER_MS = 45;

function newSeed(): number {
  return Math.floor(Math.random() * 2 ** 31);
}

/**
 * The shuffle's seed: new each time the project home
 * comes into view, and each time the app returns to the
 * foreground. It never changes while the rows sit on screen, so a refetch or
 * a re-render does not move them.
 */
function useShuffleSeed(): number {
  const [seed, setSeed] = React.useState(newSeed);
  // The first focus is the mount itself: it already has a fresh seed.
  const focusedOnce = React.useRef(false);
  useFocusEffect(
    React.useCallback(() => {
      if (focusedOnce.current) setSeed(newSeed());
      focusedOnce.current = true;
    }, []),
  );
  React.useEffect(() => {
    let last = AppState.currentState;
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active' && last !== 'active') setSeed(newSeed());
      last = state;
    });
    return () => sub.remove();
  }, []);
  return seed;
}

/**
 * The rows to show, or `null` while the first connector read runs: home then
 * draws neither rows nor logo, so the logo never flashes before the rows.
 */
export function useHomeSuggestions(projectId: string): HomeSuggestion[] | null {
  const { data, isLoading } = useConnectors(projectId);
  const seed = useShuffleSeed();
  return React.useMemo(() => {
    if (isLoading) return null;
    return buildHomeSuggestions({
      connectors: data?.connectors.map((c) => ({
        slug: c.slug,
        name: c.name,
        // A connector counts once it holds a credential (`isConnectorConnected`).
        status: c.status === 'active' && isConnectorConnected(c) ? 'active' : c.status,
        iconUrl: c.iconUrl,
      })),
      seed,
    });
  }, [data, isLoading, seed]);
}

export interface HomeSuggestionsProps {
  /** `useHomeSuggestions`, at least one. */
  rows: readonly HomeSuggestion[];
  /** Writes the row's prompt into the composer. */
  onPickPrompt: (prompt: string) => void;
}

export function HomeSuggestions({ rows, onPickPrompt }: HomeSuggestionsProps) {
  return (
    <View className="gap-1 px-1 pb-2" accessibilityRole="list">
      {rows.map((row, index) => (
        <Animated.View
          key={row.id}
          entering={FadeIn.duration(220).delay(index * ROW_STAGGER_MS)}
          exiting={FadeOut.duration(120)}>
          <Pressable
            onPress={() => {
              haptics.tap();
              onPickPrompt(row.prompt);
            }}
            accessibilityRole="button"
            accessibilityLabel={row.title}
            className="flex-row items-center gap-3.5 rounded-2xl px-2 py-2.5 active:bg-secondary">
            <ConnectorAppMark name={row.name} iconUrl={row.iconUrl} size={MARK_SIZE} radius={6} />
            <Text
              numberOfLines={2}
              className="flex-1 text-foreground"
              style={{
                fontSize: mobileType.conversation.fontSize,
                lineHeight: 22,
              }}>
              {row.title}
            </Text>
          </Pressable>
        </Animated.View>
      ))}
    </View>
  );
}
