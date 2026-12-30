/**
 * The preview on a Library card (KRTX-5421, KRTX-6255): the top of the item's
 * page, laid out at a desktop width and scaled into a sheet that rises from a
 * 16:9 well, as web's gallery cards frame it (`artifact-card.tsx`).
 *
 * The sheet always shows the item's kind glyph at the same size. The page
 * draws over it only once it has loaded and holds something
 * (`PREVIEW_CONTENT_JS`): an item with no page (a PDF, an App with no
 * preview), an empty page, a failed or slow load (`PREVIEW_TIMEOUT_MS`) or a
 * killed web process keeps the glyph. No broken image, no layout shift.
 *
 * Cost: the page mounts a frame only for cards on screen (`live`). At most
 * `PREVIEW_CONCURRENCY` frames load at once (`slots`); a frame that has drawn
 * gives its slot to the next card and stays while its card is on screen.
 *
 * Snapshot: once a page has drawn, the tile captures it once
 * (`makeImageFromView`, Skia) and draws that picture in place of the frame,
 * which then unmounts. A card that comes back, or a list that regains focus,
 * shows the picture at once and loads nothing. The pictures live in memory
 * for the app session (sign-out clears them), one per preview key (an edit or a new release
 * captures again). A capture that fails or comes back blank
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
import { Platform, StyleSheet, View } from 'react-native';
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
  type PreviewSlots,
} from '@/lib/projects/app-preview';
import { librarySnapshot, rememberLibrarySnapshot } from '@/lib/projects/library-snapshots';
import { decidePreviewNavigation } from '@/lib/utils/html-embed';
import { resolveLocalUrl } from '@/lib/utils/resolve-local-url';

/** The well's width / height: web's card (`aspect-[16/9]`). */
const WELL_ASPECT = 16 / 9;

/** One preview per saved state: an edit loads again (an App: per release, `previewKey`). */
const artifactPreviewKey = (artifact: Artifact) => `${artifact.artifact_id}:${artifact.updated_at}`;

/** The captured picture of `key`, and a setter that stores one and redraws the tile. */
function useSnapshot(key: string) {
  const [, redraw] = React.useReducer((n: number) => n + 1, 0);
  const save = React.useCallback(
    (picture: ImageRef) => {
      rememberLibrarySnapshot(key, picture);
      redraw();
    },
    [key]
  );
  return [librarySnapshot(key), save] as const;
}

type FrameView = React.ComponentRef<typeof View>;

/** The page inside `view`, decoded; null when the capture fails or is blank. */
async function captureSnapshot(view: React.RefObject<FrameView | null>): Promise<ImageRef | null> {
  if (Platform.OS === 'web') return null;
  try {
    // Loaded on first capture: the Library screen does not pull Skia in at startup.
    const { makeImageFromView } = await import('@shopify/react-native-skia');
    // Skia reads the ref's native tag (`findNodeHandle`); its type predates React Native's element refs.
    const shot = await makeImageFromView(view as unknown as React.RefObject<number>);
    if (!shot) return null;
    const blank = isBlankSnapshot(shot.readPixels());
    const png = blank ? null : shot.encodeToBase64();
    shot.dispose();
    return png ? await Image.loadAsync({ uri: `data:image/png;base64,${png}` }) : null;
  } catch {
    return null;
  }
}

interface PreviewProps {
  /** The card is on screen and its page is in front: a frame may mount. */
  live: boolean;
  /** Preview keys that drew nothing: those cards keep their glyph until a pull to refresh. */
  failed: ReadonlySet<string>;
  slots: PreviewSlots;
  onFail: (key: string) => void;
}

export function ArtifactThumbnail({
  artifact,
  icon,
  live,
  failed,
  slots,
  onFail,
}: PreviewProps & { artifact: Artifact; icon: AppIcon }) {
  const url = artifactPreviewUrl(artifact);
  const key = artifactPreviewKey(artifact);
  const [snapshot, onSnapshot] = useSnapshot(key);
  return (
    <Tile icon={icon} snapshot={url ? snapshot : undefined}>
      {!snapshot && live && url && !failed.has(key) ? (
        <ArtifactPreview
          key={key}
          id={key}
          url={url}
          slots={slots}
          onFail={onFail}
          onSnapshot={onSnapshot}
        />
      ) : null}
    </Tile>
  );
}

export function AppThumbnail({
  app,
  projectId,
  icon,
  live,
  failed,
  slots,
  onFail,
}: PreviewProps & { app: App; projectId: string; icon: AppIcon }) {
  const key = previewKey(app);
  const [snapshot, onSnapshot] = useSnapshot(key);
  // A picture is shown only while the app may still be previewed.
  const previewable = appPreviewState(app) === 'live';
  return (
    <Tile icon={icon} iconUri={app.icon_url} snapshot={previewable ? snapshot : undefined}>
      {!snapshot && live && previewable && !failed.has(key) ? (
        <AppPreview
          key={key}
          id={key}
          app={app}
          projectId={projectId}
          slots={slots}
          onFail={onFail}
          onSnapshot={onSnapshot}
        />
      ) : null}
    </Tile>
  );
}

/**
 * The fixed well and its sheet: the glyph, and the page over it once it has
 * drawn. Decorative: the card names the item.
 */
function Tile({
  icon,
  iconUri,
  snapshot,
  children,
}: {
  icon: AppIcon;
  iconUri?: string | null;
  snapshot?: ImageRef;
  children: React.ReactNode;
}) {
  // The URL that failed, not a flag: a new signed URL is tried again.
  const [failedUri, setFailedUri] = React.useState<string | null>(null);
  return (
    <View
      testID="library-thumbnail"
      className="overflow-hidden rounded-2xl bg-secondary"
      style={{ aspectRatio: WELL_ASPECT }}
      accessible={false}
      importantForAccessibility="no-hide-descendants"
      accessibilityElementsHidden>
      <View className="absolute inset-x-[11%] bottom-0 top-[9%] items-center justify-center overflow-hidden rounded-t-lg border border-b-0 border-border bg-background">
        {iconUri && failedUri !== iconUri ? (
          <Image
            testID="library-app-icon"
            source={{ uri: iconUri }}
            style={{ width: 32, height: 32 }}
            contentFit="contain"
            onError={() => setFailedUri(iconUri)}
          />
        ) : (
          <Icon as={icon} size={32} className="text-muted-foreground" />
        )}
        {snapshot ? (
          <Image testID="library-snapshot" source={snapshot} style={StyleSheet.absoluteFill} />
        ) : null}
        {children}
      </View>
    </View>
  );
}

/**
 * A load turn: the card waits for one of the page's slots, and gives it back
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
  url,
  slots,
  onFail,
  onSnapshot,
}: SnapshotProps & {
  id: string;
  url: string;
  slots: PreviewSlots;
  onFail: (key: string) => void;
}) {
  const turn = useLoadTurn(slots, id);
  const fail = React.useCallback(() => onFail(id), [id, onFail]);
  if (!turn.mayLoad) return null;
  return (
    <PreviewFrame
      url={resolveLocalUrl(url)}
      artifact
      onDrawn={turn.onDrawn}
      onFail={fail}
      onSnapshot={onSnapshot}
    />
  );
}

function AppPreview({
  id,
  app,
  projectId,
  slots,
  onFail,
  onSnapshot,
}: SnapshotProps & {
  id: string;
  app: App;
  projectId: string;
  slots: PreviewSlots;
  onFail: (key: string) => void;
}) {
  const turn = useLoadTurn(slots, id);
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
  onDrawn,
  onFail,
  onSnapshot,
}: SnapshotProps & {
  url: string;
  artifact: boolean;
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
  );
}
