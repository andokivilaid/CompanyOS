/**
 * The images and videos of one reply, one per page: swipe left and right to
 * move between them. The body of `FilePreviewSheet` for an image or a video, a
 * lone one included, so every picture in the app zooms the same way.
 *
 * Only the open page and the ones beside it hold a picture; a video loads once
 * its page opens, stops when it is left, and goes on from there later.
 */
import * as React from 'react';
import { FlatList, View, type LayoutChangeEvent } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';

import { MediaPreview } from '@/components/files/file-preview-documents';
import { FilePreviewBottomInsetContext } from '@/components/files/file-preview-inset-context';
import { ZoomableImage } from '@/components/files/zoomable-image';
import { useFilePreviewData } from '@/components/files/use-file-preview-data';
import { KortixLoader } from '@/components/kortix/kortix-loader';
import { useSessionFileSource } from '@/components/session/SessionFileScope';
import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';
import { toSandboxFile } from '@/lib/files/fetch-to-cache';
import type { MediaItem } from '@/lib/files/media-items';
import { previewFailure } from '@/lib/files/preview-failure';
import { tileSource } from '@/lib/files/shared-image';
import { madePoster } from '@/lib/files/video-poster';

interface MediaPagerProps {
  items: readonly MediaItem[];
  index: number;
  onIndexChange: (index: number) => void;
  /** Zoomed, a drag moves the picture: the sheet must not follow it. */
  onZoomChange?: (zoomed: boolean) => void;
  sandboxUrl: string | undefined;
  /** Room for the controls that float over the page's foot. */
  bottomInset: number;
}

export function MediaPager({ items, index, onIndexChange, onZoomChange, sandboxUrl, bottomInset }: MediaPagerProps) {
  const [size, setSize] = React.useState<{ width: number; height: number } | null>(null);
  const [zoomed, setZoomed] = React.useState(false);
  const list = React.useRef<FlatList<MediaItem>>(null);
  // Read by the settle handler, which must not rebuild on every page.
  const open = React.useRef(index);
  open.current = index;
  // The video a tap opened plays at once; swiped back to, it waits like the others.
  const [first] = React.useState(index);
  const [moved, setMoved] = React.useState(false);
  if (!moved && index !== first) setMoved(true);

  const onLayout = (event: LayoutChangeEvent) => {
    // Not rounded: the list pages by its real width, and a rounded page shows a sliver of the next.
    const { width, height } = event.nativeEvent.layout;
    if (width > 0 && height > 0) setSize((now) => (now?.width === width && now.height === height ? now : { width, height }));
  };

  const zoom = React.useCallback(
    (next: boolean) => {
      setZoomed(next);
      onZoomChange?.(next);
    },
    [onZoomChange],
  );

  // A new width (a tablet turned) keeps the open page in place.
  const width = size?.width;
  React.useEffect(() => {
    if (width) list.current?.scrollToOffset({ offset: open.current * width, animated: false });
  }, [width]);

  return (
    // The pages end above the controls already.
    <FilePreviewBottomInsetContext.Provider value={0}>
      <GestureHandlerRootView style={{ flex: 1 }} onLayout={onLayout}>
        {size ? (
          <FlatList
            ref={list}
            testID="media-pager"
            data={items as MediaItem[]}
            horizontal
            pagingEnabled
            scrollEnabled={items.length > 1 && !zoomed}
            showsHorizontalScrollIndicator={false}
            keyExtractor={(item) => item.key}
            initialScrollIndex={index}
            getItemLayout={(_, at) => ({ length: size.width, offset: size.width * at, index: at })}
            initialNumToRender={1}
            maxToRenderPerBatch={1}
            windowSize={3}
            extraData={index}
            scrollEventThrottle={16}
            onScroll={(event) => {
              const at = Math.round(event.nativeEvent.contentOffset.x / size.width);
              if (at !== open.current && at >= 0 && at < items.length) onIndexChange(at);
            }}
            renderItem={({ item, index: at }) => (
              <MediaPage
                item={item}
                active={at === index}
                autoPlay={!moved && at === first}
                near={Math.abs(at - index) <= 1}
                sandboxUrl={sandboxUrl}
                width={size.width}
                height={size.height - bottomInset}
                onZoomChange={zoom}
              />
            )}
          />
        ) : null}
      </GestureHandlerRootView>
    </FilePreviewBottomInsetContext.Provider>
  );
}

function MediaPage({ item, active, autoPlay, near, sandboxUrl, width, height, onZoomChange }: {
  item: MediaItem;
  active: boolean;
  /** The page the viewer opened on: its video plays at once. */
  autoPlay: boolean;
  near: boolean;
  sandboxUrl: string | undefined;
  width: number;
  height: number;
  onZoomChange: (zoomed: boolean) => void;
}) {
  const source = useSessionFileSource();
  // Once wanted, a page keeps what it loaded until the list drops it.
  const [wanted, setWanted] = React.useState(false);
  if (!wanted && (item.kind === 'video' ? active : near)) setWanted(true);

  // The tile in the chat already drew this picture: open on that one.
  const [drawn] = React.useState(() => (item.path && item.kind === 'image' ? tileSource(source?.key ?? sandboxUrl, item.path) : undefined));
  const [drawnFailed, setDrawnFailed] = React.useState(false);
  const direct = item.uri ? { uri: item.uri } : drawnFailed ? undefined : drawn;

  const file = React.useMemo(() => toSandboxFile(item), [item]);
  const preview = useFilePreviewData(file, sandboxUrl, { enabled: wanted && !direct });
  const picture = direct ?? preview.imageSource ?? (preview.blobUrl ? { uri: preview.blobUrl } : undefined);

  const [shown, setShown] = React.useState(false);
  const [broken, setBroken] = React.useState(false);
  const [attempt, setAttempt] = React.useState(0);
  const failure = broken && item.uri
    ? { message: 'This image did not load.', canRetry: true }
    : broken || preview.error || preview.blobTooLarge
    ? previewFailure(broken ? null : preview.error, true, Boolean(source))
    : null;

  let body: React.ReactNode = null;
  if (failure) {
    body = (
      <View className="flex-1 items-center justify-center gap-6 px-8">
        <Text variant="muted" className="text-center">
          {preview.blobTooLarge ? 'This file is too large to preview. Download it to open it.' : failure.message}
        </Text>
        {failure.canRetry && !preview.blobTooLarge ? (
          <Button
            variant="secondary"
            size="lg"
            className="rounded-full"
            onPress={() => {
              setBroken(false);
              setAttempt((n) => n + 1);
              if (preview.error) preview.retry();
            }}>
            <Text>Try again</Text>
          </Button>
        ) : null}
      </View>
    );
  } else if (picture && item.kind === 'image') {
    body = (
      <ZoomableImage
        key={`${picture.uri}:${attempt}`}
        source={picture}
        label={item.name}
        width={width}
        height={height}
        active={active}
        onZoomChange={onZoomChange}
        onLoad={() => setShown(true)}
        onError={() => {
          if (direct && !item.uri) setDrawnFailed(true);
          else if (preview.imageSource) preview.dropImageSource();
          else setBroken(true);
        }}
      />
    );
  } else if (picture && wanted) {
    const key = `${source?.key ?? sandboxUrl ?? ''}|${item.key}`;
    body = (
      <MediaPreview
        key={picture.uri}
        uri={picture.uri}
        audio={false}
        fileName={item.name}
        active={active}
        autoPlay={autoPlay}
        poster={madePoster(key)}
        resumeKey={key}
      />
    );
  }

  // The video player has its own loader.
  const loading = !failure && (item.kind === 'image' ? !shown : !picture);
  return (
    <View style={{ width, height }} accessibilityElementsHidden={!active} importantForAccessibility={active ? 'auto' : 'no-hide-descendants'}>
      {body}
      {loading ? (
        <View className="absolute inset-0 items-center justify-center" pointerEvents="none">
          <KortixLoader size="small" />
        </View>
      ) : null}
    </View>
  );
}
