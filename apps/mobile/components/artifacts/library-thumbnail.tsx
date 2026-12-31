/**
 * The small preview at the start of a Library row (KRTX-5421): the top of the
 * item's page, laid out at a desktop width and scaled into a 16:10 tile, as
 * web's gallery cards and the mobile Apps cards frame it.
 *
 * The tile always shows the item's kind glyph at the same size. The page
 * draws over it only once it has loaded and holds something
 * (`PREVIEW_CONTENT_JS`): an item with no page (a PDF, an App with no
 * preview), an empty page, a failed or slow load (`PREVIEW_TIMEOUT_MS`) or a
 * killed web process keeps the glyph. No broken image, no layout shift.
 *
 * Cost: the page mounts a frame only for rows on screen (`live`). At most
 * `PREVIEW_CONCURRENCY` frames load at once (`slots`); a frame that has drawn
 * gives its slot to the next row and stays while its row is on screen.
 *
 * Snapshot: once a page has drawn, the tile captures it once
 * (`makeImageFromView`, Skia; `captureRef`, react-native-view-shot, on Android,
 * whose build leaves Skia out) and draws that picture in place of the frame,
 * which then unmounts. A row that comes back, or a list that regains focus,
 * shows the picture at once and loads nothing. The pictures live in memory
 * for the app session (sign-out clears them), one per preview key and theme (an edit, a new
 * release or a Light/Dark switch captures again). A capture that fails or comes back blank
 * (`isBlankSnapshot`) keeps the live frame, as before.
 *
 * An artifact page loads from its signed `view_url` as the viewer does
 * (`ArtifactWebView`): no Authorization header and only its own content
 * directory. An App loads through the same cached access session as its Apps
 * card.
 *
 * Cookies: on iOS an artifact preview is `incognito`, its own store. Android
 * has one process-wide store and `incognito` empties it on every mount
 * (react-native-webview calls `CookieManager.removeAllCookies`), which would
 * sign out every App WebView while the list scrolls. So on Android the page
 * shares the store and refuses third-party cookies; it still reaches no
 * Kortix cookie: the content server sends every page as a CSP sandbox (an
 * opaque origin on the API host, `artifacts/content-routes.ts`), and the API
 * host's one cookie, `__preview_session`, is HttpOnly, SameSite=Lax and
 * scoped to `/v1/p/`.
 */

import * as React from 'react';
import { Platform, StyleSheet, TurboModuleRegistry, View, type ViewStyle } from 'react-native';
import { Image, type ImageRef } from 'expo-image';
import { WebView } from 'react-native-webview';
import type { App, Artifact } from '@kortix/sdk';
import { useAppAccess } from '@kortix/sdk/react';

import { Icon } from '@/components/ui/icon';
import {
  artifactContentPrefix,
  artifactPreviewUrl,
  decideArtifactNavigation,
} from '@/lib/artifacts/artifacts';
import type { AppIcon } from '@/lib/icons';
import {
  PREVIEW_CONTENT_JS,
  PREVIEW_INJECTED_JS,
  PREVIEW_TIMEOUT_MS,
  SNAPSHOT_DELAY_MS,
  allowPreviewNavigation,
  appPreviewState,
  isBlankSnapshot,
  previewKey,
  rawCapturePixels,
  type PreviewSlots,
} from '@/lib/projects/app-preview';
import { librarySnapshot, rememberLibrarySnapshot } from '@/lib/projects/library-snapshots';
import { decidePreviewNavigation } from '@/lib/utils/html-embed';
import { resolveLocalUrl } from '@/lib/utils/resolve-local-url';
import { THEME, withAlpha } from '@/lib/utils/theme';
import { useTone } from '@/lib/utils/tone';

const ROW_THUMBNAIL_WIDTH = 56;
const ROW_THUMBNAIL_HEIGHT = 38;
const CARD_PREVIEW_ASPECT = 16 / 9;
const SNAPSHOT_JPEG_QUALITY = 75;

/**
 * At most this many Library thumbnail WebViews load concurrently: 1 on Android
 * (heavy Chromium renderer surface per WebView) and 2 on iOS.
 */
export function libraryPreviewConcurrency(): number {
  return Platform.OS === 'android' ? 1 : 2;
}

let snapshotFileSeq = 0;

async function writeSnapshotCacheFile(bytes: Uint8Array): Promise<string | null> {
  try {
    const fs = (await import('expo-file-system')) as typeof import('expo-file-system');
    if (!fs?.File || !fs?.Paths?.cache) return null;
    const file = new fs.File(fs.Paths.cache, `library-thumb-${Date.now()}-${++snapshotFileSeq}.jpg`);
    file.create({ overwrite: true });
    await file.write(bytes);
    return file.uri;
  } catch {
    return null;
  }
}

/**
 * `row` and `card` are the Library's list and grid. `inbox` and `inbox-tile` are
 * the page alone, 16:9 and as wide as its box: the picture in an Inbox row and a
 * tile of an opened one.
 */
export type LibraryThumbnailVariant = 'row' | 'card' | 'inbox' | 'inbox-tile';

/** A picture is as wide as its box, so each size keeps its own; the card's is the sharpest. */
const sizedKey = (key: string, variant: LibraryThumbnailVariant) =>
  variant === 'card' ? key : `${key}:${variant}`;

/** Small enough that Android would crop the page (`HALF`). */
const drawnAtHalf = (variant: LibraryThumbnailVariant) => variant === 'row' || variant === 'inbox';

/** One preview per saved state: an edit loads again (an App: per release, `previewKey`). */
export const artifactPreviewKey = (artifact: Pick<Artifact, 'artifact_id' | 'updated_at'>) =>
  `${artifact.artifact_id}:${artifact.updated_at}`;

/** A page follows Light/Dark, so its picture is kept once per theme. */
const themedKey = (key: string, tone: ReturnType<typeof useTone>) => `${key}:${tone}`;

/** Returns the best already-decoded snapshot for `key` (preferring high-res card capture). */
export function getCachedLibrarySnapshot(
  previewKeyStr: string,
  tone: ReturnType<typeof useTone>
): ImageRef | undefined {
  const key = themedKey(previewKeyStr, tone);
  return librarySnapshot(key) ?? librarySnapshot(`${key}:row`);
}

/**
 * The captured picture of `key` in this theme, and a setter that stores one and redraws the tile.
 * Card snapshots live under `key`; every other size lives under its own key (`sizedKey`) and reuses
 * `key` whenever a crisp card capture already exists so switching list → grid never
 * stretches a tiny 56pt bitmap.
 */
function useSnapshot(previewKeyStr: string, variant: LibraryThumbnailVariant) {
  const key = themedKey(previewKeyStr, useTone());
  const [, redraw] = React.useReducer((n: number) => n + 1, 0);
  const storeKey = sizedKey(key, variant);
  const save = React.useCallback(
    (picture: ImageRef) => {
      rememberLibrarySnapshot(storeKey, picture);
      redraw();
    },
    [storeKey]
  );
  const picture = librarySnapshot(key) ?? librarySnapshot(storeKey);
  return [picture, save] as const;
}

/**
 * A row's page is laid out at twice the row's size and drawn at half: Android
 * does not zoom a page below 0.1, and a row needs less.
 */
const HALF: ViewStyle = {
  position: 'absolute',
  top: 0,
  left: 0,
  width: '200%',
  height: '200%',
  transform: [{ scale: 0.5 }],
  transformOrigin: 'top left',
};

type FrameView = React.ComponentRef<typeof View>;

/** Enough pixels to tell a page from an empty one. */
const BLANK_CHECK = { width: 64, height: 36 } as const;

/** Android's capture. A binary without the native module (Expo Go, an older build) keeps the live frame. */
async function captureAndroidSnapshot(view: React.RefObject<FrameView | null>): Promise<ImageRef | null> {
  if (!TurboModuleRegistry.get('RNViewShot')) return null;
  // Required here, not at the top: a binary without the module never evaluates the package.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { captureRef } = require('react-native-view-shot') as typeof import('react-native-view-shot');
  const raw = await captureRef(view, { ...BLANK_CHECK, format: 'raw', result: 'base64' });
  if (isBlankSnapshot(rawCapturePixels(raw))) return null;
  // WebP keeps a page with no background of its own transparent; JPEG would fill it black.
  const uri = await captureRef(view, { format: 'webp', quality: SNAPSHOT_JPEG_QUALITY / 100, result: 'tmpfile' });
  return Image.loadAsync({ uri });
}

/** The page inside `view`, decoded; null when the capture fails or is blank. */
async function captureSnapshot(view: React.RefObject<FrameView | null>): Promise<ImageRef | null> {
  try {
    if (Platform.OS !== 'ios') return await captureAndroidSnapshot(view);
    // Loaded on first capture: the Library screen does not pull Skia in at startup.
    const { ImageFormat, makeImageFromView } = await import('@shopify/react-native-skia');
    // Skia reads the ref's native tag (`findNodeHandle`); its type predates React Native's element refs.
    const shot = await makeImageFromView(view as unknown as React.RefObject<number>);
    if (!shot) return null;
    const jpegFormat = ImageFormat?.JPEG;
    let uri: string | null = null;
    try {
      if (!isBlankSnapshot(shot.readPixels())) {
        const bytes =
          typeof shot.encodeToBytes === 'function'
            ? shot.encodeToBytes(jpegFormat, SNAPSHOT_JPEG_QUALITY)
            : null;
        if (bytes && bytes.length > 0) {
          uri = await writeSnapshotCacheFile(bytes);
        }
        if (!uri) {
          const jpeg = shot.encodeToBase64(jpegFormat, SNAPSHOT_JPEG_QUALITY);
          if (jpeg) uri = `data:image/jpeg;base64,${jpeg}`;
        }
      }
    } finally {
      shot.dispose();
    }
    return uri ? await Image.loadAsync({ uri }) : null;
  } catch {
    return null;
  }
}

interface PreviewProps {
  /** Layout variant: compact 56×38pt row tile (default) or full-width 16:9 editorial card preview. */
  variant?: LibraryThumbnailVariant;
  /** The row is on screen and its page is in front: a frame may mount. */
  live: boolean;
  /** Preview failed flag (or set of failed keys for backward compatibility). */
  failed: boolean | ReadonlySet<string>;
  slots: PreviewSlots;
  onFail: (key: string) => void;
}

function isPreviewFailed(failed: boolean | ReadonlySet<string>, key: string): boolean {
  return typeof failed === 'boolean' ? failed : failed.has(key);
}

export const ArtifactThumbnail = React.memo(function ArtifactThumbnail({
  artifact,
  icon,
  variant = 'row',
  live,
  failed,
  slots,
  onFail,
}: PreviewProps & { artifact: Artifact; icon: AppIcon }) {
  const url = artifactPreviewUrl(artifact);
  const key = artifactPreviewKey(artifact);
  const slotId = variant === 'row' ? key : `${key}:${variant}`;
  const [snapshot, onSnapshot] = useSnapshot(key, variant);
  const previewFailed = isPreviewFailed(failed, key);
  return (
    <Tile variant={variant} icon={icon} snapshot={url ? snapshot : undefined}>
      {!snapshot && live && url && !previewFailed ? (
        <ArtifactPreview
          key={slotId}
          id={key}
          slotId={slotId}
          url={url}
          half={drawnAtHalf(variant)}
          slots={slots}
          onFail={onFail}
          onSnapshot={onSnapshot}
        />
      ) : null}
    </Tile>
  );
});

export const AppThumbnail = React.memo(function AppThumbnail({
  app,
  projectId,
  icon,
  variant = 'row',
  live,
  failed,
  slots,
  onFail,
}: PreviewProps & { app: App; projectId: string; icon: AppIcon }) {
  const key = previewKey(app);
  const slotId = variant === 'row' ? key : `${key}:${variant}`;
  const [snapshot, onSnapshot] = useSnapshot(key, variant);
  // A picture is shown only while the app may still be previewed.
  const previewable = appPreviewState(app) === 'live';
  const previewFailed = isPreviewFailed(failed, key);
  return (
    <Tile
      variant={variant}
      icon={icon}
      iconUri={app.icon_url ?? null}
      snapshot={previewable ? snapshot : undefined}>
      {!snapshot && live && previewable && !previewFailed ? (
        <AppPreview
          key={slotId}
          id={key}
          slotId={slotId}
          app={app}
          projectId={projectId}
          half={drawnAtHalf(variant)}
          slots={slots}
          onFail={onFail}
          onSnapshot={onSnapshot}
        />
      ) : null}
    </Tile>
  );
});

/**
 * The fixed tile / editorial preview well: shows a refined kind emblem (or App
 * icon) underneath, with the live WebView or cached retina snapshot drawn crisply
 * over it. Decorative: the parent card/row names the item.
 */
function Tile({
  variant,
  icon,
  iconUri = null,
  snapshot,
  children,
}: {
  variant: LibraryThumbnailVariant;
  icon: AppIcon;
  iconUri?: string | null;
  snapshot?: ImageRef;
  children: React.ReactNode;
}) {
  // The URL that failed, not a flag: a new signed URL is tried again.
  const [failedUri, setFailedUri] = React.useState<string | null>(null);
  const showIcon = !!iconUri && failedUri !== iconUri;
  const tone = useTone();
  const isDark = tone === 'dark';
  const palette = THEME[tone];
  const outlineColor = withAlpha(palette.foreground, isDark ? 0.08 : 0.06);
  const frameLineColor = withAlpha(palette.foreground, isDark ? 0.1 : 0.07);
  const frameBorderColor = withAlpha(palette.foreground, isDark ? 0.11 : 0.08);

  if (variant === 'card') {
    return (
      <View
        testID="library-thumbnail"
        className="w-full items-center justify-center overflow-hidden bg-card"
        style={{
          aspectRatio: CARD_PREVIEW_ASPECT,
          borderRadius: 14,
          borderCurve: 'continuous',
        }}
        accessible={false}
        importantForAccessibility="no-hide-descendants"
        accessibilityElementsHidden>
        {/* Subtle editorial preview sheet frame while loading or for non-previewable files (PDF/office). */}
        <View
          className="items-center justify-center bg-popover"
          style={{
            width: '58%',
            height: '74%',
            borderRadius: 10,
            borderCurve: 'continuous',
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: frameBorderColor,
            paddingHorizontal: 18,
            paddingVertical: 14,
            gap: 10,
          }}>
          <View className="items-center justify-center">
            {showIcon ? (
              <Image
                testID="library-app-icon"
                source={{ uri: iconUri }}
                style={{ width: 28, height: 28, borderRadius: 6 }}
                contentFit="contain"
                onError={() => setFailedUri(iconUri)}
              />
            ) : (
              <Icon as={icon} size={24} className="text-muted-foreground" />
            )}
          </View>
          <View style={{ width: '100%', gap: 6, alignItems: 'center' }}>
            <View
              style={{
                width: '72%',
                height: 5,
                borderRadius: 3,
                backgroundColor: frameLineColor,
              }}
            />
            <View
              style={{
                width: '48%',
                height: 5,
                borderRadius: 3,
                backgroundColor: frameLineColor,
              }}
            />
          </View>
        </View>
        {snapshot ? (
          <Image
            testID="library-snapshot"
            source={snapshot}
            contentFit="cover"
            style={StyleSheet.absoluteFill}
          />
        ) : null}
        {children}
        {/* Crisp 1px inner preview well outline, above image/WebView so light pages stay framed. */}
        <View
          pointerEvents="none"
          style={[
            StyleSheet.absoluteFill,
            {
              borderRadius: 14,
              borderCurve: 'continuous',
              borderWidth: 1,
              borderColor: outlineColor,
            },
          ]}
        />
      </View>
    );
  }

  const frame: ViewStyle =
    variant === 'row'
      ? { width: ROW_THUMBNAIL_WIDTH, height: ROW_THUMBNAIL_HEIGHT }
      : { width: '100%', aspectRatio: CARD_PREVIEW_ASPECT };
  const iconSize = variant === 'inbox-tile' ? 28 : 18;

  return (
    <View
      testID="library-thumbnail"
      className="items-center justify-center overflow-hidden bg-card"
      style={{
        ...frame,
        borderRadius: 10,
        borderCurve: 'continuous',
      }}
      accessible={false}
      importantForAccessibility="no-hide-descendants"
      accessibilityElementsHidden>
      {showIcon ? (
        <Image
          testID="library-app-icon"
          source={{ uri: iconUri }}
          style={{ width: iconSize, height: iconSize }}
          contentFit="contain"
          onError={() => setFailedUri(iconUri)}
        />
      ) : (
        <Icon as={icon} size={iconSize} className="text-muted-foreground" />
      )}
      {snapshot ? (
        <Image
          testID="library-snapshot"
          source={snapshot}
          contentFit="cover"
          style={StyleSheet.absoluteFill}
        />
      ) : null}
      {children}
      <View
        pointerEvents="none"
        style={[
          StyleSheet.absoluteFill,
          {
            borderRadius: 10,
            borderCurve: 'continuous',
            borderWidth: 1,
            borderColor: outlineColor,
          },
        ]}
      />
    </View>
  );
}

/**
 * A load turn: the row waits for one of the page's slots, and gives it back
 * once its page has drawn (the frame stays) or when it leaves the screen.
 */
function useLoadTurn(slots: PreviewSlots, id: string) {
  const [drawn, setDrawn] = React.useState(false);
  React.useEffect(() => {
    if (drawn) return;
    slots.want(id);
    return () => slots.drop(id);
  }, [drawn, slots, id]);
  const granted = React.useSyncExternalStore(slots.subscribe, () => slots.granted(id));
  const onDrawn = React.useCallback(() => setDrawn(true), []);
  return { mayLoad: drawn || granted, onDrawn };
}

type SnapshotProps = { onSnapshot: (picture: ImageRef) => void };

function ArtifactPreview({
  id,
  slotId,
  url,
  half,
  slots,
  onFail,
  onSnapshot,
}: SnapshotProps & {
  id: string;
  slotId: string;
  url: string;
  half: boolean;
  slots: PreviewSlots;
  onFail: (key: string) => void;
}) {
  const turn = useLoadTurn(slots, slotId);
  const fail = React.useCallback(() => onFail(id), [id, onFail]);
  if (!turn.mayLoad) return null;
  return (
    <PreviewFrame
      url={resolveLocalUrl(url)}
      artifact
      half={half}
      onDrawn={turn.onDrawn}
      onFail={fail}
      onSnapshot={onSnapshot}
    />
  );
}

function AppPreview({
  id,
  slotId,
  app,
  projectId,
  half,
  slots,
  onFail,
  onSnapshot,
}: SnapshotProps & {
  id: string;
  slotId: string;
  app: App;
  projectId: string;
  half: boolean;
  slots: PreviewSlots;
  onFail: (key: string) => void;
}) {
  const turn = useLoadTurn(slots, slotId);
  const fail = React.useCallback(() => onFail(id), [id, onFail]);
  // The same cached access session the Apps card and web's card use.
  const access = useAppAccess(projectId, app.app_id, { policy: false, session: turn.mayLoad });
  const sessionFailed = turn.mayLoad && access.session.isError;
  React.useEffect(() => {
    if (sessionFailed) fail();
  }, [sessionFailed, fail]);
  const url = turn.mayLoad ? access.session.data?.url : undefined;
  return url ? (
    <PreviewFrame
      url={url}
      artifact={false}
      half={half}
      onDrawn={turn.onDrawn}
      onFail={fail}
      onSnapshot={onSnapshot}
    />
  ) : null;
}

/**
 * The page, scaled into the tile (`PREVIEW_INJECTED_JS`), taking no input.
 * Hidden until `PREVIEW_CONTENT_JS` reports content. After the first load no
 * top-frame navigation runs (`allowPreviewNavigation`).
 */
function PreviewFrame({
  url,
  artifact,
  half,
  onDrawn,
  onFail,
  onSnapshot,
}: SnapshotProps & {
  url: string;
  artifact: boolean;
  /** Lay the page out at twice the box and draw it at half (`HALF`). */
  half: boolean;
  onDrawn: () => void;
  onFail: () => void;
}) {
  // Read once: a refetched access session mints a new URL, and following it
  // would reload a preview that is already showing.
  const [source] = React.useState(() => ({ uri: url }));
  const prefix = artifact ? artifactContentPrefix(url) : null;
  const [shown, setShown] = React.useState(false);
  const shownRef = React.useRef(false);
  const loadedRef = React.useRef(false);
  const onFailRef = React.useRef(onFail);
  onFailRef.current = onFail;
  const onSnapshotRef = React.useRef(onSnapshot);
  onSnapshotRef.current = onSnapshot;
  const frameRef = React.useRef<FrameView>(null);

  React.useEffect(() => {
    const timer = setTimeout(() => {
      if (!shownRef.current) onFailRef.current();
    }, PREVIEW_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, []);

  // Once the page shows, capture it once; the tile then draws the picture and drops this frame.
  React.useEffect(() => {
    if (!shown) return;
    let alive = true;
    const timer = setTimeout(() => {
      void captureSnapshot(frameRef).then((picture) => {
        if (alive && picture) onSnapshotRef.current(picture);
      });
    }, SNAPSHOT_DELAY_MS);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [shown]);

  const failNow = () => onFailRef.current();
  // An artifact stays in its content directory; an App's first load follows
  // its access redirects. Nothing opens outside: a refused URL just stops.
  const allowed = (target: string, isTopFrame: boolean | undefined) =>
    (artifact
      ? !!prefix && decideArtifactNavigation(target, prefix, { isTopFrame }) === 'allow'
      : decidePreviewNavigation(target, { mode: 'browser' }) === 'allow') &&
    allowPreviewNavigation(loadedRef.current, isTopFrame);
  return (
    <View ref={frameRef} collapsable={false} style={StyleSheet.absoluteFill} pointerEvents="none">
      <View style={half ? HALF : StyleSheet.absoluteFill}>
        <WebView
          source={source}
          style={{ flex: 1, backgroundColor: 'transparent', opacity: shown ? 1 : 0 }}
          injectedJavaScriptBeforeContentLoaded={PREVIEW_INJECTED_JS}
          injectedJavaScript={PREVIEW_CONTENT_JS}
          onMessage={(event) => {
            if (shownRef.current) return;
            if (event.nativeEvent.data === 'empty') failNow();
            if (event.nativeEvent.data !== 'content') return;
            shownRef.current = true;
            setShown(true);
            onDrawn();
          }}
          javaScriptEnabled
          scalesPageToFit
          scrollEnabled={false}
          bounces={false}
          overScrollMode="never"
          showsVerticalScrollIndicator={false}
          showsHorizontalScrollIndicator={false}
          mediaPlaybackRequiresUserAction
          mediaCapturePermissionGrantType="deny"
          setSupportMultipleWindows={false}
          javaScriptCanOpenWindowsAutomatically={false}
          allowsLinkPreview={false}
          textInteractionEnabled={false}
          geolocationEnabled={false}
          // Never `incognito` on Android: it empties the shared cookie store
          // (the file comment says why the page stays isolated without it).
          incognito={artifact && Platform.OS === 'ios'}
          thirdPartyCookiesEnabled={!artifact}
          // `*`: every navigation reaches the guard, not `Linking.openURL`.
          originWhitelist={['*']}
          onShouldStartLoadWithRequest={(request) => allowed(request.url, request.isTopFrame)}
          onLoad={() => {
            loadedRef.current = true;
          }}
          onError={failNow}
          onHttpError={failNow}
          onContentProcessDidTerminate={failNow}
          onRenderProcessGone={failNow}
        />
      </View>
    </View>
  );
}
