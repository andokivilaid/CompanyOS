/**
 * The blob renderers of the file preview: image, PDF (native on iOS, pdf.js on
 * Android), DOCX (mammoth.js -> HTML), XLSX / PPTX / zip / SQLite (a cdnjs
 * library in a WebView page, `./file-preview-scripted-html`), video and audio
 * (expo-video). The
 * shared WebView plumbing lives in `./file-preview-webview`; the text renderers
 * and the `FilePreview` dispatch in `./FilePreviewRenderers`.
 */

import React, { useState, useEffect, useRef } from 'react';
import { useColorScheme } from 'nativewind';
import { Pressable, View, ScrollView, Platform, useWindowDimensions } from 'react-native';
import { Image } from 'expo-image';
import * as FileSystem from 'expo-file-system/legacy';
import { useVideoPlayer, VideoView, type VideoPlayerStatus, type VideoThumbnail } from 'expo-video';
import { Icon } from '@/components/ui/icon';
import { KortixLoader } from '@/components/kortix/kortix-loader';
import { playbackPosition, rememberPlayback } from '@/lib/files/playback-position';
import { MusicNotesIcon, PlayIcon, WarningCircleIcon as AlertCircle } from '@/lib/icons';
import { Text } from '@/components/ui/text';
import { THEME } from '@/lib/utils/theme';
import { log } from '@/lib/logger';
import type { SharedImageSource } from '@/lib/files/shared-image';
import { FilePreviewType, type ScriptedPreviewType } from '@/lib/files/preview-type';
import { generatePdfJsHtml, generateDocxHtml } from './file-preview-html';
import { generateScriptedPreviewHtml } from './file-preview-scripted-html';
import {
  FilePreviewBottomInsetContext,
  PreviewStatus,
  PreviewWebView,
  usePreviewNavigationGuard,
} from './file-preview-webview';

export function ImagePreview({
  blobUrl,
  source,
  initialRatio,
  onSourceError,
  fileName,
}: {
  blobUrl?: string;
  /** An image already loaded elsewhere (R38): drawn from its native source, at its known ratio, with no loader. */
  source?: SharedImageSource;
  initialRatio?: number | null;
  /** `source` failed to draw: the caller reads the file instead. */
  onSourceError?: () => void;
  fileName: string;
}) {
  const { colorScheme } = useColorScheme();
  const isDark = colorScheme === 'dark';
  const [isLoading, setIsLoading] = useState(!(source && initialRatio));
  const [hasError, setHasError] = useState(false);
  // Width/height ratio of the loaded image; the box follows the live window width.
  const [aspectRatio, setAspectRatio] = useState(source && initialRatio ? initialRatio : 0);
  const { width: screenWidth } = useWindowDimensions();
  const maxWidth = screenWidth - 32;
  const bottomInset = React.useContext(FilePreviewBottomInsetContext);

  const imageSource = source ?? (blobUrl ? { uri: blobUrl } : undefined);
  if (!imageSource) {
    return (
      <PreviewStatus className="flex-1 items-center justify-center p-8" title="Loading image..." />
    );
  }

  return (
    <ScrollView
      className="flex-1"
      contentContainerStyle={{ padding: 16, paddingBottom: 16 + bottomInset }}
      showsVerticalScrollIndicator={false}
      style={{ backgroundColor: isDark ? THEME.dark.background : THEME.light.background }}
    >
      {hasError ? (
        <PreviewStatus
          className="items-center justify-center p-8"
          icon={<Icon as={AlertCircle} size={48} className="text-destructive mb-4" />}
          title="Failed to load image"
        />
      ) : (
        <View className="items-center">
          {isLoading && (
            <View className="absolute inset-0 items-center justify-center z-10">
              <KortixLoader size="small" />
            </View>
          )}
          <Image
            source={imageSource}
            style={{
              width: maxWidth,
              height: aspectRatio ? maxWidth / aspectRatio : 300,
            }}
            contentFit="contain"
            cachePolicy="memory"
            allowDownscaling
            onLoad={(event) => {
              const { width, height } = event.source;
              if (width > 0 && height > 0) setAspectRatio(width / height);
              setIsLoading(false);
            }}
            onError={() => {
              if (source && onSourceError) return onSourceError();
              setIsLoading(false);
              setHasError(true);
            }}
          />
        </View>
      )}
    </ScrollView>
  );
}

/**
 * PDF Preview Component using WebView
 * - iOS: Uses native WebView PDF support with file:// URLs
 * - Android: Uses pdf.js for rendering since Android WebView lacks native PDF support
 */
export function PdfPreview({
  blobUrl,
  fileName,
  onStatus,
}: {
  blobUrl?: string;
  fileName: string;
  /** Android: the first page is drawn, or the PDF cannot be. The host then shows its own error. */
  onStatus?: (status: 'ready' | 'error') => void;
}) {
  const { colorScheme } = useColorScheme();
  const isDark = colorScheme === 'dark';
  const [isLoading, setIsLoading] = useState(true);
  const [hasError, setHasError] = useState(false);
  const [pdfFileUri, setPdfFileUri] = useState<string | null>(null);
  const [pdfHtml, setPdfHtml] = useState<string | null>(null);
  // The cleanup closure must read the latest temp file, not the value captured
  // when the effect ran.
  const pdfFileUriRef = useRef<string | null>(null);
  
  const isAndroid = Platform.OS === 'android';
  const onShouldStartLoadWithRequest = usePreviewNavigationGuard({ allowFileUrls: !isAndroid });
  // The page's end rests above a host's floating controls (the sheet's bar):
  // `contentInset` on iOS; Android has none, so the WebView ends above them.
  const bottomInset = React.useContext(FilePreviewBottomInsetContext);
  const insetStyle = isAndroid ? { paddingBottom: bottomInset } : null;

  // pdf.js themes its page from `isDark` (Android); the native iOS viewer
  // does not, so a theme flip on iOS does not process the PDF again.
  const htmlIsDark = isAndroid ? isDark : false;

  // Process the PDF data based on platform
  useEffect(() => {
    if (!blobUrl) return;
    let cancelled = false;

    // iOS with a cache file (`useFilePreviewData`): the native viewer reads it
    // as it is. The hook owns that file and deletes it.
    if (!isAndroid && blobUrl.startsWith('file://')) {
      setHasError(false);
      setPdfFileUri(blobUrl);
      setIsLoading(false);
      return;
    }

    const processPdf = async () => {
      try {
        setIsLoading(true);
        setHasError(false);

        // Extract base64 data from data URL
        const base64Match = blobUrl.match(/^data:[^;]+;base64,(.+)$/);
        if (!base64Match) {
          log.error('Invalid PDF data URL format');
          setHasError(true);
          setIsLoading(false);
          return;
        }

        const base64Data = base64Match[1];

        if (isAndroid) {
          // Android: Generate HTML with pdf.js
          const html = generatePdfJsHtml(base64Data, htmlIsDark);
          setPdfHtml(html);
          setIsLoading(false);
        } else {
          // iOS: Write to temp file for native WebView rendering
          const tempFilePath = `${FileSystem.cacheDirectory}temp_${Date.now()}_${fileName}`;
          await FileSystem.writeAsStringAsync(tempFilePath, base64Data, {
            encoding: FileSystem.EncodingType.Base64,
          });
          if (cancelled) {
            FileSystem.deleteAsync(tempFilePath, { idempotent: true }).catch(() => {});
            return;
          }
          pdfFileUriRef.current = tempFilePath;
          setPdfFileUri(tempFilePath);
          setIsLoading(false);
        }
      } catch (error) {
        log.error('Failed to process PDF:', error);
        setHasError(true);
        setIsLoading(false);
      }
    };

    processPdf();

    // Delete the temp file when the PDF changes or the preview unmounts (iOS only)
    return () => {
      cancelled = true;
      const tempFile = pdfFileUriRef.current;
      pdfFileUriRef.current = null;
      if (tempFile) {
        FileSystem.deleteAsync(tempFile, { idempotent: true }).catch(() => {});
      }
    };
  }, [blobUrl, fileName, isAndroid, htmlIsDark]);

  useEffect(() => {
    if (hasError) onStatus?.('error');
  }, [hasError, onStatus]);

  if (!blobUrl) {
    return (
      <PreviewStatus className="flex-1 items-center justify-center p-8" title="Loading PDF..." />
    );
  }

  if (isLoading) {
    return (
      <PreviewStatus
        className="flex-1 items-center justify-center"
        style={{ backgroundColor: isDark ? THEME.dark.background : THEME.light.background }}
        title="Preparing PDF..."
      />
    );
  }

  if (hasError || (!pdfFileUri && !pdfHtml)) {
    return (
      <PreviewStatus
        className="flex-1 items-center justify-center p-8"
        icon={<Icon as={AlertCircle} size={48} className="text-destructive mb-4" />}
        title="Failed to load PDF"
        detail="Try downloading the file instead"
      />
    );
  }

  // Android: Use pdf.js HTML
  if (isAndroid && pdfHtml) {
    return (
      <View className="flex-1" style={[{ backgroundColor: isDark ? THEME.dark.background : THEME.light.background }, insetStyle]}>
        <PreviewWebView
          source={{ html: pdfHtml }}
          onShouldStartLoadWithRequest={onShouldStartLoadWithRequest}
          allowFileAccess
          mixedContentMode="compatibility"
          domStorageEnabled
          loading={
            <PreviewStatus
              className="absolute inset-0 items-center justify-center"
              style={{ backgroundColor: isDark ? THEME.dark.background : THEME.light.background }}
              title="Rendering PDF..."
            />}
          onError={(e) => {
            log.error('WebView PDF error (Android):', e.nativeEvent);
            setHasError(true);
          }}
          onRenderProcessGone={() => setHasError(true)}
          onMessage={
            onStatus &&
            ((event) => {
              if (event.nativeEvent.data === 'ready') onStatus('ready');
              if (event.nativeEvent.data === 'error') setHasError(true);
            })
          }
        />
      </View>
    );
  }

  // iOS: Use native file:// URL rendering
  return (
    <View className="flex-1" style={{ backgroundColor: isDark ? THEME.dark.background : THEME.light.background }}>
      <PreviewWebView
        source={{ uri: pdfFileUri! }}
        contentInset={{ bottom: bottomInset }}
        onShouldStartLoadWithRequest={onShouldStartLoadWithRequest}
        allowFileAccess
        domStorageEnabled
        loading={
            <PreviewStatus
              className="absolute inset-0 items-center justify-center"
              style={{ backgroundColor: isDark ? THEME.dark.background : THEME.light.background }}
              title="Rendering PDF..."
            />}
        onError={(e) => {
          log.error('WebView PDF error (iOS):', e.nativeEvent);
          setHasError(true);
        }}
        onHttpError={(e) => {
          log.error('WebView PDF HTTP error:', e.nativeEvent);
          setHasError(true);
        }}
      />
    </View>
  );
}

/**
 * A document a WebView page opens from its bytes: DOCX (mammoth.js -> HTML),
 * and XLSX, PPTX, zip and SQLite (`generateScriptedPreviewHtml`).
 */
export function DocumentPreview({
  blobUrl,
  previewType,
}: {
  blobUrl?: string;
  previewType: FilePreviewType.DOCX | ScriptedPreviewType;
}) {
  const { colorScheme } = useColorScheme();
  const isDark = colorScheme === 'dark';
  const [isLoading, setIsLoading] = useState(true);
  const [hasError, setHasError] = useState(false);
  const [pageHtml, setPageHtml] = useState<string | null>(null);
  const onShouldStartLoadWithRequest = usePreviewNavigationGuard();
  // Same as the PDF: the document's end rests above a host's floating controls.
  const bottomInset = React.useContext(FilePreviewBottomInsetContext);

  useEffect(() => {
    if (!blobUrl) return;

    const processDocx = async () => {
      try {
        setIsLoading(true);
        setHasError(false);

        // Extract base64 data from data URL. A file with no known type has an
        // empty or octet-stream media type.
        const base64Match = blobUrl.match(/^data:[^,]*;base64,(.+)$/);
        if (!base64Match) {
          log.error('[DocumentPreview] Invalid data URL format');
          setHasError(true);
          setIsLoading(false);
          return;
        }

        const base64Data = base64Match[1];
        const html =
          previewType === FilePreviewType.DOCX
            ? generateDocxHtml(base64Data, isDark)
            : generateScriptedPreviewHtml(previewType, base64Data, isDark);
        setPageHtml(html);
        setIsLoading(false);
      } catch (error) {
        log.error('[DocumentPreview] Failed to process the file:', error);
        setHasError(true);
        setIsLoading(false);
      }
    };

    processDocx();
  }, [blobUrl, isDark, previewType]);

  if (!blobUrl) {
    return (
      <PreviewStatus className="flex-1 items-center justify-center p-8" title="Loading document..." />
    );
  }

  if (isLoading) {
    return (
      <PreviewStatus
        className="flex-1 items-center justify-center"
        style={{ backgroundColor: isDark ? THEME.dark.background : THEME.light.background }}
        title="Preparing document..."
      />
    );
  }

  if (hasError || !pageHtml) {
    return (
      <PreviewStatus
        className="flex-1 items-center justify-center p-8"
        icon={<Icon as={AlertCircle} size={48} className="text-destructive mb-4" />}
        title="Failed to load document"
        detail="Try downloading the file instead"
      />
    );
  }

  return (
    <View
      className="flex-1"
      style={[
        { backgroundColor: isDark ? THEME.dark.background : THEME.light.background },
        Platform.OS === 'android' ? { paddingBottom: bottomInset } : null,
      ]}>
      <PreviewWebView
        source={{ html: pageHtml }}
        contentInset={{ bottom: bottomInset }}
        onShouldStartLoadWithRequest={onShouldStartLoadWithRequest}
        mixedContentMode="compatibility"
        domStorageEnabled
        loading={
          <PreviewStatus
            className="absolute inset-0 items-center justify-center"
            style={{ backgroundColor: isDark ? THEME.dark.background : THEME.light.background }}
            title="Rendering document..."
          />}
        onError={(e) => {
          log.error('[DocumentPreview] WebView error:', e.nativeEvent);
          setHasError(true);
        }}
      />
    </View>
  );
}

/**
 * Video and audio: the native player (expo-video) on the cache file
 * `useFilePreviewData` downloaded, with the platform's own controls — play,
 * pause, seek, fullscreen. Web's `VideoRenderer` and `<audio controls>`. A
 * format the device cannot decode makes the player report `error`: the preview
 * says so, and the sheet's Download stays.
 */
export function MediaPreview({ uri, audio, fileName, active = true, autoPlay = false, poster, resumeKey }: {
  uri: string;
  audio: boolean;
  fileName: string;
  /** False on a page that was swiped away: it stops. */
  active?: boolean;
  /** Plays at once: a tap on a video's tile asked for it. */
  autoPlay?: boolean;
  /** A still that holds the place until the video draws. */
  poster?: VideoThumbnail;
  /** Names the file: opened again, it goes on where it stopped. */
  resumeKey?: string;
}) {
  const bottomInset = React.useContext(FilePreviewBottomInsetContext);
  const [resumeAt] = useState(() => playbackPosition(resumeKey));
  const player = useVideoPlayer(uri, (created) => {
    if (resumeKey) created.timeUpdateEventInterval = 0.25;
    // One that resumes waits until it can seek: it never shows its start first.
    if (autoPlay && !resumeAt) created.play();
  });
  const pending = useRef(resumeAt);
  useEffect(() => {
    if (active) return;
    player.pause();
    if (!pending.current) rememberPlayback(resumeKey, player.currentTime, player.duration);
  }, [active, player, resumeKey]);
  const [status, setStatus] = useState<VideoPlayerStatus>(player.status);
  // The loader stays until the first frame can play. Not after: Android reports
  // a finished video as `idle`, which is not loading.
  const [loaded, setLoaded] = useState(player.status === 'readyToPlay');
  // Until it first plays, a video shows one Play button in place of the system controls.
  const [started, setStarted] = useState(autoPlay);
  // Width / height of the picture once the player knows it; 16:9 until then.
  const [ratio, setRatio] = useState(poster?.width && poster.height ? poster.width / poster.height : 16 / 9);
  const [drawn, setDrawn] = useState(false);
  useEffect(() => {
    const onStatus = (next: VideoPlayerStatus) => {
      setStatus(next);
      if (next !== 'readyToPlay') return;
      setLoaded(true);
      if (!pending.current) return;
      player.currentTime = pending.current;
      pending.current = 0;
      if (autoPlay) player.play();
    };
    const subscriptions = [
      player.addListener('statusChange', (event) => onStatus(event.status)),
      player.addListener('playingChange', ({ isPlaying }) => {
        if (isPlaying) setStarted(true);
      }),
      // Kept as it plays: a closed page has no player left to ask.
      player.addListener('timeUpdate', ({ currentTime }) => {
        if (pending.current) return;
        rememberPlayback(resumeKey, currentTime, player.duration);
        // Moving again: the seek is on screen, not only asked for.
        if (Math.abs(currentTime - resumeAt) > 0.1) setDrawn(true);
      }),
      player.addListener('videoTrackChange', ({ videoTrack }) => {
        if (videoTrack && videoTrack.size.width > 0 && videoTrack.size.height > 0) {
          setRatio(videoTrack.size.width / videoTrack.size.height);
        }
      }),
    ];
    // A change between the first render and this subscription is not lost.
    onStatus(player.status);
    return () => subscriptions.forEach((subscription) => subscription.remove());
  }, [player, resumeKey, resumeAt, autoPlay]);

  if (status === 'error') {
    return (
      <PreviewStatus
        className="flex-1 items-center justify-center p-8"
        icon={<Icon as={AlertCircle} size={32} className="text-muted-foreground mb-4" />}
        title={audio ? 'Failed to play audio' : 'Failed to play video'}
        detail="Try downloading the file instead"
      />
    );
  }

  return (
    <View className="flex-1 items-center justify-center gap-4 p-4" style={{ paddingBottom: 16 + bottomInset }}>
      {audio ? (
        <>
          <Icon as={MusicNotesIcon} size={40} className="text-muted-foreground" />
          <Text variant="muted" numberOfLines={2} className="text-center">
            {fileName}
          </Text>
        </>
      ) : null}
      <View className="w-full" style={{ aspectRatio: ratio, maxHeight: '100%' }}>
        <VideoView
          player={player}
          // Not while it loads: Android's controls over a black frame read as broken.
          nativeControls={loaded && (audio || started)}
          fullscreenOptions={{ enable: true }}
          contentFit="contain"
          accessibilityLabel={audio ? `Audio player: ${fileName}` : `Video player: ${fileName}`}
          // One that resumes draws its very first frame before it seeks: the still covers it.
          onFirstFrameRender={() => setDrawn((now) => now || !resumeAt)}
          style={{ flex: 1 }}
        />
        {poster && !drawn ? (
          <Image source={poster} accessible={false} pointerEvents="none" contentFit="contain" style={{ position: 'absolute', inset: 0 }} />
        ) : null}
        {loaded ? null : (
          <View className="absolute inset-0 items-center justify-center" pointerEvents="none">
            <KortixLoader size="small" />
          </View>
        )}
        {loaded && !audio && !started ? (
          <Pressable
            className="absolute inset-0 items-center justify-center"
            accessibilityRole="button"
            accessibilityLabel={`Play ${fileName}`}
            onPress={() => {
              setStarted(true);
              player.play();
            }}>
            <View className="size-16 items-center justify-center rounded-full bg-black/50">
              <Icon as={PlayIcon} size={28} weight="fill" className="text-white" />
            </View>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}
