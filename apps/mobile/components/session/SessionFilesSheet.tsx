/**
 * SessionFilesSheet — "Recent files": the files this session produced, the
 * list behind web's Outputs card (`lib/session/session-files.ts`). Opens from
 * the thread's Add sheet at the height of its list (up to the full height,
 * where the list scrolls), with a search field. Not a fixed full-height
 * sheet: on iOS 26 that is the opaque edge-to-edge sheet, not the glass one.
 *
 * Two groups: the files the user came for (shown, PDF, spreadsheet, document,
 * deck, page, image, media), then "Other files" (source, config). A row is
 * file glyph · name · kind (no kind on "Other files" rows).
 *
 * A tap opens the file's preview in the app's one file sheet, pushed over the
 * list (`components/files/FilePreviewSheet`): the file name as the title, the
 * document as the body
 * (markdown, HTML, CSV, JSON, code, text, image, PDF, DOCX, XLSX, PPTX, zip,
 * SQLite, video, audio). A file it does not render — a legacy Office file, a
 * tar (`previewsInline`) — shows its file card and fetches nothing. Copy (text files) sits at the far right of the
 * title row (`titleTrailing`). Bottom: the project drawer's pinned bar
 * (`PinnedBar`) — two equal cells, default size, floating over a fade of the
 * surface while the document scrolls under them: Download (fetches the file,
 * then saves it in a folder the user picks: remembered on Android, the Files
 * picker every time on iOS; `lib/files/save-to-device`) · "Add to chat",
 * which closes both sheets and picks the file. A failed load says why — a
 * stopped sandbox keeps its transcript but serves no file — with Try again.
 * Closing the preview returns to the list, search text kept.
 *
 * The body mounts only while the sheet is open: it subscribes to the session's
 * messages, which change on every streamed delta, and the composer around it
 * must not re-render with them.
 */
import * as React from 'react';
import { View } from 'react-native';
import { SheetScrollView } from '@/components/kortix/sheet-parts';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { FilePreviewSheet } from '@/components/files/FilePreviewSheet';
import { mediaItem, uniqueMedia, type MediaItem } from '@/lib/files/media-items';
import { KortixBottomSheetModal, useSheetHandle, type SheetRef } from '@/components/kortix/sheet';
import { SheetTextInput } from '@/components/kortix/SheetInput';
import { SettingsGroup, SettingsRow } from '@/components/kortix/settings-list';
import { Text } from '@/components/ui/text';
import { haptics } from '@/lib/haptics';
import { THEME } from '@/lib/utils/theme';
import { useTone } from '@/lib/utils/tone';
import { useRuntimeThread } from '@/components/session/SessionRuntime';
import {
  deriveSessionFiles,
  filterSessionFiles,
  isSupportingFile,
  sessionFileKindLabel,
  type SessionFile,
} from '@/lib/session/session-files';
import { showFileTypeIcon } from './tool/shared/tool-icons';

/** How long Copy shows its check. */

interface SessionFilesSheetProps {
  sessionId: string | null | undefined;
  /** The session's sandbox: where a file's preview loads from. */
  sandboxUrl: string | undefined;
  /** "Add to chat" in a file's preview. */
  onSelect: (file: SessionFile) => void;
}

/** Opens a listed file, with the list's images and videos to swipe to. */
export type PreviewSessionFile = (file: SessionFile, gallery: readonly MediaItem[]) => void;

/** Memoized: the composer around it re-renders on every keystroke and passes stable props. */
export const SessionFilesSheet = React.memo(React.forwardRef<SheetRef, SessionFilesSheetProps>(
  ({ sessionId, sandboxUrl, onSelect }, ref) => {
    const previewSheetRef = React.useRef<SheetRef>(null);
    const insets = useSafeAreaInsets();
      const tone = useTone();
      const pageBackground = THEME[tone].background;
    const [open, setOpen] = React.useState(false);
    const [previewFile, setPreviewFile] = React.useState<SessionFile | null>(null);
    const [gallery, setGallery] = React.useState<readonly MediaItem[]>([]);
    const modalRef = useSheetHandle(ref, () => setOpen(true));
    // The previewed file's text, once it has loaded: what the title row's Copy copies.
    const [copyText, setCopyText] = React.useState('');

    return (
      <>
        <KortixBottomSheetModal
          ref={modalRef}
          title="Recent files"
          topInset={insets.top}
          enablePanDownToClose
          onDismiss={() => setOpen(false)}
          keyboardBehavior="extend"
          keyboardBlurBehavior="restore">
          {open && sessionId ? (
            <SessionFilesBody
              sessionId={sessionId}
              onPreview={(file, around) => {
                haptics.tap();
                setPreviewFile(file);
                setGallery(around);
                previewSheetRef.current?.open();
              }}
            />
          ) : null}
        </KortixBottomSheetModal>

        {/* Pushed over the list: closing it returns to the list. The one file
          preview of the app (`FilePreviewSheet`), the same sheet a tool row
          opens. */}
        <FilePreviewSheet
          ref={previewSheetRef}
          file={previewFile}
          gallery={gallery}
          sandboxUrl={sandboxUrl}
          pushed
          onAdd={(file) => {
            modalRef.current?.dismiss();
            if (previewFile) onSelect({ ...previewFile, name: file.name, path: file.path });
          }}
          onDismiss={() => setPreviewFile(null)}
        />
      </>
    );
  }
));
SessionFilesSheet.displayName = 'SessionFilesSheet';

function SessionFilesBody({
  sessionId,
  onPreview,
}: {
  sessionId: string;
  onPreview: PreviewSessionFile;
}) {
  const insets = useSafeAreaInsets();
  const thread = useRuntimeThread(sessionId);
  const [query, setQuery] = React.useState('');
  // The sheet is as tall as this list. While a search is typed it keeps the
  // height it had before, so the sheet does not shrink and grow on every
  // letter (or drop to one line on "No matching files" under the keyboard).
  const [restHeight, setRestHeight] = React.useState<number | null>(null);

  const files = React.useMemo(() => deriveSessionFiles(thread?.messages), [thread]);
  const matches = React.useMemo(() => filterSessionFiles(files, query), [files, query]);

  return (
    <SheetScrollView
      keyboardShouldPersistTaps="handled"
      showsVerticalScrollIndicator={false}
      contentContainerStyle={{
        // `PickerSheet`'s layout: 16pt sides, 16pt between blocks.
        paddingHorizontal: 16,
        paddingTop: 4,
        paddingBottom: Math.max(insets.bottom, 16) + 8,
        gap: 16,
        minHeight: query ? (restHeight ?? undefined) : undefined,
      }}
      // The visible height (the list up to the sheet's cap), so a list taller
      // than the sheet leaves no blank scroll area under a short result.
      onLayout={(event) => {
        if (!query) setRestHeight(event.nativeEvent.layout.height);
      }}>
      {files.length > 0 ? (
        <SheetTextInput
          value={query}
          onChangeText={setQuery}
          placeholder="Search files"
          accessibilityLabel="Search files"
          autoCapitalize="none"
          autoCorrect={false}
          clearButtonMode="while-editing"
          returnKeyType="search"
        />
      ) : null}

      <SessionFileGroups files={matches} onPreview={onPreview} />

      {matches.length === 0 ? (
        <View className="items-center py-6">
          <Text variant="muted">
            {files.length === 0 ? 'No files in this session yet' : 'No matching files'}
          </Text>
        </View>
      ) : null}
    </SheetScrollView>
  );
}

/**
 * The files' rows: what the user came for (under `title`), then "Other files".
 * Shared with the session panel (`SessionPanelSheet`).
 */
export function SessionFileGroups({
  files,
  title,
  onPreview,
}: {
  files: SessionFile[];
  /** The first group's title. Omit where the sheet's title already names it. */
  title?: string;
  onPreview: PreviewSessionFile;
}) {
  // A group without a row draws nothing (`SettingsGroup`).
  const groups = [
    { title, files: files.filter((file) => !isSupportingFile(file)) },
    { title: 'Other files', files: files.filter(isSupportingFile) },
  ];

  return groups.map((group) => (
    <SettingsGroup key={group.title ?? ''} title={group.title}>
      {group.files.map((file) => (
        <SettingsRow
          key={file.key}
          icon={showFileTypeIcon(file.kind, file.name)}
          label={file.name}
          // "File" says nothing the glyph does not; only a recognized kind shows.
          value={isSupportingFile(file) ? undefined : sessionFileKindLabel(file)}
          onPress={() => onPreview(file, uniqueMedia(files.map(({ path, uri }) => mediaItem({ path, url: uri }))))}
        />
      ))}
    </SettingsGroup>
  ));
}
