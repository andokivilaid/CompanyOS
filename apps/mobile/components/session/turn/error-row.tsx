/**
 * The row every error / retry / billing card in a turn sits in.
 *
 * Mirrors apps/web `features/session/session-error-banner.tsx`'s shared
 * anatomy — one `Item variant="muted" size="sm"` with `border border-border
 * py-2.5`:
 * - row `flex-wrap items-center bg-muted/50`, 20pt corners, no border;
 * - `StatusTile`: `size-8 rounded-sm`, `bg-kortix-red/15 text-kortix-red`
 *   (error) or `bg-kortix-orange/15 text-kortix-orange` (warning), a filled
 *   `size-4` glyph. `ItemMedia` top-aligns and drops 0.5 when the content has a
 *   description (`hasDescription`); leaving it `false` is web's `TILE_CENTERED`;
 * - title `text-sm leading-snug font-medium`, description and meta `text-xs
 *   text-muted-foreground`;
 * - the technical record collapsed under "Details" (`ErrorDetails`).
 */

import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, View, type StyleProp, type ViewStyle } from 'react-native';
import type { GatewayAttemptFailure } from '@kortix/sdk';

import { MarkdownText } from '@/components/markdown/markdown-text';
import { Text } from '@/components/ui/text';
import { FONT_MEDIUM, TURN_SPACE, TURN_TYPE, useTurnPalette } from '@/components/session/tool/shared/styles';
import { CaretRightIcon, type AppIcon } from '@/lib/icons';
import {
  failureLine,
  failureTarget,
  gatewayMetaLine,
  type GatewayMetaDetails,
} from '@/lib/session/busy-status';
import { webSpace } from '@/lib/session/user-message';
import { THEME, withAlpha } from '@/lib/utils/theme';
import { useTone } from '@/lib/utils/tone';

export const ITEM_TITLE_TYPE = { ...TURN_TYPE.sm, fontFamily: FONT_MEDIUM } as const;

type ErrorTone = 'error' | 'warning';

const TONE = {
  error: 'red',
  warning: 'orange',
} as const;

export function ErrorRow({
  children,
  accessibilityRole,
  style,
}: {
  children: ReactNode;
  accessibilityRole?: 'alert' | 'summary';
  style?: StyleProp<ViewStyle>;
}) {
  const palette = useTurnPalette();
  return (
    <View
      accessibilityRole={accessibilityRole}
      accessibilityLiveRegion={accessibilityRole === 'alert' ? 'assertive' : 'polite'}
      style={[
        {
          flexDirection: 'row',
          flexWrap: 'wrap',
          alignItems: 'center',
          gap: webSpace(2.5),
          paddingHorizontal: webSpace(4),
          paddingVertical: webSpace(3.5),
          borderRadius: 20,
          borderCurve: 'continuous',
          backgroundColor: palette.mutedHalf,
        },
        style,
      ]}
    >
      {children}
    </View>
  );
}

/** `ItemMedia` placement: top-aligned and nudged down beside a description. */
export function itemMediaStyle(hasDescription: boolean): ViewStyle {
  return hasDescription
    ? { alignSelf: 'flex-start', transform: [{ translateY: webSpace(0.5) }], flexShrink: 0 }
    : { alignSelf: 'center', flexShrink: 0 };
}

export function StatusTile({
  tone,
  icon: Glyph,
  hasDescription = false,
}: {
  tone: ErrorTone;
  icon: AppIcon;
  /** The content has an `ItemDescription`. `false` centres the tile (web `TILE_CENTERED`). */
  hasDescription?: boolean;
}) {
  const color = THEME.accent[useTone()][TONE[tone]];
  return (
    <View
      style={[
        itemMediaStyle(hasDescription),
        {
          width: webSpace(8),
          height: webSpace(8),
          borderRadius: TURN_SPACE.radiusSm,
          alignItems: 'center',
          justifyContent: 'center',
          backgroundColor: withAlpha(color, 0.15),
        },
      ]}
    >
      <Glyph weight="fill" size={TURN_SPACE.icon} color={color} />
    </View>
  );
}

/** `ItemContent`: `flex-1 flex-col`, `min-w-0`, gap per card. */
export function ItemContent({ children, gap }: { children: ReactNode; gap: number }) {
  return <View style={{ flex: 1, minWidth: 0, gap }}>{children}</View>;
}

export function ItemTitle({ children, tabular = false }: { children: ReactNode; tabular?: boolean }) {
  const palette = useTurnPalette();
  return (
    <MarkdownText
      selectable
      style={[ITEM_TITLE_TYPE, { color: palette.foreground, fontVariant: tabular ? ['tabular-nums'] : [] }]}
    >
      {children}
    </MarkdownText>
  );
}

/** The plain sentence under the title: what to do next. */
export function ItemDescription({ children, tabular = false }: { children: ReactNode; tabular?: boolean }) {
  const palette = useTurnPalette();
  return (
    <MarkdownText
      selectable
      style={[
        TURN_TYPE.sm,
        {
          fontFamily: 'Roobert-Regular',
          color: palette.mutedForeground,
          fontVariant: tabular ? ['tabular-nums'] : [],
        },
      ]}
    >
      {children}
    </MarkdownText>
  );
}

/**
 * The technical record of a failure, for support: closed by default, under
 * "Details". The raw text, `provider · code · requestId`, and each attempt.
 * The card above it says the same thing in plain words.
 */
export function ErrorDetails({
  text,
  leading,
  details,
}: {
  /** The raw error text. Omit when the card already shows it. */
  text?: string;
  leading?: string;
  details?: Partial<GatewayMetaDetails> | null;
}) {
  const { t } = useTranslation();
  const palette = useTurnPalette();
  const [open, setOpen] = useState(false);
  const metadata = gatewayMetaLine(leading, details ?? undefined);
  const failures: readonly GatewayAttemptFailure[] = details?.attemptFailures ?? [];
  if (!text && !metadata && !failures.length) return null;
  const small = [TURN_TYPE.xs, { fontFamily: 'Roobert-Regular', color: palette.mutedForeground }];

  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen((value) => !value)}
        hitSlop={14}
        style={{ flexDirection: 'row', alignItems: 'center', alignSelf: 'flex-start', gap: webSpace(1) }}
      >
        <Text variant="muted" style={TURN_TYPE.xs}>
          {t('turnProblem.details')}
        </Text>
        <View style={{ transform: [{ rotate: open ? '90deg' : '0deg' }] }}>
          <CaretRightIcon size={webSpace(3)} color={palette.mutedForeground} />
        </View>
      </Pressable>
      {open ? (
        <View style={{ marginTop: webSpace(1.5), gap: webSpace(1) }}>
          {text ? (
            <MarkdownText selectable style={small}>
              {text}
            </MarkdownText>
          ) : null}
          {metadata ? (
            <MarkdownText selectable style={small}>
              {metadata}
            </MarkdownText>
          ) : null}
          {failures.map((failure, index) => (
            <MarkdownText key={failure.attempt} selectable style={small}>
              {`${index + 1}. `}
              <MarkdownText style={[TURN_TYPE.xs, { fontFamily: FONT_MEDIUM, color: palette.foreground }]}>
                {failureTarget(failure)}
              </MarkdownText>
              {failureLine(failure)}
            </MarkdownText>
          ))}
        </View>
      ) : null}
    </View>
  );
}
