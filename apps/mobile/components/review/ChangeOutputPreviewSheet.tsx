/**
 * ChangeOutputPreviewSheet — a change request's outputs, full screen, as they
 * are on the change's head commit (web's `ChangeOutputPreview`).
 *
 * Opened from a "What changed" row of the review sheet. The house document
 * viewer (`FilePreviewSheet`, `ArtifactViewerSheet`): a `KortixBottomSheetModal`
 * at full height on the page colour, the file name as the title, close at the
 * left and Share (iOS) / Download (Android) at the right. Only the title row
 * drags the sheet, so a page scrolls and zooms inside it. A pinned bar pages
 * through the change's outputs: ← "2 of 5" →; a horizontal flick on the
 * document does the same.
 *
 * Bytes come from `@kortix/sdk` `fetchWorkspaceFileRaw` at the head commit
 * (`useChangeOutputFile`). Viewers (`outputViewerKind`): iOS WebKit draws PDF,
 * Word, PowerPoint and Excel from the cache file (the system's QuickLook-style
 * pages); Android draws PDF with pdf.js, Word with mammoth.js and Excel with
 * SheetJS, and offers PowerPoint as Download. CSV is a native grid, HTML a
 * WebView with JS limited to the document (no bridge, no storage, links open
 * outside only on a tap), Markdown and text the app's renderers, an image a
 * pinch-to-zoom page. Anything else: "No preview", Share / Download.
 */
import * as React from 'react';
import { FlatList, Platform, ScrollView, Share, View, type ListRenderItem } from 'react-native';
import type { BottomSheetModal } from '@gorhom/bottom-sheet';
import { Gesture, GestureDetector, Directions } from 'react-native-gesture-handler';
import { useColorScheme } from 'nativewind';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';

import { FilePreview } from '@/components/files/FilePreviewRenderers';
import { DocumentPreview, PdfPreview } from '@/components/files/file-preview-documents';
import {
  FilePreviewBottomInsetContext,
  PreviewWebView,
  usePreviewNavigationGuard,
} from '@/components/files/file-preview-webview';
import { FileGlyph } from '@/components/files/file-icons';
import { KortixLoader } from '@/components/kortix/kortix-loader';
import { PinnedBar, usePinnedBarInset } from '@/components/kortix/pinned-bar';
import { KortixBottomSheetModal, type SheetRef } from '@/components/kortix/sheet';
import { useToast } from '@/components/kortix/toast-provider';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import { FilePreviewType, getFilePreviewType } from '@/lib/files/preview-type';
import { saveFileToDevice } from '@/lib/files/save-to-device';
import { haptics } from '@/lib/haptics';
import { CaretLeftIcon, CaretRightIcon, DownloadSimpleIcon, ShareNetworkIcon } from '@/lib/icons';
import { log } from '@/lib/logger';
import { outputExtension, parseCsv, splitOutputPath } from '@/lib/review/change-outputs';
import { imageViewerHtml, isImageDataUrl, sheetViewerHtml, type ViewerColors } from '@/lib/review/output-viewer-html';
import {
  outputErrorStatus,
  useChangeOutputFile,
  type LoadedOutputFile,
} from '@/lib/review/use-change-output-file';
import { THEME } from '@/lib/utils/theme';

const SNAP_POINTS = ['100%'];
/** `Button` default and `icon` height: the pinned bar's row. */
const BAR_CONTROL_HEIGHT = 40;

export interface ChangeOutputPreviewSheetProps {
  projectId: string;
  /** The head commit (preferred) or head branch the files are read at. */
  headRef: string;
  /** Every output the preview pages through, repo-relative, in list order. */
  paths: string[];
  /** The open file's index in `paths`. */
  index: number;
  onIndexChange: (index: number) => void;
  /** The sheet finished closing. */
  onDismiss?: () => void;
}

function useViewerColors(): ViewerColors {
  const { colorScheme } = useColorScheme();
  const theme = THEME[colorScheme === 'dark' ? 'dark' : 'light'];
  return React.useMemo(
    () => ({
      background: theme.background,
      foreground: theme.foreground,
      muted: theme.mutedForeground,
      fill: theme.secondary,
    }),
    [theme],
  );
}

/** Share (iOS share sheet with the file) and Download (save on the device). */
function useOutputActions(file: LoadedOutputFile | undefined) {
  const { t } = useTranslation();
  const toast = useToast();
  const [saving, setSaving] = React.useState(false);
  const share = React.useCallback(async () => {
    if (!file) return;
    haptics.tap();
    try {
      await Share.share({ url: file.uri, title: file.name });
    } catch (error) {
      log.warn('[ChangeOutputPreview] share failed', error);
    }
  }, [file]);
  const download = React.useCallback(async () => {
    if (!file || saving) return;
    haptics.tap();
    setSaving(true);
    try {
      const result = await saveFileToDevice(file.uri, file.name);
      if (result.status === 'saved') {
        haptics.success();
        toast.success(t('review.outputs.saved', { folder: result.folder }));
      }
    } catch {
      haptics.warning();
      toast.error(t('review.outputs.saveFailed'));
    } finally {
      setSaving(false);
    }
  }, [file, saving, toast, t]);
  return { share, download, saving };
}

export const ChangeOutputPreviewSheet = React.forwardRef<SheetRef, ChangeOutputPreviewSheetProps>(
  ({ projectId, headRef, paths, index, onIndexChange, onDismiss }, ref) => {
    const modalRef = React.useRef<BottomSheetModal>(null);
    const insets = useSafeAreaInsets();
    const { t } = useTranslation();
    const colors = useViewerColors();
    const path = paths[index] ?? null;
    const query = useChangeOutputFile(projectId, path, headRef);
    const { share, download, saving } = useOutputActions(query.data);

    React.useImperativeHandle(ref, () => ({
      open: () => modalRef.current?.present(),
      close: () => modalRef.current?.dismiss(),
    }));

    const iosShare = Platform.OS === 'ios';
    const trailing = query.data ? (
      <Button
        variant="ghost"
        size="icon"
        className="rounded-full"
        disabled={saving}
        onPress={() => void (iosShare ? share() : download())}
        accessibilityLabel={iosShare ? t('review.outputs.share') : t('review.outputs.download')}>
        <Icon as={iosShare ? ShareNetworkIcon : DownloadSimpleIcon} size={20} className="text-foreground" />
      </Button>
    ) : undefined;

    return (
      <KortixBottomSheetModal
        ref={modalRef}
        title={path ? splitOutputPath(path).name : undefined}
        titleTrailing={trailing}
        // Over the review sheet, which stays under it (gorhom; the iOS sheet stacks).
        stackBehavior="push"
        snapPoints={SNAP_POINTS}
        enableDynamicSizing={false}
        topInset={insets.top}
        enablePanDownToClose
        // The document scrolls and zooms: only the title row drags the sheet.
        enableContentPanningGesture={false}
        backgroundStyle={{ backgroundColor: colors.background }}
        onDismiss={onDismiss}>
        {path ? (
          <OutputPreviewBody
            path={path}
            paths={paths}
            index={index}
            onIndexChange={onIndexChange}
            query={query}
            colors={colors}
            onShare={iosShare ? () => void share() : undefined}
            onDownload={() => void download()}
            saving={saving}
          />
        ) : null}
      </KortixBottomSheetModal>
    );
  },
);
ChangeOutputPreviewSheet.displayName = 'ChangeOutputPreviewSheet';

function OutputPreviewBody({
  path,
  paths,
  index,
  onIndexChange,
  query,
  colors,
  onShare,
  onDownload,
  saving,
}: {
  path: string;
  paths: string[];
  index: number;
  onIndexChange: (index: number) => void;
  query: ReturnType<typeof useChangeOutputFile>;
  colors: ViewerColors;
  onShare?: () => void;
  onDownload: () => void;
  saving: boolean;
}) {
  const { t } = useTranslation();
  const paged = paths.length > 1;
  const barInset = usePinnedBarInset(BAR_CONTROL_HEIGHT);
  const contentInset = paged ? barInset : 0;
  const canPrevious = index > 0;
  const canNext = index < paths.length - 1;
  const go = React.useCallback(
    (step: -1 | 1) => {
      const next = index + step;
      if (next < 0 || next >= paths.length) return;
      haptics.selection();
      onIndexChange(next);
    },
    [index, paths.length, onIndexChange],
  );

  // A flick left or right pages; a slow drag stays with the document (scroll, zoom).
  const flick = React.useMemo(
    () =>
      Gesture.Race(
        Gesture.Fling().direction(Directions.LEFT).runOnJS(true).onEnd(() => go(1)),
        Gesture.Fling().direction(Directions.RIGHT).runOnJS(true).onEnd(() => go(-1)),
      ),
    [go],
  );

  const { name } = splitOutputPath(path);
  const status = outputErrorStatus(query.error);
  let body: React.ReactNode;
  if (query.isLoading) {
    body = (
      <View className="flex-1 items-center justify-center" style={{ paddingBottom: contentInset }}>
        <KortixLoader size="small" />
      </View>
    );
  } else if (query.isError || !query.data) {
    body = (
      <View className="flex-1 items-center justify-center gap-6 px-8" style={{ paddingBottom: contentInset }}>
        <Text variant="muted" className="text-center">
          {status === 404
            ? t('review.outputs.notFound')
            : status === 413
              ? t('review.outputs.tooLarge')
              : t('review.outputs.loadFailed')}
        </Text>
        {status !== 404 && status !== 413 ? (
          <Button
            variant="secondary"
            size="lg"
            className="rounded-full"
            onPress={() => {
              haptics.tap();
              void query.refetch();
            }}>
            <Text>{t('review.outputs.tryAgain')}</Text>
          </Button>
        ) : null}
      </View>
    );
  } else if (query.data.tooLarge || query.data.kind === 'none') {
    body = (
      <NoPreview
        file={query.data}
        message={query.data.tooLarge ? t('review.outputs.tooLarge') : t('review.outputs.noPreview')}
        bottomInset={contentInset}
        onShare={onShare}
        onDownload={onDownload}
        saving={saving}
      />
    );
  } else {
    body = <OutputViewer file={query.data} colors={colors} bottomInset={contentInset} />;
  }

  return (
    <View className="flex-1">
      <FilePreviewBottomInsetContext.Provider value={contentInset}>
        <GestureDetector gesture={flick}>
          {/* Keyed by file: a new page starts from a clean viewer. */}
          <View key={path} className="flex-1" collapsable={false} accessibilityLabel={name}>
            {body}
          </View>
        </GestureDetector>
      </FilePreviewBottomInsetContext.Provider>
      {paged ? (
        <PinnedBar controlHeight={BAR_CONTROL_HEIGHT} background={colors.background} className="items-center gap-2 px-4">
          <Button
            variant="secondary"
            size="icon"
            className="rounded-full"
            disabled={!canPrevious}
            onPress={() => go(-1)}
            accessibilityLabel={t('review.outputs.previous')}>
            <Icon as={CaretLeftIcon} size={18} />
          </Button>
          <Text variant="muted" className="flex-1 text-center" accessibilityLiveRegion="polite">
            {t('review.outputs.position', { index: index + 1, total: paths.length })}
          </Text>
          <Button
            variant="secondary"
            size="icon"
            className="rounded-full"
            disabled={!canNext}
            onPress={() => go(1)}
            accessibilityLabel={t('review.outputs.next')}>
            <Icon as={CaretRightIcon} size={18} />
          </Button>
        </PinnedBar>
      ) : null}
    </View>
  );
}

/** No viewer for the type, or over the preview limit: the file card, Share and Download. */
function NoPreview({
  file,
  message,
  bottomInset,
  onShare,
  onDownload,
  saving,
}: {
  file: LoadedOutputFile;
  message: string;
  bottomInset: number;
  onShare?: () => void;
  onDownload: () => void;
  saving: boolean;
}) {
  const { t } = useTranslation();
  return (
    <View className="flex-1 items-center justify-center gap-3 px-8" style={{ paddingBottom: bottomInset }}>
      <FileGlyph name={file.name} size={40} />
      <Text variant="large" className="text-center" numberOfLines={2}>
        {file.name}
      </Text>
      <Text variant="muted" className="text-center">
        {message}
      </Text>
      <View className="mt-3 flex-row gap-3">
        {onShare ? (
          <Button variant="secondary" size="lg" className="rounded-full" onPress={onShare}>
            <Icon as={ShareNetworkIcon} size={18} />
            <Text>{t('review.outputs.share')}</Text>
          </Button>
        ) : null}
        <Button variant="secondary" size="lg" className="rounded-full" disabled={saving} onPress={onDownload}>
          {saving ? <KortixLoader size="small" /> : <Icon as={DownloadSimpleIcon} size={18} />}
          <Text>{t('review.outputs.download')}</Text>
        </Button>
      </View>
    </View>
  );
}

/** A data URL typed by the file's extension: the server sends every file as octet-stream. */
function imageDataUrl(file: LoadedOutputFile): string {
  const dataUrl = file.dataUrl ?? '';
  if (isImageDataUrl(dataUrl)) return dataUrl;
  const ext = outputExtension(file.name);
  const type = ext === 'jpg' ? 'jpeg' : ext === 'tif' ? 'tiff' : ext;
  return `data:image/${type};base64,${dataUrl.slice(dataUrl.indexOf(',') + 1)}`;
}

function OutputViewer({
  file,
  colors,
  bottomInset,
}: {
  file: LoadedOutputFile;
  colors: ViewerColors;
  bottomInset: number;
}) {
  const fileGuard = usePreviewNavigationGuard({ allowFileUrls: true });
  const documentGuard = usePreviewNavigationGuard();
  // An agent's page: its own links open outside only on a tap; scripts,
  // redirects and frames navigate nowhere.
  const pageGuard = usePreviewNavigationGuard({ externalRequiresClick: true });
  const loading = (
    <View className="absolute inset-0 items-center justify-center" style={{ backgroundColor: colors.background }}>
      <KortixLoader size="small" />
    </View>
  );
  const fill = { backgroundColor: colors.background };
  // Android has no `contentInset`: the WebView ends above the pinned bar instead.
  const webInset = Platform.OS === 'android' ? { paddingBottom: bottomInset } : undefined;

  switch (file.kind) {
    case 'native':
      return (
        <View className="flex-1" style={fill}>
          <PreviewWebView
            source={{ uri: file.uri }}
            onShouldStartLoadWithRequest={fileGuard}
            allowFileAccess
            contentInset={{ bottom: bottomInset }}
            loading={loading}
          />
        </View>
      );
    case 'pdf':
      return (
        <View className="flex-1" style={webInset}>
          <PdfPreview blobUrl={file.dataUrl ?? undefined} fileName={file.name} />
        </View>
      );
    case 'docx':
      return (
        <View className="flex-1" style={webInset}>
          <DocumentPreview blobUrl={file.dataUrl ?? undefined} previewType={FilePreviewType.DOCX} />
        </View>
      );
    case 'sheet': {
      const base64 = (file.dataUrl ?? '').slice((file.dataUrl ?? '').indexOf(',') + 1);
      return (
        <View className="flex-1" style={fill}>
          <PreviewWebView
            source={{ html: sheetViewerHtml(base64, colors, bottomInset) }}
            // A workbook's content leaves the page only on a tap, as an agent's page.
            onShouldStartLoadWithRequest={pageGuard}
            loading={loading}
          />
        </View>
      );
    }
    case 'image':
      return (
        <View className="flex-1" style={[fill, webInset]}>
          <PreviewWebView
            source={{ html: imageViewerHtml(imageDataUrl(file), file.name, colors) }}
            onShouldStartLoadWithRequest={documentGuard}
            scrollEnabled
            bounces={false}
            contentInset={{ bottom: bottomInset }}
            loading={loading}
          />
        </View>
      );
    case 'html':
      return (
        <View className="flex-1" style={[fill, webInset]}>
          <PreviewWebView
            source={{ html: file.text ?? '' }}
            onShouldStartLoadWithRequest={pageGuard}
            contentInset={{ bottom: bottomInset }}
            style={fill}
            loading={loading}
          />
        </View>
      );
    case 'csv':
      return <CsvGrid text={file.text ?? ''} tab={outputExtension(file.name) === 'tsv'} bottomInset={bottomInset} />;
    case 'markdown':
    case 'text':
      return (
        <FilePreview
          content={file.text ?? ''}
          fileName={file.name}
          previewType={getFilePreviewType(file.name)}
          size={file.size}
        />
      );
    default:
      return null;
  }
}

/** Cell width: about 18 characters of `text-sm`. */
const CSV_CELL_WIDTH = 140;
const csvRowKey = (_row: string[], index: number) => String(index);

const CsvRowView = React.memo(function CsvRowView({
  row,
  rowIndex,
  columns,
}: {
  row: string[];
  rowIndex: number;
  columns: number;
}) {
  return (
    <View className={rowIndex > 0 && rowIndex % 2 === 0 ? 'flex-row rounded-md bg-secondary' : 'flex-row'}>
      {Array.from({ length: columns }, (_, cellIndex) => (
        <View key={cellIndex} className="px-3 py-2" style={{ width: CSV_CELL_WIDTH }}>
          <Text
            variant={rowIndex === 0 ? 'small' : 'muted'}
            className={rowIndex === 0 ? 'leading-5' : undefined}
            numberOfLines={rowIndex === 0 ? 1 : 2}>
            {row[cellIndex] ?? ''}
          </Text>
        </View>
      ))}
    </View>
  );
});

/**
 * A CSV as a grid: the first row as the header in ink, every second row on
 * the muted fill, no lines. Scrolls both ways; at most 500 rows × 50 columns.
 * Vertical rows are virtualized with `FlatList` inside the horizontal scroller.
 */
function CsvGrid({ text, tab, bottomInset }: { text: string; tab: boolean; bottomInset: number }) {
  const { t } = useTranslation();
  const { rows, truncated } = React.useMemo(() => parseCsv(text, { delimiter: tab ? '\t' : ',' }), [text, tab]);
  const columns = React.useMemo(() => rows.reduce((max, row) => Math.max(max, row.length), 0), [rows]);
  const renderRow = React.useCallback<ListRenderItem<string[]>>(
    ({ item, index }) => <CsvRowView row={item} rowIndex={index} columns={columns} />,
    [columns],
  );
  if (rows.length === 0) {
    return (
      <View className="flex-1 items-center justify-center px-8" style={{ paddingBottom: bottomInset }}>
        <Text variant="muted">{t('review.outputs.emptyCsv')}</Text>
      </View>
    );
  }
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator className="flex-1" contentContainerStyle={{ flexGrow: 1 }}>
      <FlatList
        data={rows}
        keyExtractor={csvRowKey}
        renderItem={renderRow}
        nestedScrollEnabled
        initialNumToRender={20}
        maxToRenderPerBatch={15}
        windowSize={5}
        contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 8, paddingBottom: bottomInset + 16 }}
        ListFooterComponent={
          truncated ? (
            <Text variant="muted" className="px-3 pt-3">
              {t('review.outputs.csvTruncated', { count: rows.length })}
            </Text>
          ) : undefined
        }
      />
    </ScrollView>
  );
}
