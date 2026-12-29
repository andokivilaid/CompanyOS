/**
 * SandboxPreviewSheet — the in-session preview viewer (KRTX-602).
 *
 * A `show` output's localhost / HTML-file preview and a running app named
 * under a message open HERE: a full-height bottom sheet over the session, with
 * the title row's one-tap X. The session stays mounted underneath, so closing
 * returns to the exact scroll position — no reload, no drawer round-trip.
 *
 * It replaces the Browser page tab for the primary tap. The Browser page tab
 * (`BrowserPage`, opened by the explicit "open in the full browser" control)
 * still exists for back/forward/address-bar browsing, but it is no longer what
 * a preview row opens.
 *
 * The WebView carries the SDK's request headers (`authenticatedRequest`, the
 * live session token) and shared cookies ONLY for a sandbox-preview proxy URL
 * (`isTrustedProxyUrl`), exactly as `BrowserPage` does: any other origin or
 * API-host path must not see them.
 *
 * The session panel's Agent desktop is a `screenshot` instead of a page
 * (KRTX-6249): a picture of the computer's screen, read again every 5 s.
 */

import * as React from 'react';
import { View } from 'react-native';
import { Image } from 'expo-image';
import { WebView } from 'react-native-webview';
import type { BottomSheetModal } from '@gorhom/bottom-sheet';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { authenticatedRequest } from '@kortix/sdk';
import { API_URL } from '@/api/config';
import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';
import { KortixLoader } from '@/components/kortix/kortix-loader';
import { KortixBottomSheetModal } from '@/components/kortix/sheet';
import { useAndroidBack } from '@/components/kortix/use-android-back';
import { allowBrowserNavigation, isTrustedProxyUrl } from '@/lib/utils/html-embed';
import { THEME } from '@/lib/utils/theme';
import { useTone } from '@/lib/utils/tone';
import { useToolPreviewStore } from '@/stores/tool-preview-store';

/** How often the open desktop's picture is read again (web's `AgentDesktopCard`). */
const SCREENSHOT_REFRESH_MS = 5_000;

export function SandboxPreviewSheet() {
  const url = useToolPreviewStore((s) => s.url);
  const label = useToolPreviewStore((s) => s.label);
  const kind = useToolPreviewStore((s) => s.kind);
  const closePreview = useToolPreviewStore((s) => s.closePreview);
  const modalRef = React.useRef<BottomSheetModal>(null);
  const insets = useSafeAreaInsets();
  // The first URL presents the sheet. A renewed link only updates its content:
  // calling present() again could reopen a sheet the user is closing.
  const open = !!url;
  React.useEffect(() => {
    if (open) modalRef.current?.present();
  }, [open]);
  useAndroidBack(open, () => modalRef.current?.dismiss());

  const tone = useTone();
  const pageBackground = THEME[tone].background;

  const loading = (
    <View className="flex-1 items-center justify-center bg-background">
      <KortixLoader />
    </View>
  );

  return (
    <KortixBottomSheetModal
      ref={modalRef}
      // Over the sheet it was opened from (the session panel): closing it
      // returns there. With gorhom's default the panel did not come back (Android).
      stackBehavior="push"
      title={label || 'Preview'}
      snapPoints={['100%']}
      enableDynamicSizing={false}
      topInset={insets.top}
      // The page scrolls inside the WebView. A content pan would take the drag
      // on Android, so only the handle and title row drag the sheet.
      enablePanDownToClose
      enableContentPanningGesture={false}
      backgroundStyle={{ backgroundColor: pageBackground }}
      onDismiss={closePreview}>
      {!url ? (
        loading
      ) : kind === 'screenshot' ? (
        <LiveScreenshot key={url} url={url} loading={loading} />
      ) : (
        <PreviewPage key={url} url={url} pageBackground={pageBackground} loading={loading} />
      )}
    </KortixBottomSheetModal>
  );
}

// A URL owns its credential request. Changing or closing it unmounts this
// page, so an old credential cannot render even before the next effect runs.
function PreviewPage({ url, pageBackground, loading }: {
  url: string;
  pageBackground: string;
  loading: React.ReactElement;
}) {
  const [currentUrl, setCurrentUrl] = React.useState(url);
  const trusted = isTrustedProxyUrl(currentUrl, API_URL);
  const [credential, setCredential] = React.useState<
    { status: 'loading' } | { status: 'error' } | { status: 'ready'; headers: Record<string, string> }
  >({ status: 'loading' });
  const [attempt, setAttempt] = React.useState(0);

  React.useEffect(() => {
    if (!trusted) return;
    let alive = true;
    void authenticatedRequest(url).then(
      ({ headers }) => {
        if (alive) setCredential({ status: 'ready', headers });
      },
      () => { if (alive) setCredential({ status: 'error' }); },
    );
    return () => { alive = false; };
  }, [url, trusted, attempt]);

  if (trusted && credential.status === 'loading') return loading;
  if (trusted && credential.status === 'error') {
    return (
      <View className="flex-1 items-center justify-center gap-3 bg-background px-8">
        <Text variant="muted" className="text-center" accessibilityLiveRegion="polite">
          Unable to load preview credentials. Try again.
        </Text>
        <Button variant="secondary" size="sm" className="rounded-full"
          accessibilityLabel="Retry preview credentials"
          onPress={() => {
            setCredential({ status: 'loading' });
            setAttempt((value) => value + 1);
          }}>
          <Text>Retry</Text>
        </Button>
      </View>
    );
  }
  return (
    <WebView
      source={{
        uri: currentUrl,
        headers: trusted && credential.status === 'ready' ? credential.headers : undefined,
      }}
      originWhitelist={['*']}
      onShouldStartLoadWithRequest={allowBrowserNavigation}
      onNavigationStateChange={(nav) => setCurrentUrl(nav.url)}
      startInLoadingState
      renderLoading={() => loading}
      javaScriptEnabled
      domStorageEnabled
      sharedCookiesEnabled={trusted}
      style={{ flex: 1, backgroundColor: pageBackground }}
    />
  );
}

/** The desktop's picture. Each read asks for the current token, so a long watch outlives one. */
function LiveScreenshot({ url, loading }: { url: string; loading: React.ReactElement }) {
  const [source, setSource] = React.useState<{ uri: string; headers: Record<string, string> } | null>(null);
  const [status, setStatus] = React.useState<'loading' | 'shown' | 'failed'>('loading');

  React.useEffect(() => {
    let alive = true;
    const read = () =>
      void authenticatedRequest(`${url}?t=${Date.now()}`).then(
        (request) => { if (alive) setSource({ uri: request.url, headers: request.headers }); },
        () => { if (alive) setStatus('failed'); },
      );
    read();
    const timer = setInterval(read, SCREENSHOT_REFRESH_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [url]);

  return (
    <View className="flex-1 bg-background">
      <Image
        source={source}
        contentFit="contain"
        cachePolicy="none"
        style={{ flex: 1 }}
        accessibilityLabel="The screen of the agent's computer"
        onLoad={() => setStatus('shown')}
        onError={() => setStatus('failed')}
      />
      {status === 'shown' ? null : (
        <View className="absolute inset-0 bg-background">
          {status === 'loading' ? loading : (
            <View className="flex-1 items-center justify-center px-8">
              <Text variant="muted" className="text-center" accessibilityLiveRegion="polite">
                The agent desktop is not running. It shows here when it starts.
              </Text>
            </View>
          )}
        </View>
      )}
    </View>
  );
}
