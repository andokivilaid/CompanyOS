/**
 * FilePreviewSheet — the one file preview of the app (Jay, 2026-09-22).
 *
 * The sheet Recent files opens, now shared: the file name as the title, a
 * close button at the far left, Copy at the far right (text files), the
 * document as the body, and the project drawer's pinned bar at the bottom —
 * Download, plus "Add to chat" when the caller can take the file.
 *
 * Every file open goes through this, so a file looks the same wherever it is
 * tapped: a Recent files row, a `show` tool's Preview, a read row, a generated
 * image. **`FileViewer` (the full-screen modal) is not used for any of those
 * any more.**
 *
 * An image or a video is a page of `MediaPager`: pinch or double-tap zooms, and
 * a swipe goes to the next one of its `gallery` (the reply's, or the file
 * list's). Its Copy and Download stand in the title row, so nothing covers the
 * picture (Jay, 2026-12-29); they, the title and Add to chat follow the open page.
 *
 * The body renders markdown, HTML, CSV, JSON, code, text, images, PDF, DOCX,
 * XLSX, PPTX, zip archives and SQLite, and plays video and audio — every type
 * web renders. A file it does not render — a legacy or non-Microsoft Office
 * file, a tar or other archive (`previewsInline`) — shows its file card and
 * fetches nothing; Download saves it on the device instead
 * (`lib/files/save-to-device`).
 */
import * as React from 'react';
import { View } from 'react-native';
import type { BottomSheetModal } from '@gorhom/bottom-sheet';
import { useColorScheme } from 'nativewind';

import { isSessionAttachmentRef } from '@kortix/sdk';
import * as FileSystem from 'expo-file-system/legacy';
import { SessionFileSourceProvider, useSessionFileSource } from '@/components/session/SessionFileScope';
import { FilePreview } from '@/components/files/FilePreviewRenderers';
import { FilePreviewBottomInsetContext } from '@/components/files/file-preview-webview';
import { MediaPager } from '@/components/files/media-pager';
import { useFilePreviewData } from '@/components/files/use-file-preview-data';
import { KortixLoader } from '@/components/kortix/kortix-loader';
import { PinnedBar, usePinnedBarInset } from '@/components/kortix/pinned-bar';
import { CopyContentButton, KortixBottomSheetModal, type SheetRef } from '@/components/kortix/sheet';
import { useToast } from '@/components/kortix/toast-provider';
import { showFileTypeIcon } from '@/components/session/tool/shared/tool-icons';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import { fetchToCache, toSandboxFile } from '@/lib/files/fetch-to-cache';
import { mediaIndex, mediaKind, type MediaItem } from '@/lib/files/media-items';
import { canShare, saveToPhone, shareFile } from '@/lib/files/photos';
import { previewFailure } from '@/lib/files/preview-failure';
import { haptics } from '@/lib/haptics';
import { DownloadSimpleIcon, InfoIcon, PlusIcon, ShareNetworkIcon } from '@/lib/icons';
import { useTranslation } from 'react-i18next';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { previewsInline, sessionFileKindLabel, type SessionFileKind } from '@/lib/session/session-files';
import { MOTION, THEME } from '@/lib/utils/theme';
import type { FileCaption } from '@/stores/tool-file-preview-store';
import { FilePreviewCaption } from '@/components/files/file-preview-caption';
import { DisclosureContent } from '@/components/session/chain-of-thought';
import { Easing } from 'react-native-reanimated';
import { useReduceMotion } from '@/lib/ui/reduce-motion';

/** What the sheet needs of a file. A tool path knows only its name and path. */
export interface PreviewFile {
  name: string;
  path: string;
  /** Set by Recent files; a tool path leaves it out and the card names the type from the extension. */
  kind?: SessionFileKind;
  /** A generated image's prompt and model, shown under it; only the image card's open sets it. */
  caption?: FileCaption;
  /** A direct link, for an image or a video with no path. */
  uri?: string;
}

/** `Button` default height: the pinned bar's row. */
const BAR_CONTROL_HEIGHT = 40;
/** The "3 of 8" line under the page. */
const COUNTER_HEIGHT = 32;
/** kortix-brand motion: a disclosure enters at `moderate` and leaves faster at `normal`, ease-out. */
const CAPTION_TIMING = {
  open: { duration: MOTION.duration.moderate, easing: Easing.bezier(...MOTION.easing.out) },
  close: { duration: MOTION.duration.normal, easing: Easing.bezier(...MOTION.easing.out) },
};

interface FilePreviewSheetProps {
  /** The file to show, or null while the sheet is closed. */
  file: PreviewFile | null;
  /** The images and videos to swipe between, `file` among them. A lone one needs none. */
  gallery?: readonly MediaItem[] | null;
  /** The session's sandbox: where the file loads from. */
  sandboxUrl: string | undefined;
  /** "Add to chat". Omit where there is no composer to add it to, and the bar keeps Download alone. */
  onAdd?: (file: PreviewFile) => void;
  /** The sheet closed: clear the caller's file. */
  onDismiss?: () => void;
  /** Pushed over another sheet (Recent files), rather than opened on its own. */
  pushed?: boolean;
}

/**
 * Only the handle and the title row drag the sheet, so a long document scrolls
 * inside it. The surface is the page colour, the same plane the file renderers
 * paint, so title row, preview, fades and actions read as one sheet.
 */
export const FilePreviewSheet = React.forwardRef<SheetRef, FilePreviewSheetProps>(
  ({ file: opened, gallery, sandboxUrl, onAdd, onDismiss, pushed = false }, ref) => {
    const source = useSessionFileSource();
    const modalRef = React.useRef<BottomSheetModal>(null);
    const { colorScheme } = useColorScheme();
    const pageBackground = THEME[colorScheme === 'dark' ? 'dark' : 'light'].background;
    // The previewed file's text, once it has loaded: what the title row's Copy copies.
    const [copyText, setCopyText] = React.useState('');
    // An image or a video is a page of the full view, with the others around it.
    const media = React.useMemo(() => openedMedia(opened, gallery), [opened, gallery]);
    const [turned, setTurned] = React.useState<{ media: OpenedMedia; index: number } | null>(null);
    const index = media ? (turned?.media === media ? turned.index : media.index) : 0;
    const page = media?.items[index];
    const file: PreviewFile | null = !media || !page || index === media.index
      ? opened
      : { name: page.name, path: page.path, ...(page.uri ? { uri: page.uri } : null), ...(page.caption ? { caption: page.caption } : null) };
    const [zoomed, setZoomed] = React.useState(false);

    React.useImperativeHandle(ref, () => ({
      open: () => modalRef.current?.present(),
      close: () => modalRef.current?.dismiss(),
    }));

    return (
      <KortixBottomSheetModal
        ref={modalRef}
        title={file?.name}
        titleTrailing={
          page && file ? (
            <React.Fragment key={page.key}>
              {canShare() ? <ShareButton file={file} sandboxUrl={sandboxUrl} source={source} /> : null}
              <DownloadButton file={file} sandboxUrl={sandboxUrl} source={source} />
            </React.Fragment>
          ) : copyText ? (
            <CopyContentButton text={copyText} />
          ) : undefined
        }
        titleTrailingButtons={page && canShare() ? 2 : 1}
        {...(pushed ? { stackBehavior: 'push' as const } : null)}
        enableDynamicSizing={false}
        // Zoomed, a drag down looks around the picture.
        enablePanDownToClose={!zoomed}
        enableContentPanningGesture={false}
        backgroundStyle={{ backgroundColor: pageBackground }}
        onDismiss={() => {
          setCopyText('');
          setTurned(null);
          setZoomed(false);
          onDismiss?.();
        }}>
        {file ? (
          <SessionFileSourceProvider source={source}>
            <FilePreviewBody
              // One body for a whole gallery: a swipe keeps the pages on either side.
              key={JSON.stringify([source?.key ?? sandboxUrl, (media ? opened : file)?.path])}
              file={file}
              pager={
                media
                  ? { items: media.items, index, onIndexChange: (next) => setTurned({ media, index: next }), onZoomChange: setZoomed }
                  : undefined
              }
              sandboxUrl={sandboxUrl}
              onCopyTextChange={setCopyText}
              onAdd={
                onAdd && file.path
                  ? () => {
                      haptics.selection();
                      modalRef.current?.dismiss();
                      onAdd(file);
                    }
                  : undefined
              }
            />
          </SessionFileSourceProvider>
        ) : null}
      </KortixBottomSheetModal>
    );
  },
);
FilePreviewSheet.displayName = 'FilePreviewSheet';

interface OpenedMedia {
  items: readonly MediaItem[];
  index: number;
}

/** The pages for an opened image or video; null for any other file. */
function openedMedia(file: PreviewFile | null, gallery?: readonly MediaItem[] | null): OpenedMedia | null {
  if (!file) return null;
  const kind = mediaKind(file.name);
  if (!kind) return null;
  const at = gallery ? mediaIndex(gallery, file) : -1;
  if (gallery && at >= 0) return { items: gallery, index: at };
  return { items: [{ key: file.uri ?? file.path, name: file.name, path: file.path, kind, ...(file.uri ? { uri: file.uri } : null) }], index: 0 };
}

/** Hands the open image or video to another app; the system sheet also copies it. */
function ShareButton({ file, sandboxUrl, source }: {
  file: PreviewFile;
  sandboxUrl: string | undefined;
  source: ReturnType<typeof useSessionFileSource>;
}) {
  const toast = useToast();
  const [busy, setBusy] = React.useState(false);
  const share = async () => {
    if (busy) return;
    haptics.tap();
    setBusy(true);
    try {
      await shareFile(await fetchToCache(file, sandboxUrl, source), file.name);
    } catch {
      haptics.warning();
      toast.error('Unable to share the file. Try again.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Button
      variant="ghost"
      size="icon"
      className="rounded-full"
      hitSlop={{ top: 10, bottom: 10, left: 10, right: 0 }}
      accessibilityLabel={busy ? 'Preparing to share' : 'Share'}
      accessibilityState={{ busy }}
      onPress={() => void share()}>
      {busy ? <KortixLoader size="small" /> : <Icon as={ShareNetworkIcon} size={20} className="text-foreground" />}
    </Button>
  );
}

/** Saves the open image or video on the device. */
function DownloadButton({ file, sandboxUrl, source }: {
  file: PreviewFile;
  sandboxUrl: string | undefined;
  source: ReturnType<typeof useSessionFileSource>;
}) {
  const { downloading, download } = useFileDownload(file, sandboxUrl, source);
  return (
    <Button
      variant="ghost"
      size="icon"
      className="rounded-full"
      hitSlop={{ top: 10, bottom: 10, left: 4, right: 10 }}
      accessibilityLabel={downloading ? 'Downloading' : 'Download file'}
      accessibilityState={{ busy: downloading }}
      onPress={() => void download()}>
      {downloading ? <KortixLoader size="small" /> : <Icon as={DownloadSimpleIcon} size={20} className="text-foreground" />}
    </Button>
  );
}

function useFileDownload(file: PreviewFile, sandboxUrl: string | undefined, source: ReturnType<typeof useSessionFileSource>) {
  const toast = useToast();
  const [downloading, setDownloading] = React.useState(false);
  const download = async () => {
    if (downloading) return;
    haptics.tap();
    setDownloading(true);
    let uri: string | undefined;
    try {
      // The file as it is — same name, same extension, no PDF on mobile —
      // streamed to the cache natively (any size or type), then saved: an
      // image or a video in Photos, any other file in a folder on the device
      // (`lib/files/photos`), never opened in another app.
      uri = await fetchToCache(file, sandboxUrl, source);
      const result = await saveToPhone(uri, file.name);
      if (result.status === 'saved') {
        haptics.success();
        toast.success(`Saved to ${result.folder}`);
      }
    } catch {
      haptics.warning();
      toast.error('Unable to download the file. Try again.');
    } finally {
      if (uri) void FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => {});
      setDownloading(false);
    }
  };
  return { downloading, download };
}

export function FilePreviewBody({
  file,
  pager: pages,
  sandboxUrl,
  onCopyTextChange,
  onAdd,
}: {
  file: PreviewFile;
  /** The images and videos to swipe between; `file` is the open one. Without it, an image or a video is the only page. */
  pager?: { items: readonly MediaItem[]; index: number; onIndexChange: (index: number) => void; onZoomChange: (zoomed: boolean) => void };
  sandboxUrl: string | undefined;
  /** The file's text once it has loaded, else ''. */
  onCopyTextChange: (text: string) => void;
  /** Omit to leave Download alone in the bar. */
  onAdd?: () => void;
}) {
  const { colorScheme } = useColorScheme();
  const pageBackground = THEME[colorScheme === 'dark' ? 'dark' : 'light'].background;
  // The sheet's title row holds an image's or a video's Download: the bar is
  // there only for what is left.
  const showBar = !pages || Boolean(onAdd || file.caption);
  const pinnedInset = usePinnedBarInset(BAR_CONTROL_HEIGHT);
  const safeBottom = useSafeAreaInsets().bottom;
  const barInset = showBar ? pinnedInset : Math.max(safeBottom, 12);
  // A generated image's caption (prompt + model) is hidden until the bar's ⓘ
  // toggle opens it, as on web; open, it sits above the bar and the preview ends at it.
  const { t } = useTranslation();
  const [captionOpen, setCaptionOpen] = React.useState(false);
  const reduceMotion = useReduceMotion();
  // With a caption, the preview always ends at the caption band above the bar,
  // so only the caption's own height moves when it opens or closes.
  const contentInset = file.caption ? 0 : barInset;
  const source = useSessionFileSource();
  const hasSource = Boolean(file.uri || source || sandboxUrl || isSessionAttachmentRef(file.path));
  const sandboxFile = React.useMemo(() => toSandboxFile(file), [file]);
  // A file `previewsInline` refuses (a legacy Office file, a tar) is not
  // rendered here and nothing is fetched for it: the body is its file card.
  // An SVG is never drawn (Jay, 2026-09-22, `lib/files/svg-policy`): it reads
  // as its markup, so the title row's Copy has something to put on the
  // clipboard and Download hands the real file to the device.
  const alone = React.useMemo(() => (pages ? null : openedMedia(file)), [pages, file]);
  const pager = pages ?? (alone ? { ...alone, onIndexChange: () => {}, onZoomChange: () => {} } : undefined);
  const inline = !pager && previewsInline(file.name);
  const preview = useFilePreviewData(sandboxFile, sandboxUrl, { enabled: inline });

  const failed = inline && (Boolean(preview.error) || !hasSource);
  const failure = failed ? previewFailure(preview.error, hasSource, Boolean(source || isSessionAttachmentRef(file.path))) : null;

  const copyText =
    inline && !failed && typeof preview.textContent === 'string' ? preview.textContent : '';
  React.useEffect(() => {
    onCopyTextChange(copyText);
  }, [copyText, onCopyTextChange]);

  const { downloading, download } = useFileDownload(file, sandboxUrl, source);

  return (
    // A plain `View`: `BottomSheetView` sizes to its content, and this sheet has a
    // fixed height, so the preview fills it and the bar pins to its bottom edge.
    <View className="flex-1">
      {/* The document fills the sheet and scrolls under the pinned bar; the
          renderers end their content `contentInset` above the edge. */}
      <FilePreviewBottomInsetContext.Provider value={contentInset}>
        {pager ? (
          <>
            <MediaPager {...pager} sandboxUrl={sandboxUrl} bottomInset={contentInset + (pager.items.length > 1 ? COUNTER_HEIGHT : 0)} />
            {pager.items.length > 1 ? (
              <View pointerEvents="none" className="absolute inset-x-0 items-center justify-center" style={{ bottom: contentInset, height: COUNTER_HEIGHT }}>
                <Text variant="muted" className="text-sm" style={{ fontVariant: ['tabular-nums'] }} accessibilityLiveRegion="polite">
                  {pager.index + 1} of {pager.items.length}
                </Text>
              </View>
            ) : null}
          </>
        ) : !inline ? (
          <View
            className="flex-1 items-center justify-center gap-3 px-8"
            style={{ paddingBottom: contentInset }}>
            <Icon
              as={showFileTypeIcon(file.kind ?? '', file.name)}
              size={40}
              className="text-muted-foreground"
            />
            <Text variant="large" className="text-center" numberOfLines={2}>
              {file.name}
            </Text>
            <Text variant="muted">{sessionFileKindLabel({ name: file.name, kind: file.kind ?? 'file' })}</Text>
          </View>
        ) : preview.isLoading ? (
          <View
            className="flex-1 items-center justify-center"
            style={{ paddingBottom: contentInset }}>
            <KortixLoader size="small" />
          </View>
        ) : failure ? (
          <View
            className="flex-1 items-center justify-center gap-6 px-8"
            style={{ paddingBottom: contentInset }}>
            <Text variant="muted" className="text-center">
              {failure.message}
            </Text>
            {failure.canRetry && hasSource ? (
              <Button
                variant="secondary"
                size="lg"
                className="rounded-full"
                onPress={() => {
                  haptics.tap();
                  preview.retry();
                }}>
                <Text>Try again</Text>
              </Button>
            ) : null}
          </View>
        ) : (
          <FilePreview
            content={preview.textContent || null}
            fileName={sandboxFile.name}
            previewType={preview.previewType}
            blobUrl={preview.blobUrl}
            filePath={sandboxFile.path}
            sandboxUrl={source || isSessionAttachmentRef(file.path) ? undefined : sandboxUrl}
            size={preview.size}
            imageSource={preview.imageSource}
            imageRatio={preview.imageRatio}
            onImageSourceError={preview.dropImageSource}
          />
        )}
      </FilePreviewBottomInsetContext.Provider>
      {file.caption ? (
        // The web viewer's caption disclosure: height + opacity, 200ms in and
        // 150ms out on the brand ease-out; none under Reduce Motion. The
        // preview above is `flex-1`, so it gives the caption its room as it grows.
        <View style={{ paddingBottom: barInset }}>
          <DisclosureContent open={captionOpen} timing={CAPTION_TIMING} still={reduceMotion}>
            <View testID="file-caption-section">
              <FilePreviewCaption caption={file.caption} />
            </View>
          </DisclosureContent>
        </View>
      ) : null}

      {/* The project drawer's pinned bar: equal cells, default button size,
          floating over a fade of the surface. Download · Add to chat. */}
      {showBar ? (
      <PinnedBar
        controlHeight={BAR_CONTROL_HEIGHT}
        background={pageBackground}
        className={pages && !onAdd ? 'justify-center px-4' : 'gap-2 px-4'}>
        {pages ? null : (
        <Button
          variant="secondary"
          className="flex-1 rounded-full"
          disabled={!hasSource || downloading || failure?.kind === 'missing'}
          onPress={() => void download()}
          accessibilityLabel={downloading ? 'Downloading' : 'Download file'}>
          {downloading ? <KortixLoader size="small" /> : <Icon as={DownloadSimpleIcon} size={18} />}
          <Text>Download</Text>
        </Button>
        )}
        {/* A file that did not load is not offered to the chat either. */}
        {onAdd ? (
          <Button className="flex-1 rounded-full" disabled={failed} onPress={onAdd}>
            <Icon as={PlusIcon} size={18} />
            <Text>Add to chat</Text>
          </Button>
        ) : null}
        {file.caption ? (
          <Button
            testID="file-caption-toggle"
            variant={captionOpen ? 'default' : 'secondary'}
            size="icon"
            className="rounded-full"
            accessibilityRole="togglebutton"
            accessibilityState={{ checked: captionOpen }}
            accessibilityLabel={t('imageGen.details')}
            onPress={() => {
              haptics.tap();
              setCaptionOpen((open) => !open);
            }}>
            <Icon as={InfoIcon} size={18} />
          </Button>
        ) : null}
      </PinnedBar>
      ) : null}
    </View>
  );
}
