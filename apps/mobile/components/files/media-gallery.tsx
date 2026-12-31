/**
 * The images and videos an agent hands over, as tiles in the chat (web's
 * image gallery). A tap opens the full view on that one, with every image and
 * video of the reply on either side of it.
 *
 * Each keeps its own shape, in rows of one height (`gallery-rows`).
 */
import * as React from 'react';
import { Pressable, StyleSheet, useWindowDimensions, View } from 'react-native';
import { Image, type ImageSource } from 'expo-image';
import type { VideoThumbnail } from 'expo-video';

import { useSandboxUrl, useSandboxImage } from '@/components/session/turn/use-sandbox-image';
import { useOpenSessionMedia, useSessionFileSource } from '@/components/session/SessionFileScope';
import { KortixLoader } from '@/components/kortix/kortix-loader';
import { useToast } from '@/components/kortix/toast-provider';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import { useSandboxContext } from '@/contexts/SandboxContext';
import { fetchToCache } from '@/lib/files/fetch-to-cache';
import { type GalleryBox, galleryBoxes, tileRatio } from '@/lib/files/gallery-rows';
import { sandboxFileRequest } from '@/lib/files/hooks';
import { IMAGE_FADE } from '@/lib/files/image-cache';
import { GALLERY_MAX_TILES, uniqueMedia, type MediaItem } from '@/lib/files/media-items';
import { mediaShape, rememberMediaShape } from '@/lib/files/media-shapes';
import { canSaveAll, saveAllToPhone } from '@/lib/files/photos';
import { ReplyMediaContext } from '@/lib/files/reply-media';
import { rememberTileSource } from '@/lib/files/shared-image';
import { videoPoster } from '@/lib/files/video-poster';
import { haptics } from '@/lib/haptics';
import { DownloadSimpleIcon, ImageIcon, PlayIcon, VideoIcon } from '@/lib/icons';

/** The chat column before its first measure, then the last one measured. */
let usualWidth = 0;
const SIDE_PADDING = 32;

export function MediaGallery({ items, scope, enabled = true }: {
  items: readonly MediaItem[];
  /** The call that showed them: a file written again and shown again is a new picture. */
  scope: string;
  /** False where a row must not open anything (a sub-agent's list). */
  enabled?: boolean;
}) {
  const reply = React.useContext(ReplyMediaContext);
  const open = useOpenSessionMedia();
  const owner = useSandboxUrl() ?? '';
  const window = useWindowDimensions().width;
  const [measured, setMeasured] = React.useState(0);
  const width = measured || usualWidth || window - SIDE_PADDING;

  const tiles = items.slice(0, GALLERY_MAX_TILES);
  const hidden = items.length - tiles.length;
  const shapeKey = (item: MediaItem) => `${owner}|${item.key}`;
  // The rows are laid out once every tile has said its shape (or that it has
  // none): the chat moves one time at most, and not at all for a gallery seen before.
  const [settled, setSettled] = React.useState<ReadonlySet<string>>(new Set());
  const settle = React.useCallback(
    (key: string, ratio?: number) => {
      if (ratio) rememberMediaShape(`${owner}|${key}`, ratio);
      setSettled((now) => (now.has(key) ? now : new Set(now).add(key)));
    },
    [owner],
  );
  const ready = tiles.every((item) => settled.has(item.key) || mediaShape(shapeKey(item)));
  const { boxes, height } = galleryBoxes(tiles.map((item) => tileRatio(ready ? mediaShape(shapeKey(item)) : undefined)), width);

  return (
    <View testID="media-gallery" style={{ gap: 4 }}>
      {/* Placed by hand, not in row views: a tile that changes rows is not mounted again. */}
      <View
        style={{ height }}
        onLayout={(event) => {
          const next = event.nativeEvent.layout.width;
          if (next > 0 && Math.abs(next - width) > 0.5) setMeasured(next);
          if (next > 0) usualWidth = next;
        }}>
        {tiles.map((item, at) => (
          <MediaTile
            key={item.key}
            item={item}
            scope={scope}
            box={boxes[at]!}
            more={at === tiles.length - 1 ? hidden : 0}
            onSettled={settle}
            onPress={
              enabled
                ? () => open(item, reply.some((other) => other.key === item.key) ? reply : uniqueMedia(items))
                : undefined
            }
          />
        ))}
      </View>
      {enabled && items.length > 1 && canSaveAll() ? <DownloadAll items={items} /> : null}
    </View>
  );
}

/** Every image and video of the gallery, the ones behind "+3" too, in Photos. */
function DownloadAll({ items }: { items: readonly MediaItem[] }) {
  const toast = useToast();
  const { sandboxUrl } = useSandboxContext();
  const source = useSessionFileSource();
  const [busy, setBusy] = React.useState(false);
  const start = async () => {
    if (busy) return;
    haptics.tap();
    setBusy(true);
    const saved = await saveAllToPhone(items, (item) => fetchToCache(item, sandboxUrl, source));
    setBusy(false);
    if (saved === items.length) {
      haptics.success();
      toast.success(`Saved ${saved} to Photos`);
      return;
    }
    haptics.warning();
    toast.error(saved ? `Saved ${saved} of ${items.length} to Photos. Open the others to download them.` : 'Unable to save to Photos. Open one to download it.');
  };
  return (
    <Button
      variant="ghost"
      size="sm"
      className="-ml-3 self-start"
      hitSlop={{ top: 6, bottom: 6 }}
      // Named here: Android otherwise keeps saying "busy" after the save.
      accessibilityLabel="Download all"
      accessibilityState={{ busy }}
      onPress={() => void start()}>
      {busy ? <KortixLoader size="small" /> : <Icon as={DownloadSimpleIcon} size={16} className="text-muted-foreground" />}
      <Text className="text-muted-foreground">Download all</Text>
    </Button>
  );
}

interface TileProps {
  item: MediaItem;
  scope: string;
  box: GalleryBox;
  /** How many more the full view holds, on the last tile. */
  more: number;
  /** The tile knows its shape, or that it will not have one. */
  onSettled: (key: string, ratio?: number) => void;
  onPress?: () => void;
}

function MediaTile({ item, scope, box, more, onSettled, onPress }: TileProps) {
  const { key } = item;
  const settle = React.useCallback((ratio?: number) => onSettled(key, ratio), [key, onSettled]);
  const video = item.kind === 'video';
  return (
    <Pressable
      disabled={!onPress}
      onPress={onPress}
      accessibilityRole="imagebutton"
      accessibilityLabel={`${video ? 'Play' : 'Open'} ${item.name}${more ? `, and ${more} more` : ''}`}
      className="bg-muted overflow-hidden rounded-lg"
      style={{ position: 'absolute', ...box }}>
      {video ? <VideoStill item={item} onSettled={settle} /> : <Picture item={item} scope={scope} onSettled={settle} />}
      {/* The hairline keeps a white screenshot apart from a white page. */}
      <View pointerEvents="none" className="border-foreground/10 rounded-lg" style={[StyleSheet.absoluteFill, { borderWidth: StyleSheet.hairlineWidth }]} />
      {more ? (
        <View pointerEvents="none" className="items-center justify-center bg-black/50" style={StyleSheet.absoluteFill}>
          <Text className="font-roobert-medium text-xl text-white">+{more}</Text>
        </View>
      ) : video ? (
        <View pointerEvents="none" className="items-center justify-center" style={StyleSheet.absoluteFill}>
          <View className="size-11 items-center justify-center rounded-full bg-black/50">
            <Icon as={PlayIcon} size={20} weight="fill" className="text-white" />
          </View>
        </View>
      ) : null}
    </Pressable>
  );
}

/** Shown until there is a picture, and in its place when there is none. */
function Named({ item }: { item: MediaItem }) {
  return (
    <View className="items-center justify-end gap-2 p-3" style={StyleSheet.absoluteFill}>
      {item.kind === 'image' ? (
        <View className="flex-1 items-center justify-center">
          <Icon as={ImageIcon} size={24} className="text-muted-foreground" />
        </View>
      ) : null}
      <Text variant="muted" className="text-xs" ellipsizeMode="middle" numberOfLines={1}>
        {item.name}
      </Text>
    </View>
  );
}

function Picture({ item, scope, onSettled }: { item: MediaItem; scope: string; onSettled: (ratio?: number) => void }) {
  const owner = useSandboxUrl();
  const image = useSandboxImage(item.path, !!item.path);
  const [failed, setFailed] = React.useState(false);
  const loaded = image.phase === 'load' ? image.source : null;
  const { path, uri } = item;
  const source = React.useMemo<ImageSource | null>(
    () => (uri ? { uri } : loaded ? { ...loaded, cacheKey: `${loaded.uri.split('?')[0]}:${path}:${scope}` } : null),
    [uri, loaded, path, scope],
  );
  const none = failed || (!uri && image.phase !== 'load' && image.phase !== 'probing');
  React.useEffect(() => {
    if (none) onSettled();
  }, [none, onSettled]);
  if (!source || failed) return <Named item={item} />;
  return (
    <Image
      key={image.attempt}
      source={source}
      accessible={false}
      contentFit="cover"
      contentPosition="top"
      cachePolicy={uri ? 'memory-disk' : 'memory'}
      transition={IMAGE_FADE}
      recyclingKey={item.key}
      onLoad={({ source: size }) => {
        if (size.width > 0 && size.height > 0) onSettled(size.width / size.height);
        if (path && source.uri) rememberTileSource(owner, path, source as { uri: string });
      }}
      onError={() => (uri ? setFailed(true) : image.handleError())}
      style={StyleSheet.absoluteFill}
    />
  );
}

function VideoStill({ item, onSettled }: { item: MediaItem; onSettled: (ratio?: number) => void }) {
  const { sandboxUrl } = useSandboxContext();
  const files = useSessionFileSource();
  const [still, setStill] = React.useState<VideoThumbnail | null>(null);
  const { path, uri, key } = item;
  React.useEffect(() => {
    if (!uri && !files && !sandboxUrl) return undefined;
    let gone = false;
    void videoPoster(`${files?.key ?? sandboxUrl ?? ''}|${key}`, async () => {
      if (uri) return { uri };
      const request = await sandboxFileRequest(sandboxUrl, path, files);
      return { uri: request.url, headers: request.headers as Record<string, string> };
    }).then((next) => {
      if (gone) return;
      if (next) setStill(next);
      onSettled(next?.width && next.height ? next.width / next.height : undefined);
    });
    return () => {
      gone = true;
    };
  }, [uri, path, key, files, sandboxUrl, onSettled]);
  if (!still) return <Named item={item} />;
  return <Image source={still} accessible={false} contentFit="cover" transition={IMAGE_FADE} style={StyleSheet.absoluteFill} />;
}
