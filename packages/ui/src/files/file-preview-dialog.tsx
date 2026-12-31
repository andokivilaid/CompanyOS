'use client';

/**
 * The file preview for a page with no session side panel.
 *
 * `openPreview` (`file-preview-store`) is what every file open in the UI calls:
 * a tool row's Preview, a file chip, a clickable path, inline code. Inside
 * `SessionWorkspace` it opens the file in the side panel. Anywhere else it sets
 * `isOpen`, and this dialog shows the file.
 *
 * Mount `FilePreviewHost` (`./file-preview-host`) once where such opens can happen. `SessionThread`
 * mounts it already (through `SessionPanelFallback`); apps/web mounts it at the
 * app root for its dashboard and project pages. It needs a QueryClient and,
 * for sandbox files, a mounted `useSession`.
 */

import { useTranslations } from '../i18n';

import { type FileOwner, useFilePreviewStore } from '../internal/stores/file-preview-store';
import { ProjectScope } from '../internal/project-scope';
import { InteractionProvider } from '../primitives/interaction-provider';
import { useDriveLink } from './actions/use-drive-link';
import { getFileIcon } from './project';
import { workspaceFileSource } from './runtime/file-source';
import { useSessionFileSource } from './runtime/session-file-source';
import type { FileSource } from './viewer/file-source';
import { FilePreviewModal } from './viewer/file-preview-modal';

const NO_OP = () => {};

/**
 * Version history needs a file source with git commits behind it, which only
 * the explorer surfaces have. This dialog has no explorer above it.
 */
function HistoryContent(_props: { filePath: string; onClose: () => void }) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  return (
    <div className="flex w-[420px] max-w-[calc(100vw-2rem)] flex-col items-center justify-center gap-2 p-6 text-center">
      <p className="text-muted-foreground text-xs">{tI18nComplete.raw('texte5789ce1b021')}</p>
    </div>
  );
}

/** The dialog. A host may mount it above its `InteractionProvider`, so it brings its own. */
export function FilePreviewDialog() {
  return (
    <InteractionProvider>
      <OpenFilePreview />
    </InteractionProvider>
  );
}

/** The dialog body. Renders nothing while the store is closed. */
function OpenFilePreview() {
  const isOpen = useFilePreviewStore((s) => s.isOpen);
  const filePath = useFilePreviewStore((s) => s.filePath);
  const owner = useFilePreviewStore((s) => s.owner);
  const closePreview = useFilePreviewStore((s) => s.closePreview);

  if (!isOpen || !filePath) return null;

  if (owner) return <OwnedFilePreview key={`${owner.projectId}:${owner.sessionId}`} owner={owner} path={filePath} onClose={closePreview} />;
  return <Preview path={filePath} onClose={closePreview} source={workspaceFileSource} />;
}

function OwnedFilePreview({ owner, path, onClose }: { owner: FileOwner; path: string; onClose: () => void }) {
  const source = useSessionFileSource(owner, 'wake');
  return (
    <ProjectScope {...owner} embedded>
      <Preview path={path} onClose={onClose} source={source} owner={owner} />
    </ProjectScope>
  );
}

function Preview({ path: filePath, onClose: closePreview, source, owner }: { path: string; onClose: () => void; source: FileSource; owner?: FileOwner }) {
  const lineNumber = useFilePreviewStore((s) => s.lineNumber);
  const driveLink = useDriveLink(filePath, owner);
  return (
    <FilePreviewModal
      docMarkdown
      selectedFilePath={filePath}
      panelMode="viewer"
      // One file: prev/next stay hidden (the modal derives that from the list length).
      filePathList={[filePath]}
      currentFileIndex={0}
      targetLine={lineNumber}
      onClose={closePreview}
      onNext={NO_OP}
      onPrev={NO_OP}
      source={source}
      driveLink={driveLink}
      HistoryContent={HistoryContent}
      renderFileIcon={(name) =>
        getFileIcon(name, {
          className: 'h-4 w-4 shrink-0 text-muted-foreground',
          variant: 'monochrome',
        })
      }
    />
  );
}
