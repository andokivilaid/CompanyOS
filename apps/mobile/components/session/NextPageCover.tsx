/**
 * NextPageCover — the tapped page's header, drawn over the project page while
 * the Android drawer slides away.
 *
 * The drawer covers the whole page on Android, and the page a row opens takes
 * a few hundred milliseconds to mount on a slow phone. Without a cover the
 * drawer slid off the page that was open before, and the tapped page popped in
 * after it. The cover goes up in the commit that starts the close
 * (`coverWithNextPage`, `lib/session/next-page.ts`), so the drawer uncovers
 * the header of the page that was tapped; it comes down once that page has
 * mounted and drawn (`uncoverNextPage`).
 *
 * It takes no touches and has no motion. iOS never shows it: its sidebar sits
 * behind the page.
 */
import * as React from 'react';
import { StyleSheet, View } from 'react-native';

import { PageFrame } from '@/components/kortix/page-frame';
import { SettingsHeader } from '@/components/kortix/settings-list';
import { FloatingMenuButton } from '@/components/session/FloatingMenuButton';
import { SessionThreadTitle } from '@/components/session/SessionThreadTitle';
import { useNextPage, type NextPage } from '@/lib/session/next-page';

const noop = () => {};

/**
 * The three headers stay mounted, invisible: showing one is then a new title
 * and an opacity, not a tree to build at the tap (~100 ms on a slow phone).
 */
export function NextPageCover() {
  return (
    <>
      <Layer kind="page" />
      <Layer kind="thread" />
      <Layer kind="sheet" />
    </>
  );
}

function Layer({ kind }: { kind: NextPage['kind'] }) {
  const title = useNextPage((state) => (state.page?.kind === kind ? state.page.title : null));
  const lastTitle = React.useRef(' ');
  if (title !== null) lastTitle.current = title;
  return (
    <View
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[StyleSheet.absoluteFill, { opacity: title === null ? 0 : 1 }]}
      className="bg-background">
      <Header kind={kind} title={lastTitle.current} />
    </View>
  );
}

const Header = React.memo(function Header({ kind, title }: NextPage) {
  if (kind === 'page') return <PageFrame large title={title} onOpenDrawer={noop} />;
  if (kind === 'sheet') return <SettingsHeader title={title} onClose={noop} />;
  return <FloatingMenuButton onPress={noop} fade title={<SessionThreadTitle title={title} />} />;
});
