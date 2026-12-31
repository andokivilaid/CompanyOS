/**
 * PastedTextSheet — a "Pasted text" tile's full text (a sent message's tile,
 * a composer's tile). The sheet Recent files opens (`FilePreviewSheet`), cut
 * down: close at the left, "Pasted text" centred, Copy at the right,
 * the text as the body. No pinned bar: the text is already in the chat, so
 * there is nothing to download or add.
 *
 * Mounted once in `app/_layout.tsx`; `openPastedText` (stores/pasted-text-store)
 * opens it, and its close clears the store. Stays unmounted (and avoids pulling
 * in sheet/preview modules) until the first time a paste tile is tapped.
 */
import * as React from 'react';
import type { BottomSheetModal } from '@gorhom/bottom-sheet';

import { usePastedTextStore } from '@/stores/pasted-text-store';

const SNAP_POINTS = ['100%'];

// The preview renderers pull in markdown, Mermaid and math. Loaded on first
// open; Metro's `require` is synchronous and cached: no Suspense, no fallback flash.
function TextPreviewBody({ content }: { content: string }) {
  const { TextPreview } =
    require('@/components/files/FilePreviewRenderers') as typeof import('@/components/files/FilePreviewRenderers');
  return <TextPreview content={content} />;
}

function PastedTextSheetModal() {
  const { useColorScheme } = require('nativewind') as typeof import('nativewind');
  const { useSafeAreaInsets } =
    require('react-native-safe-area-context') as typeof import('react-native-safe-area-context');
  const { FilePreviewBottomInsetContext } =
    require('@/components/files/file-preview-inset-context') as typeof import('@/components/files/file-preview-inset-context');
  const { CopyContentButton, KortixBottomSheetModal, useSheetOpenMove } =
    require('@/components/kortix/sheet') as typeof import('@/components/kortix/sheet');
  const { THEME } = require('@/lib/utils/theme') as typeof import('@/lib/utils/theme');

  const text = usePastedTextStore((s) => s.text);
  const close = usePastedTextStore((s) => s.close);
  const modalRef = React.useRef<BottomSheetModal>(null);
  const insets = useSafeAreaInsets();
  const { colorScheme } = useColorScheme();
  const pageBackground = THEME[colorScheme === 'dark' ? 'dark' : 'light'].background;

  // Present one frame after mount so the sheet attaches before opening, and
  // dismiss cleanly if the store clears programmatically (e.g. sign-out).
  const { markDismissed } = useSheetOpenMove(modalRef, text !== null);

  const handleDismiss = React.useCallback(() => {
    markDismissed();
    close();
  }, [markDismissed, close]);

  return (
    <KortixBottomSheetModal
      ref={modalRef}
      title="Pasted text"
      titleTrailing={text ? <CopyContentButton text={text} label="Copy pasted text" /> : undefined}
      snapPoints={SNAP_POINTS}
      enableDynamicSizing={false}
      topInset={insets.top}
      enablePanDownToClose
      enableContentPanningGesture={false}
      backgroundStyle={{ backgroundColor: pageBackground }}
      onDismiss={handleDismiss}>
      {text !== null ? (
        <FilePreviewBottomInsetContext.Provider value={insets.bottom}>
          <TextPreviewBody content={text} />
        </FilePreviewBottomInsetContext.Provider>
      ) : null}
    </KortixBottomSheetModal>
  );
}

export function PastedTextSheet() {
  const isOpen = usePastedTextStore((s) => s.text !== null);
  const [mounted, setMounted] = React.useState(isOpen);
  if (isOpen && !mounted) setMounted(true);
  if (!mounted) return null;
  return <PastedTextSheetModal />;
}
