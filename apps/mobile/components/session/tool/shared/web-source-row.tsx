/**
 * One web source, flat: favicon → title → domain.
 *
 * Mirrors apps/web `tool/shared/web-source-row.tsx`: `flex items-center
 * gap-2.5 rounded-sm px-2 py-2`; `FaviconAvatar size="xs"` (a `size-4`
 * `bg-muted/60 rounded` tile, `Globe` fallback); title `text-sm
 * text-foreground` truncating; domain `text-sm text-muted-foreground` capped
 * at 40%. A safe http(s) URL opens externally on tap (web `<a
 * target="_blank">`, pressed tint `bg-muted`); anything else is a plain row.
 */

import { useState } from 'react';
import { Image } from 'expo-image';
import { View } from 'react-native';
import { wsDomain, wsFavicon } from '@kortix/sdk';
import { safeHttpUrl } from '@kortix/shared';
import { PressableSurface } from '@/components/kortix/pressable-surface';
import { Text } from '@/components/ui/text';
import { GlobeIcon } from '@/lib/icons';
import { webSpace } from '@/lib/session/user-message';
import { TURN_SPACE, TURN_TYPE, useTurnPalette } from './styles';
import { useToolNavigation } from './navigation';

/** Web `FaviconAvatar size="xs"`. */
export function FaviconAvatar({ value, size = TURN_SPACE.icon }: { value: string; size?: number }) {
  const palette = useTurnPalette();
  const [state, setState] = useState<'loading' | 'shown' | 'failed'>('loading');
  const favicon = safeHttpUrl(value) ? wsFavicon(value) : null;
  return (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: 4,
        backgroundColor: palette.muted60Bg,
        alignItems: 'center',
        justifyContent: 'center',
        overflow: 'hidden',
        flexShrink: 0,
      }}
    >
      {favicon && state !== 'failed' ? (
        <Image
          source={{ uri: favicon }}
          style={{ position: 'absolute', width: size, height: size }}
          cachePolicy="memory-disk"
          recyclingKey={favicon}
          onLoad={() => setState('shown')}
          onError={() => setState('failed')}
        />
      ) : null}
      {/* The globe holds the slot until the site's own icon is there, so a slow or missing one is never a gap. */}
      {state !== 'shown' ? <GlobeIcon size={Math.round(size * 0.75)} color={palette.muted50} /> : null}
    </View>
  );
}

export function WebSourceRow({ url, title }: { url: string; title: string }) {
  const palette = useTurnPalette();
  const { openExternal } = useToolNavigation();
  const safe = safeHttpUrl(url);
  const domain = safe ? wsDomain(safe) : '';

  const inner = (
    <>
      <FaviconAvatar value={safe ?? title} />
      <Text variant="muted" numberOfLines={1} style={[TURN_TYPE.sm, { flex: 1, minWidth: 0, color: palette.foreground }]}>
        {title}
      </Text>
      {domain ? (
        <Text
          variant="muted"
          numberOfLines={1}
          style={[TURN_TYPE.sm, { maxWidth: '40%', flexShrink: 0, color: palette.mutedForeground }]}
        >
          {domain}
        </Text>
      ) : null}
    </>
  );

  const row = {
    flexDirection: 'row' as const,
    alignItems: 'center' as const,
    gap: webSpace(2.5),
    borderRadius: 4,
    paddingHorizontal: webSpace(2),
    paddingVertical: webSpace(2),
  };

  if (!safe) return <View style={row}>{inner}</View>;
  return (
    <PressableSurface
      accessibilityRole="link"
      accessibilityLabel={title}
      onPress={() => openExternal(safe)}
      style={({ pressed }) => [row, pressed && { backgroundColor: palette.muted }]}
    >
      {inner}
    </PressableSurface>
  );
}
