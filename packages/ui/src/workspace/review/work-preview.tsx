'use client';

import type { ApiReviewAnchor, ApiReviewFile } from '@kortix/sdk';
import { qk, useArtifact } from '@kortix/sdk/react';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { pruneFrames, useFrameStatus } from '../../apps/app-preview-pool';
import { ArtifactFilesProvider, useArtifactBinaryBlob } from '../../artifacts/artifact-file-view';
import { ArtifactPreviewBody, type ShownArtifact, shownArtifact } from '../../artifacts/artifact-session';
import { ProjectFilesProvider } from '../../files/project/context';
import { useProjectFileSource } from '../../files/project/file-source';
import { binaryBlobKeys, useBinaryBlob } from '../../files/project/hooks/use-binary-blob';
import { fileContentKeys } from '../../files/project/hooks/use-file-content';
import { FileContentRenderer } from '../../files/viewer/file-content-renderer';
import { FileSourceProvider } from '../../files/viewer/file-source';
import { getFileCategory } from '../../files/viewer/preview-policy';
import { useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { Modal, ModalContent, ModalTitle } from '../../primitives/modal';
import { Skeleton } from '../../primitives/skeleton';
import { anchorLabel, useCommentClicks } from './output-comments';
import { reviewFileLabel } from './review-file-label';

type PreviewStatus = 'loading' | 'ready' | 'error';
type MediaKind = 'image' | 'video' | 'audio';

interface PreviewProps {
  projectId: string;
  file: ApiReviewFile;
  onStatus?: (status: PreviewStatus) => void;
  onMark?: (anchor: ApiReviewAnchor) => void;
  anchor?: ApiReviewAnchor;
  /** Fill the parent's height (full screen) instead of the reading height. */
  fill?: boolean;
}

function mediaKind(path: string): MediaKind | null {
  const kind = getFileCategory(path);
  return kind === 'video' || kind === 'image' || kind === 'audio' ? kind : null;
}

/** One reviewed file at its exact version: a file of a commit, or an artifact at the version it was submitted. */
export function WorkPreview(props: PreviewProps) {
  const key = JSON.stringify(props.file);
  if (props.file.artifact_id) {
    return <ArtifactPreview key={key} {...props} artifactId={props.file.artifact_id} />;
  }
  return (
    <ProjectFilesProvider value={{ projectId: props.projectId, ref: props.file.ref }}>
      <PreviewBody key={key} {...props} />
    </ProjectFilesProvider>
  );
}

function useReportStatus(status: PreviewStatus, onStatus: PreviewProps['onStatus']) {
  useEffect(() => {
    onStatus?.(status);
  }, [status, onStatus]);
}

function PreviewNotice({ children, onRetry }: { children: React.ReactNode; onRetry?: () => void }) {
  const t = useTranslations('hardcodedUi.reviewWork');
  return (
    <div className="bg-muted flex min-h-32 flex-wrap items-center justify-center gap-3 rounded-lg p-4 text-sm">
      <span role="alert">{children}</span>
      {onRetry && (
        <Button variant="outline" onClick={onRetry}>
          {t('retry')}
        </Button>
      )}
    </div>
  );
}

function PreviewBody({ projectId, file, onStatus, onMark, anchor }: PreviewProps) {
  const t = useTranslations('hardcodedUi.reviewWork');
  const qc = useQueryClient();
  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState<PreviewStatus>('loading');
  const media = mediaKind(file.path);
  const { blobUrl, error } = useBinaryBlob(media ? file.path : null);
  const failed = status === 'error' || Boolean(error);
  useReportStatus(failed ? 'error' : status, onStatus);

  if (failed) {
    return (
      <PreviewNotice
        onRetry={() => {
          const keys = media ? binaryBlobKeys : fileContentKeys;
          void qc.resetQueries({
            queryKey: keys.file(projectId, file.ref, file.path),
          });
          setAttempt(attempt + 1);
          setStatus('loading');
        }}
      >
        {t('unavailable')}
      </PreviewNotice>
    );
  }
  if (!media) {
    return <DocumentPreview key={attempt} file={file} onStatus={setStatus} onMark={onMark} />;
  }
  return (
    <MediaPreview
      key={attempt}
      kind={media}
      path={file.path}
      src={blobUrl}
      onStatus={setStatus}
      onMark={onMark}
      anchor={anchor}
    />
  );
}

/** The API's answer for a version that is gone, or an artifact the reader may not open: asking again changes nothing. */
function isGone(error: unknown): boolean {
  const status = error instanceof Error && 'status' in error ? Number(error.status) : 0;
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

function ArtifactPreview({ projectId, file, artifactId, onStatus, onMark, anchor, fill }: PreviewProps & { artifactId: string }) {
  const t = useTranslations('hardcodedUi.reviewWork');
  const qc = useQueryClient();
  const { data, error } = useArtifact(projectId, artifactId, file.ref || undefined);
  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState<PreviewStatus>('loading');
  // Its own frame: a card or the panel can show the same version at the same time.
  const id = useId();
  const artifact = useMemo(() => {
    if (!data) return null;
    const shown = shownArtifact(data, file.ref || undefined);
    return { ...shown, frameKey: `${shown.frameKey}:review:${id}:${attempt}` };
  }, [data, file.ref, id, attempt]);
  const media = artifact?.entry ? mediaKind(artifact.entry) : null;
  const gone = Boolean(error) && isGone(error);
  const failed = Boolean(error) || status === 'error';
  useReportStatus(failed ? 'error' : status, onStatus);

  if (failed) {
    return (
      <PreviewNotice
        onRetry={
          gone
            ? undefined
            : () => {
                void qc.resetQueries({ queryKey: qk.project.artifact(projectId, artifactId, file.ref || 'current') });
                void qc.resetQueries({ queryKey: ['artifact-file', artifact?.src] });
                setAttempt(attempt + 1);
                setStatus('loading');
              }
        }
      >
        {gone ? t('versionGone') : t('unavailable')}
      </PreviewNotice>
    );
  }
  if (!artifact) return <Skeleton className={cn('w-full rounded-lg', fill ? 'h-full' : 'aspect-video')} />;
  if (media && artifact.entry) {
    return (
      <ArtifactFilesProvider viewUrl={artifact.src} revision={artifact.revision}>
        <ArtifactMedia
          key={attempt}
          entry={artifact.entry}
          kind={media}
          path={file.path}
          onStatus={setStatus}
          onMark={onMark}
          anchor={anchor}
          fill={fill}
        />
      </ArtifactFilesProvider>
    );
  }
  return (
    <ArtifactPage key={attempt} artifact={artifact} path={file.path} onStatus={setStatus} onMark={onMark} fill={fill} />
  );
}

function ArtifactMedia({ entry, onStatus, ...props }: Omit<MediaProps, 'src'> & { entry: string }) {
  const { blobUrl, error } = useArtifactBinaryBlob(entry);
  useEffect(() => {
    if (error) onStatus('error');
  }, [error, onStatus]);
  return <MediaPreview {...props} src={blobUrl} onStatus={onStatus} />;
}

/** A page, a deck or a document. A page draws itself in a frame, so a comment on it names a place in words. */
function ArtifactPage({
  artifact,
  path,
  onStatus,
  onMark,
  fill,
}: {
  artifact: ShownArtifact;
  path: string;
  onStatus: (status: PreviewStatus) => void;
  onMark?: PreviewProps['onMark'];
  fill?: boolean;
}) {
  const { frameKey } = artifact;
  const document = artifact.type === 'file' && !!artifact.entry;
  const frame = useFrameStatus(frameKey);
  useEffect(() => () => pruneFrames(new Set(), (key) => key === frameKey), [frameKey]);
  useEffect(() => {
    if (document || !frame) return;
    onStatus(frame === 'loaded' ? 'ready' : frame === 'failed' ? 'error' : 'loading');
  }, [document, frame, onStatus]);
  const box = usePlaceClicks(document ? onMark : undefined, path);
  const deck = !document && artifact.kind === 'slides';
  return (
    <div
      ref={box}
      data-testid="work-artifact"
      className={cn(
        'bg-muted relative w-full overflow-hidden rounded-lg border',
        fill ? 'h-full' : deck ? 'aspect-video max-h-[64svh]' : 'h-[64svh] min-h-64',
      )}
    >
      <ArtifactPreviewBody artifact={artifact} keepFocus onStatusChange={onStatus} />
    </div>
  );
}

interface MediaProps {
  kind: MediaKind;
  path: string;
  src: string | null | undefined;
  onStatus: (status: PreviewStatus) => void;
  onMark?: PreviewProps['onMark'];
  anchor?: ApiReviewAnchor;
  fill?: boolean;
}

function MediaPreview({ kind, path, src, onStatus, onMark, anchor, fill }: MediaProps) {
  const t = useTranslations('hardcodedUi.reviewWork');
  const player = useRef<HTMLMediaElement | null>(null);
  useEffect(() => {
    if (player.current && anchor?.ms != null) {
      player.current.currentTime = anchor.ms / 1000;
      player.current.pause();
    }
  }, [anchor, src]);
  if (!src) return <Skeleton className="aspect-video w-full rounded-lg" />;
  const height = fill ? 'max-h-full' : 'max-h-[64svh]';
  if (kind === 'image') {
    return (
      <div className={cn('bg-muted flex justify-center rounded-lg', fill && 'h-full items-center')}>
        <div className={cn('relative max-w-full', fill && 'max-h-full')}>
          <img
            alt={path}
            src={src}
            className={cn('block max-w-full rounded-lg', fill ? 'max-h-[82svh]' : height)}
            onLoad={() => onStatus('ready')}
            onError={() => onStatus('error')}
          />
          {onMark && (
            <button
              type="button"
              aria-label={t('pin')}
              className="focus-visible:ring-ring absolute inset-0 cursor-crosshair rounded-lg focus-visible:ring-2"
              onClick={(e) => {
                const bounds = e.currentTarget.getBoundingClientRect();
                if (e.detail === 0) return onMark({ path });
                onMark({
                  path,
                  x: (e.clientX - bounds.left) / bounds.width,
                  y: (e.clientY - bounds.top) / bounds.height,
                });
              }}
            />
          )}
          {anchor?.x != null && anchor.y != null && (
            <span
              aria-hidden
              className="bg-foreground ring-background pointer-events-none absolute size-3 -translate-x-1/2 -translate-y-1/2 rounded-full ring-2"
              style={{ left: anchor.x * 100 + '%', top: anchor.y * 100 + '%' }}
            />
          )}
        </div>
      </div>
    );
  }
  const Player = kind === 'video' ? 'video' : 'audio';
  return (
    <Player
      controls
      playsInline
      preload="metadata"
      src={src}
      aria-label={path}
      className={cn('bg-muted w-full rounded-lg', height)}
      ref={(node) => {
        player.current = node;
      }}
      onLoadedMetadata={() => onStatus('ready')}
      onError={() => onStatus('error')}
    />
  );
}

/** While a note is written, a click on the document names the place it is about. */
function usePlaceClicks(onMark: PreviewProps['onMark'], path: string) {
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  const t = useTranslations('hardcodedUi.reviewV2.comments');
  useCommentClicks(root, !!onMark, path, ({ anchor }) => {
    if (Object.keys(anchor).length)
      onMark?.({
        path,
        location: anchorLabel(anchor, (key, values) => t(key as never, values as never)),
      });
  });
  return setRoot;
}

function DocumentPreview({
  file,
  onStatus,
  onMark,
}: Pick<PreviewProps, 'file' | 'onStatus' | 'onMark'>) {
  const projectSource = useProjectFileSource();
  const source = useMemo(
    () => ({
      ...projectSource,
      id: 'change-head',
      editablePreview: false,
      save: undefined,
    }),
    [projectSource],
  );
  const box = usePlaceClicks(onMark, file.path);
  return (
    <div className="border-border h-[64svh] min-h-56 overflow-hidden rounded-lg border" ref={box}>
      <FileSourceProvider value={source}>
        <FileContentRenderer
          filePath={file.path}
          readOnly
          showHeader={false}
          onStatusChange={onStatus}
        />
      </FileSourceProvider>
    </div>
  );
}

/** A reviewed artifact as large as the window, at the version under review. */
export function WorkPreviewFullScreen({
  projectId,
  file,
  onClose,
}: {
  projectId: string;
  file: ApiReviewFile;
  onClose: () => void;
}) {
  return (
    <Modal open onOpenChange={(open) => !open && onClose()}>
      <ModalContent
        variant="base"
        aria-describedby={undefined}
        className="flex h-[96dvh] max-h-[96dvh] min-h-0 w-full flex-col space-y-0 overflow-hidden lg:h-[94vh] lg:max-w-[96vw]"
      >
        <ModalTitle className="flex h-13 shrink-0 items-center truncate px-4 pe-14 text-sm font-medium">{reviewFileLabel(file)}</ModalTitle>
        <div className="min-h-0 flex-1 px-3 pb-3">
          <WorkPreview projectId={projectId} file={file} fill />
        </div>
      </ModalContent>
    </Modal>
  );
}
