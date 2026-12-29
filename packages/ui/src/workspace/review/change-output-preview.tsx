'use client';

/**
 * A change's outputs, previewed full screen: the file as it is on the change's
 * head commit, not on main and not in a sandbox (the Review page has none).
 *
 * Composes what the Files page already uses: `FilePreviewModal` for the chrome
 * (name and folder, Download, previous / next with the arrow keys, Esc), the
 * git-ref file source for the bytes (`GET /files/raw` at the head), and
 * `FileContentRenderer` behind it for the body (PDF pages, DOCX, PPTX slides,
 * XLSX and CSV sheets, Markdown, images, HTML in an opaque-origin frame).
 */

import { lazy, Suspense, useMemo, useState } from 'react';
import { useTranslations } from '../../i18n';
import { ProjectFilesProvider } from '../../files/project/context';
import { useProjectFileSource } from '../../files/project/file-source';
import { getFileIcon } from '../../files/project/components/file-icon';
import { hasViewSwitch } from '../../files/viewer/view-switch';
import type { FileSource } from '../../files/viewer/file-source';
import {
  CommentModeButton,
  CommentPins,
  CommentRail,
  useCommentClicks,
  type OutputCommentsState,
} from './output-comments';

const FilePreviewModal = lazy(() => import('../../files/viewer/file-preview-modal').then((m) => ({ default: m.FilePreviewModal })));

/** Comments on the outputs: the drafts, and how to send them. Absent: no Comment mode. */
export interface ChangeOutputComments {
  state: OutputCommentsState;
  onSend: () => void;
  sending: boolean;
}

export interface ChangeOutputPreviewProps {
  projectId: string;
  /** The head commit (preferred) or head branch the files are read at. */
  headRef: string;
  /** Every previewable output of the change, repo-relative, in list order. */
  paths: string[];
  /** The open file's index in `paths`; null when closed. */
  index: number | null;
  onIndexChange: (index: number) => void;
  onClose: () => void;
  comments?: ChangeOutputComments;
}

/** The type a reviewer reads in the bar: the extension, upper case. */
export function outputTypeLabel(path: string): string | null {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toUpperCase() : null;
}

export function ChangeOutputPreview({
  projectId,
  headRef,
  paths,
  index,
  onIndexChange,
  onClose,
  comments,
}: ChangeOutputPreviewProps) {
  if (index === null || !paths[index] || !headRef) return null;
  return (
    // A provider of its own: the page's provider reads the default branch, the
    // preview reads the change's head.
    <ProjectFilesProvider value={{ projectId, ref: headRef }}>
      <Suspense fallback={null}>
        <OutputPreviewModal
          paths={paths}
          index={index}
          onIndexChange={onIndexChange}
          onClose={onClose}
          comments={comments}
        />
      </Suspense>
    </ProjectFilesProvider>
  );
}

function OutputPreviewModal({
  paths,
  index,
  onIndexChange,
  onClose,
  comments,
}: {
  paths: string[];
  index: number;
  onIndexChange: (index: number) => void;
  onClose: () => void;
  comments?: ChangeOutputComments;
}) {
  const tOutcome = useTranslations('hardcodedUi.reviewOutcome');
  const projectSource = useProjectFileSource();
  // Read only: a review shows what the agent made. An edit belongs in a session.
  const source = useMemo<FileSource>(
    () => ({ ...projectSource, id: 'change-head', editablePreview: false, save: undefined }),
    [projectSource],
  );
  const path = paths[index];
  const type = outputTypeLabel(path);
  const [commenting, setCommenting] = useState(false);
  const [content, setContent] = useState<HTMLDivElement | null>(null);
  useCommentClicks(content, Boolean(comments) && commenting, path, (comment) => comments?.state.add(comment));
  const showRail = Boolean(comments) && (commenting || (comments?.state.comments.length ?? 0) > 0);
  return (
    <FilePreviewModal
      key={source.id}
      selectedFilePath={path}
      panelMode="viewer"
      filePathList={paths}
      currentFileIndex={index}
      onClose={onClose}
      onNext={() => onIndexChange(Math.min(index + 1, paths.length - 1))}
      onPrev={() => onIndexChange(Math.max(index - 1, 0))}
      source={source}
      positionLabel={paths.length > 1 ? tOutcome('position', { index: index + 1, total: paths.length }) : undefined}
      statusSlot={
        type && !hasViewSwitch(path) ? (
          <span data-file-type={type} className="text-muted-foreground shrink-0 text-xs font-medium">
            {type}
          </span>
        ) : null
      }
      renderFileIcon={(name) =>
        getFileIcon(name, { className: 'h-4 w-4 shrink-0 text-muted-foreground', variant: 'monochrome' })
      }
      extraActions={
        comments ? <CommentModeButton active={commenting} onToggle={() => setCommenting((on) => !on)} /> : undefined
      }
      onContentElement={setContent}
      contentClassName={commenting ? 'cursor-crosshair [&_*]:cursor-crosshair' : undefined}
      contentOverlay={
        comments ? (
          <CommentPins
            content={content}
            comments={comments.state.comments}
            path={path}
            onFocus={comments.state.setFocusId}
          />
        ) : undefined
      }
      rail={
        comments && showRail ? (
          <CommentRail
            state={comments.state}
            onSend={comments.onSend}
            sending={comments.sending}
            onShowFile={(next) => {
              const at = paths.indexOf(next);
              if (at >= 0) onIndexChange(at);
            }}
          />
        ) : undefined
      }
    />
  );
}
