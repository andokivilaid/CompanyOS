'use client';

import type { ApiReviewFile, Artifact } from '@kortix/sdk';
import { reviewItemsOf, useArtifact, useReviewItemPages } from '@kortix/sdk/react';
import { agentDisplayName } from '@kortix/shared';
import { cn } from '@kortix/ui';
import { pruneFrames } from '@kortix/ui/apps';
import { artifactFrameKey } from '@kortix/ui/artifacts';
import { FileTypeIcon } from '@kortix/ui/icons';
import { AgentMark } from '@kortix/ui/internal/components/agent-mark';
import { KIND_GLYPH, artifactKindOf } from '@kortix/ui/kind-glyphs';
import { Skeleton } from '@kortix/ui/skeleton';
import { STATUS_TEXT } from '@kortix/ui/status';
import { reviewHref } from '@kortix/ui/workspace';
import { reviewFileLabel } from '@kortix/ui/workspace/review/review-file-label';
import { WorkThumb } from '@kortix/ui/workspace/review/work-thumb';
import {
  ArrowUUpLeftIcon,
  CaretLeftIcon,
  CheckCircleIcon,
  CircleHalfIcon,
  CircleIcon,
  ClockIcon,
  ProhibitIcon,
  XCircleIcon,
  type Icon,
} from '@phosphor-icons/react';
import Link from 'next/link';
import { useEffect, useId, useMemo, useState } from 'react';

import { useLocale, useTranslations } from '@/i18n/use-translations';

import {
  ArtifactMenu,
  ArtifactPicture,
  CARD,
  CARD_ACTIONS,
  CARD_ACTIONS_VARIANT,
  CARD_FOOTER,
  CARD_PREVIEW,
  CARD_SHEET,
  COVER,
  FOLDER_CRUMB,
  FolderPreviewSlots,
  LIBRARY_ROW,
  type FolderPreviewItem,
} from './artifact-card';
import { artifactHref, relativeTime } from './artifact-meta';
import {
  fileNameOf,
  groupReviewOutputs,
  reviewKindOf,
  type ReviewFolder,
  type ReviewOutput,
  type ReviewOutputState,
} from './review-folders';

const REVIEW_PAGE = 200;
const REVIEW_POLL_MS = 30_000;

/**
 * What agents made, as folders: every output handed in for review, and the `artifacts` their
 * sessions published without one. `all` walks the whole review list (the open tab); without it
 * one page answers whether anything was handed in (`submitted`).
 */
export function useReviewFolders(
  projectId: string,
  { enabled, all, artifacts }: { enabled: boolean; all: boolean; artifacts: readonly Artifact[] },
) {
  const t = useTranslations('artifacts');
  const locale = useLocale();
  const query = useReviewItemPages(
    projectId,
    { kind: 'output', limit: REVIEW_PAGE },
    { enabled, refetchInterval: all ? REVIEW_POLL_MS : false },
  );
  const { hasNextPage, isFetching, isFetchNextPageError, fetchNextPage } = query;
  useEffect(() => {
    if (all && enabled && hasNextPage && !isFetching && !isFetchNextPageError) void fetchNextPage();
  }, [all, enabled, hasNextPage, isFetching, isFetchNextPageError, fetchNextPage]);
  const folders = useMemo(() => {
    const day = new Intl.DateTimeFormat(locale, { dateStyle: 'medium' });
    return groupReviewOutputs(
      reviewItemsOf(query.data),
      {
        fallbackName: (agent, created) =>
          t('reviewFolderName', { agent: agentDisplayName(agent), date: day.format(new Date(created)) }),
        noSessionName: t('reviewNoSession'),
      },
      all ? artifacts : [],
    );
  }, [query.data, artifacts, all, locale, t]);
  // The counts are right only once the last page is in: until the first full walk, the frame stays.
  const [walkedId, setWalkedId] = useState<string | null>(null);
  const walked = walkedId === projectId;
  const complete = query.isSuccess && !hasNextPage;
  if (all && complete && !walked) setWalkedId(projectId);
  return {
    folders,
    any: folders.length > 0,
    submitted: reviewItemsOf(query.data).some((item) => item.kind === 'output'),
    loading: enabled && !walked && !complete && !query.isError && !isFetchNextPageError,
    /** A page could not be read: what loaded still shows. */
    error: query.error,
    retry: () => void (isFetchNextPageError ? fetchNextPage() : query.refetch()),
  };
}

/** One glyph per state: an open ring is the person's to do, as in the review list. */
const STATE_GLYPH: Record<Exclude<ReviewOutputState, 'notSubmitted'>, { icon: Icon; weight: 'fill' | 'bold'; tone: string }> = {
  needsYou: { icon: CircleIcon, weight: 'bold', tone: STATUS_TEXT.info },
  withReviewer: { icon: CircleHalfIcon, weight: 'fill', tone: STATUS_TEXT.neutral },
  waitingForChanges: { icon: ArrowUUpLeftIcon, weight: 'bold', tone: STATUS_TEXT.warning },
  approved: { icon: CheckCircleIcon, weight: 'fill', tone: STATUS_TEXT.success },
  rejected: { icon: ProhibitIcon, weight: 'bold', tone: STATUS_TEXT.warning },
  done: { icon: CheckCircleIcon, weight: 'fill', tone: STATUS_TEXT.success },
  dismissed: { icon: XCircleIcon, weight: 'fill', tone: STATUS_TEXT.neutral },
  snoozed: { icon: ClockIcon, weight: 'bold', tone: STATUS_TEXT.neutral },
};

function StateGlyph({ state }: { state: keyof typeof STATE_GLYPH }) {
  const { icon: Glyph, weight, tone } = STATE_GLYPH[state];
  return <Glyph aria-hidden weight={weight} className={cn('size-3.5 shrink-0', tone)} />;
}

const META = 'text-muted-foreground flex min-w-0 items-center gap-1.5 text-xs';

/** "2 need you": the folder's mark, only while something in it waits on the person. */
function NeedsYou({ count }: { count: number }) {
  const t = useTranslations('artifacts');
  if (!count) return null;
  return (
    <span className="text-foreground flex shrink-0 items-center gap-1.5">
      <StateGlyph state="needsYou" />
      {t('reviewNeedYou', { count })}
    </span>
  );
}

/** What a folder card previews: every file inside, in the order the folder lists them. */
function folderContents(folder: ReviewFolder): FolderPreviewItem[] {
  return folder.outputs.flatMap(({ id, title, files }): FolderPreviewItem[] =>
    files.length
      ? files.map((file) => ({
          key: `${id}:${file.path}`,
          name: files.length > 1 ? reviewFileLabel(file) : title,
          // A file of no Library kind is drawn by its extension, which its title may not have.
          kind: reviewKindOf(file) ?? 'file',
          file: file.path,
        }))
      : [{ key: id, name: title, kind: 'doc' }],
  );
}

/** A session's folder: the look of an artifact folder, and nothing to rename, move or delete. */
function ReviewFolderTile({ folder, onOpen }: { folder: ReviewFolder; onOpen: () => void }) {
  const t = useTranslations('artifacts');
  const locale = useLocale();
  return (
    <div data-kind="review-folder" className={CARD}>
      <div className={cn(CARD_PREVIEW, 'grid grid-cols-2 grid-rows-2 gap-2 p-3')}>
        <FolderPreviewSlots contents={folderContents(folder)} />
      </div>
      <div className={cn(CARD_FOOTER, 'items-center gap-3')}>
        <AgentMark slug={folder.agent} size={21} tile={32} hint={false} className="shrink-0" />
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <button type="button" onClick={onOpen} title={folder.name} className={cn(COVER, 'text-sm after:rounded-2xl')}>
            {folder.name}
          </button>
          <span className={META}>
            <NeedsYou count={folder.needsYou} />
            {folder.needsYou ? <span aria-hidden>·</span> : null}
            <span className="shrink-0">{t('reviewOutputs', { count: folder.files })}</span>
            <span aria-hidden>·</span>
            <span className="truncate">{relativeTime(folder.updated, locale)}</span>
          </span>
        </span>
      </div>
    </div>
  );
}

function ReviewFolderRow({ folder, onOpen }: { folder: ReviewFolder; onOpen: () => void }) {
  const t = useTranslations('artifacts');
  const locale = useLocale();
  return (
    <li data-kind="review-folder" className={LIBRARY_ROW}>
      <span className="flex size-8 shrink-0 items-center justify-center">
        <AgentMark slug={folder.agent} size={14} tile={24} hint={false} />
      </span>
      <button type="button" onClick={onOpen} title={folder.name} className={cn(COVER, 'min-w-0 flex-1 text-sm after:rounded-lg')}>
        {folder.name}
      </button>
      <span className={cn(META, 'shrink-0 gap-3 whitespace-nowrap tabular-nums')}>
        <NeedsYou count={folder.needsYou} />
        <span className="hidden sm:inline">{t('reviewOutputs', { count: folder.files })}</span>
        <span className="hidden sm:inline">{relativeTime(folder.updated, locale)}</span>
      </span>
    </li>
  );
}

/** The folders of the Review tab, in the page's grid or list. */
export function ReviewFolders({
  folders,
  layout,
  grid,
  onOpen,
}: {
  folders: ReviewFolder[];
  layout: 'grid' | 'list';
  /** The page's column ladder. */
  grid: string;
  onOpen: (key: string) => void;
}) {
  if (layout === 'list') {
    return (
      <ul className="-mx-2 flex flex-col" data-testid="review-folders">
        {folders.map((folder) => (
          <ReviewFolderRow key={folder.key} folder={folder} onOpen={() => onOpen(folder.key)} />
        ))}
      </ul>
    );
  }
  return (
    <div className={cn('grid gap-x-8 gap-y-10', grid)} data-testid="review-folders">
      {folders.map((folder) => (
        <ReviewFolderTile key={folder.key} folder={folder} onOpen={() => onOpen(folder.key)} />
      ))}
    </div>
  );
}

/** A crumb of an open folder's path. A review folder takes no drops, so this one only opens its level. */
export function ReviewCrumb({ name, onOpen, back = false }: { name: string; onOpen: () => void; back?: boolean }) {
  return (
    <button type="button" onClick={onOpen} className={FOLDER_CRUMB}>
      {back ? <CaretLeftIcon className="size-4 shrink-0 sm:hidden" aria-hidden /> : null}
      <span className={back ? 'max-sm:sr-only truncate' : 'truncate'} title={name}>
        {name}
      </span>
    </button>
  );
}

/**
 * Where an output opens: an approved artifact is a finished artifact, and one never handed in has
 * no review, so both open themselves; anything else opens its review, which also holds the earlier
 * versions.
 */
function outputHref(projectId: string, output: ReviewOutput, file: ApiReviewFile | undefined): string {
  if ((output.state === 'approved' || output.state === 'notSubmitted') && file?.artifact_id) return artifactHref(projectId, file.artifact_id);
  const review = reviewHref(projectId) ?? `/workspaces/${projectId}/review`;
  return `${review}?id=${encodeURIComponent(output.id)}`;
}

function OutputMeta({ output, className }: { output: ReviewOutput; className?: string }) {
  const t = useTranslations('artifacts');
  const locale = useLocale();
  if (output.state === 'notSubmitted') {
    return <span className={cn(META, className)}>{relativeTime(output.updated, locale)}</span>;
  }
  return (
    <span className={cn(META, className)}>
      <StateGlyph state={output.state} />
      <span className={cn('shrink-0', output.state === 'needsYou' && 'text-foreground')}>{t(`reviewState.${output.state}`)}</span>
      {output.version ? (
        <>
          <span aria-hidden>·</span>
          <span className="shrink-0">{t('reviewVersion', { number: output.version })}</span>
        </>
      ) : null}
      <span aria-hidden>·</span>
      <span className="truncate">{relativeTime(output.updated, locale)}</span>
    </span>
  );
}

/** The submitted artifact at the submitted version. */
function useReviewArtifact(projectId: string, file: ApiReviewFile | undefined) {
  return useArtifact(projectId, file?.artifact_id, file?.ref || undefined);
}

function FileGlyph({ file, artifact, className }: { file?: ApiReviewFile; artifact?: Artifact; className: string }) {
  const kind = artifact ? artifactKindOf(artifact) : file ? reviewKindOf(file) : 'doc';
  if (!kind) return <FileTypeIcon name={fileNameOf(file!.path)} className={className} />;
  const Glyph = KIND_GLYPH[kind];
  return <Glyph className={className} />;
}

/** The output itself inside the card: the artifact or the file at its version, or the words of one with no file. */
function OutputPicture({ projectId, output, file }: { projectId: string; output: ReviewOutput; file?: ApiReviewFile }) {
  const { data: artifact, isError } = useReviewArtifact(projectId, file);
  const id = useId();
  const frameKey = artifact ? `${artifactFrameKey(artifact, file?.ref || null)}:review:${id}` : '';
  useEffect(() => () => pruneFrames(new Set(), (key) => key === frameKey), [frameKey]);
  if (!file) return <p className="text-muted-foreground line-clamp-6 p-4 text-xs text-pretty">{output.summary || output.title}</p>;
  if (!file.artifact_id) {
    return <WorkThumb projectId={projectId} file={file} />;
  }
  if (isError) {
    return (
      <span className="absolute inset-0 grid place-items-center">
        <FileGlyph file={file} className="size-8" />
      </span>
    );
  }
  if (!artifact) return <Skeleton className="absolute inset-0 rounded-none py-0" />;
  return (
    <ArtifactPicture
      artifact={{ ...artifact, view_url: artifact.version.view_url }}
      kind={artifactKindOf(artifact)}
      frameKey={frameKey}
    />
  );
}

/** The artifact's ⋯. A file in the workspace repository has none: its review holds what can be done with it. */
function OutputMenu({ projectId, file, card = false }: { projectId: string; file?: ApiReviewFile; card?: boolean }) {
  const { data: artifact } = useReviewArtifact(projectId, file);
  if (!artifact) return null;
  return (
    <ArtifactMenu
      projectId={projectId}
      artifact={artifact}
      folders={[]}
      current=""
      spaces={[]}
      inReview
      className={card ? CARD_ACTIONS : undefined}
      variant={card ? CARD_ACTIONS_VARIANT : 'ghost'}
    />
  );
}

/** An output is called by its title. One of its files: by the title it was handed over with, its artifact's, or its file name. */
function outputName(output: ReviewOutput, file?: ApiReviewFile, artifact?: { title: string } | null): string {
  if (!file) return output.title;
  return file.title || artifact?.title || reviewFileLabel(file);
}

/** One file as a card. `grouped`: under its output's own heading, so its caption is the file alone. */
function OutputCard({
  projectId,
  output,
  file,
  grouped = false,
}: {
  projectId: string;
  output: ReviewOutput;
  file?: ApiReviewFile;
  grouped?: boolean;
}) {
  const { data: artifact } = useReviewArtifact(projectId, file);
  const name = outputName(output, grouped ? file : undefined, artifact);
  return (
    <div className={CARD} data-kind="review-output">
      <div className={CARD_PREVIEW}>
        {/* A picture, not a viewer: nothing in it takes focus. */}
        <div className={CARD_SHEET} inert>
          <OutputPicture projectId={projectId} output={output} file={file} />
        </div>
        <OutputMenu projectId={projectId} file={file} card />
      </div>
      <div className={CARD_FOOTER}>
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <Link href={outputHref(projectId, output, file)} title={name} className={cn(COVER, 'text-sm after:rounded-2xl')}>
            {name}
          </Link>
          {grouped ? null : <OutputMeta output={output} />}
        </span>
      </div>
    </div>
  );
}

/** One line of the list: an output, or with `grouped` one file under its output's line. */
function OutputRow({
  projectId,
  output,
  file,
  grouped = false,
}: {
  projectId: string;
  output: ReviewOutput;
  file?: ApiReviewFile;
  grouped?: boolean;
}) {
  const { data: artifact } = useReviewArtifact(projectId, file);
  const name = outputName(output, grouped ? file : undefined, artifact);
  return (
    <div className={cn(LIBRARY_ROW, grouped && 'ps-12')} data-kind="review-output">
      <span className="flex size-8 shrink-0 items-center justify-center">
        <FileGlyph file={file ?? output.files[0]} artifact={artifact} className="size-6" />
      </span>
      {/* On a phone the state goes under the name: beside it, the name would lose the row. */}
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <Link href={outputHref(projectId, output, file)} title={name} className={cn(COVER, 'text-sm after:rounded-lg')}>
          {name}
        </Link>
        {grouped ? null : <OutputMeta output={output} className="sm:hidden" />}
      </span>
      {grouped ? null : <OutputMeta output={output} className="hidden shrink-0 sm:flex" />}
      <OutputMenu projectId={projectId} file={file} />
    </div>
  );
}

/**
 * One session's outputs. An output of several files stays one group: its title and state once, its
 * files together. In the grid those groups follow the single outputs, so neither leaves a gap.
 */
export function ReviewOutputs({
  projectId,
  outputs,
  layout,
  grid,
}: {
  projectId: string;
  outputs: ReviewOutput[];
  layout: 'grid' | 'list';
  grid: string;
}) {
  if (layout === 'list') {
    return (
      <ul className="-mx-2 flex flex-col" data-testid="review-outputs">
        {outputs.map((output) => (
          <li key={output.id}>
            <OutputRow projectId={projectId} output={output} file={output.files.length > 1 ? undefined : output.files[0]} />
            {output.files.length > 1 ? (
              <ul>
                {output.files.map((file) => (
                  <li key={file.path}>
                    <OutputRow projectId={projectId} output={output} file={file} grouped />
                  </li>
                ))}
              </ul>
            ) : null}
          </li>
        ))}
      </ul>
    );
  }
  const single = outputs.filter((output) => output.files.length < 2);
  const columns = cn('grid gap-x-8 gap-y-10', grid);
  return (
    <div className="flex flex-col gap-10" data-testid="review-outputs">
      {single.length ? (
        <div className={columns}>
          {single.map((output) => (
            <OutputCard key={output.id} projectId={projectId} output={output} file={output.files[0]} />
          ))}
        </div>
      ) : null}
      {outputs
        .filter((output) => output.files.length > 1)
        .map((output) => (
          <section key={output.id} aria-label={output.title} className="flex flex-col gap-4">
            <div className="flex min-w-0 flex-col gap-1 px-1">
              <h2 className="truncate text-sm font-medium">
                <Link href={outputHref(projectId, output, undefined)} className="hover:underline">
                  {output.title}
                </Link>
              </h2>
              <OutputMeta output={output} />
            </div>
            <div className={columns}>
              {output.files.map((file) => (
                <OutputCard key={file.path} projectId={projectId} output={output} file={file} grouped />
              ))}
            </div>
          </section>
        ))}
    </div>
  );
}
