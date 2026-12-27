'use client';

/**
 * What a change made, shown in the shape of what it is (`outputShape`): one
 * document or page is the page itself, images are a grid of up to four, a
 * video is one player, a small code change is its diff, a large one is a
 * summary with the risky files first and the rest by folder, and thousands of
 * outputs are counted by kind with a sample and Browse. Different outputs show
 * the main one large and the rest as a short list. Never a tab per file.
 */

import { useMemo, useState } from 'react';
import { CaretRightIcon as CaretRight, MagnifyingGlassIcon as MagnifyingGlass } from '@phosphor-icons/react';
import { useTranslations } from '../../i18n';
import { Badge } from '../../primitives/badge';
import { Button } from '../../primitives/button';
import { Dialog, DialogContent, DialogTitle } from '../../primitives/dialog';
import { DiffStat } from '../../primitives/status';
import { FileTypeIcon } from '../../icons/file-type-icon';
import { cn } from '../../internal/lib/utils';
import { splitPath } from '../../changes';
import { outputTypeLabel } from './change-output-preview';
import { OutputHero, OutputThumb, OutputTiles, isPreviewableOutput, type OutputTileFile } from './change-output-tiles';
import { countByKind, groupByFolder, outputKind, outputShape, type ShapeFile } from './output-shape';

export interface ChangeOutputFile extends ShapeFile {
  /** What the agent says about this file, when it said something. */
  description?: string;
}

export interface ChangeOutputsProps {
  /** The files the change leaves at its head, in the order the agent reported them. */
  files: ChangeOutputFile[];
  /** Why a file needs reading first (a risk reason), by path. */
  readFirst: Map<string, string>;
  projectId: string;
  headRef: string;
  /** Open the full-screen preview at this file. Absent: nothing opens. */
  onPreview?: (path: string) => void;
  /** Show this file's diff (opens the diff list at it). */
  onShowDiff: (path: string) => void;
  /** The diff list, for the files a code change or a mixed change shows as text. */
  diff: React.ReactNode;
  /** The diff list is open: a row asked for a file, or the reader opened it. */
  diffOpen: boolean;
  onDiffOpenChange: (open: boolean) => void;
}

const asTile = (path: string): OutputTileFile => ({ path, target: path });

/** The fact after a hero's name: the type, or "Web page". */
function useHeroMeta() {
  const t = useTranslations('hardcodedUi.reviewPage');
  return (path: string) => (outputKind(path) === 'page' ? t('webPage') : outputTypeLabel(path));
}

export function ChangeOutputs(props: ChangeOutputsProps) {
  const { files, projectId, headRef, onPreview } = props;
  const shape = useMemo(() => outputShape(files), [files]);
  const heroMeta = useHeroMeta();
  const open = onPreview ?? (() => undefined);
  const byPath = useMemo(() => new Map(files.map((f) => [f.path, f])), [files]);

  switch (shape.kind) {
    case 'text':
      return null;
    case 'single':
      return (
        <div data-output-shape="single">
          {onPreview && isPreviewableOutput(shape.main) ? (
            <OutputHero
              file={asTile(shape.main)}
              projectId={projectId}
              headRef={headRef}
              onOpen={open}
              meta={heroMeta(shape.main)}
              frameClassName={outputKind(shape.main) === 'image' ? 'h-auto aspect-video' : undefined}
            />
          ) : (
            <FileList {...props} files={[byPath.get(shape.main) ?? { path: shape.main }]} />
          )}
        </div>
      );
    case 'images':
      return (
        <div data-output-shape="images">
          <OutputTiles
            files={shape.paths.map(asTile)}
            projectId={projectId}
            headRef={headRef}
            onOpen={open}
            max={4}
            className="grid-cols-2 @2xl:grid-cols-2"
          />
        </div>
      );
    case 'video':
      return (
        <div data-output-shape="video" className="space-y-2">
          <OutputHero
            file={asTile(shape.main)}
            projectId={projectId}
            headRef={headRef}
            onOpen={open}
            meta={outputTypeLabel(shape.main)}
            playable
          />
          {shape.rest.length > 0 ? (
            <FileList {...props} files={shape.rest.map((p) => byPath.get(p) ?? { path: p })} />
          ) : null}
        </div>
      );
    case 'code-small':
      return (
        <div data-output-shape="code-small" data-pane-part="changes">
          {props.diff}
        </div>
      );
    case 'code-large':
      return <CodeSummary {...props} paths={shape.paths} />;
    case 'many':
      return <ManyOutputs {...props} paths={shape.paths} />;
    case 'mixed':
      return (
        <div data-output-shape="mixed" className="space-y-4">
          {onPreview && isPreviewableOutput(shape.main) ? (
            <OutputHero
              file={asTile(shape.main)}
              projectId={projectId}
              headRef={headRef}
              onOpen={open}
              meta={heroMeta(shape.main)}
            />
          ) : null}
          <MoreList {...props} files={shape.rest.map((p) => byPath.get(p) ?? { path: p })} />
          {props.diffOpen ? <div data-pane-part="changes">{props.diff}</div> : null}
        </div>
      );
  }
}

/** "2 more": the other outputs, one compact row each. */
function MoreList({ files, ...props }: ChangeOutputsProps & { files: ChangeOutputFile[] }) {
  const t = useTranslations('hardcodedUi.reviewPage');
  if (files.length === 0) return null;
  return (
    <section className="space-y-1.5">
      <h3 className="text-muted-foreground text-sm">{t('more', { count: files.length })}</h3>
      <FileList {...props} files={files} />
    </section>
  );
}

const ROW =
  'hover:bg-hover duration-fast focus-visible:ring-ring flex w-full min-w-0 items-center gap-2.5 px-3 py-2 text-left text-sm transition-colors focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset';

/**
 * Files as rows in one bordered list: the type icon, the name in mono, what
 * the agent says, a "Read first" badge, the lines. A document opens its
 * preview; code shows its diff.
 */
function FileList({
  files,
  readFirst,
  onPreview,
  onShowDiff,
}: Pick<ChangeOutputsProps, 'readFirst' | 'onPreview' | 'onShowDiff'> & { files: ChangeOutputFile[] }) {
  const t = useTranslations('hardcodedUi.reviewPage');
  return (
    <ul className="divide-border overflow-hidden rounded-xl border">
      {files.map((file) => {
        const { name, dir } = splitPath(file.path);
        const previews = Boolean(onPreview) && outputKind(file.path) !== 'code' && isPreviewableOutput(file.path);
        const reason = readFirst.get(file.path);
        return (
          <li key={file.path} data-output-file={file.path} title={file.path} className="border-t first:border-t-0">
            <button
              type="button"
              className={ROW}
              onClick={() => (previews ? onPreview?.(file.path) : onShowDiff(file.path))}
            >
              <FileTypeIcon name={name} className="size-4 shrink-0" />
              <span className="text-foreground min-w-0 shrink truncate">{name}</span>
              <span className="text-muted-foreground min-w-0 flex-1 truncate">
                {file.description ?? reason ?? dir}
              </span>
              {reason ? <Badge variant="warning">{t('readFirst')}</Badge> : null}
              {file.additions || file.deletions ? (
                <DiffStat additions={file.additions ?? 0} deletions={file.deletions ?? 0} />
              ) : null}
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/**
 * A large code change: "148 files +3,912 −1,204" and Open full diff, the
 * files to read first with why, then everything else by folder, collapsed.
 */
function CodeSummary(props: ChangeOutputsProps & { paths: string[] }) {
  const t = useTranslations('hardcodedUi.reviewPage');
  const { files, readFirst, diffOpen, onDiffOpenChange } = props;
  const first = files.filter((f) => readFirst.has(f.path));
  const rest = files.filter((f) => !readFirst.has(f.path));
  const groups = useMemo(() => groupByFolder(rest), [rest]);
  const additions = files.reduce((sum, f) => sum + (f.additions ?? 0), 0);
  const deletions = files.reduce((sum, f) => sum + (f.deletions ?? 0), 0);
  return (
    <div data-output-shape="code-large" className="space-y-4">
      <div className="flex items-center gap-3 text-sm">
        <span className="text-foreground font-medium tabular-nums">{t('files', { count: files.length })}</span>
        <DiffStat additions={additions} deletions={deletions} />
        <Button variant="ghost" size="sm" className="ml-auto" onClick={() => onDiffOpenChange(!diffOpen)}>
          {diffOpen ? t('hideFullDiff') : t('openFullDiff')}
        </Button>
      </div>
      <div className="overflow-hidden rounded-xl border">
        {first.length > 0 ? (
          <section>
            <h3 className="text-muted-foreground px-3 pt-2.5 pb-1 text-xs font-medium">{t('readFirst')}</h3>
            <FileRows {...props} files={first} />
          </section>
        ) : null}
        {groups.length > 0 ? (
          <section className={cn(first.length > 0 && 'border-t')}>
            {first.length > 0 ? (
              <h3 className="text-muted-foreground px-3 pt-2.5 pb-1 text-xs font-medium">{t('everythingElse')}</h3>
            ) : null}
            <ul>
              {groups.map((group) => (
                <FolderRow key={group.folder} group={group} {...props} />
              ))}
            </ul>
          </section>
        ) : null}
      </div>
      {diffOpen ? <div data-pane-part="changes">{props.diff}</div> : null}
    </div>
  );
}

/** Rows without their own border, inside a summary card. */
function FileRows({ files, readFirst, onShowDiff }: ChangeOutputsProps & { files: ChangeOutputFile[] }) {
  return (
    <ul>
      {files.map((file) => (
        <li key={file.path} data-output-file={file.path} title={file.path}>
          <button type="button" className={ROW} onClick={() => onShowDiff(file.path)}>
            <FileTypeIcon name={splitPath(file.path).name} className="size-4 shrink-0" />
            <span className="text-foreground min-w-0 shrink truncate">{file.path}</span>
            <span className="text-muted-foreground min-w-0 flex-1 truncate">
              {file.description ?? readFirst.get(file.path)}
            </span>
            <DiffStat additions={file.additions ?? 0} deletions={file.deletions ?? 0} />
          </button>
        </li>
      ))}
    </ul>
  );
}

/** One folder, collapsed: its path and file count. Open, its files. */
function FolderRow({
  group,
  ...props
}: ChangeOutputsProps & { group: ReturnType<typeof groupByFolder>[number] }) {
  const t = useTranslations('hardcodedUi.reviewPage');
  const [open, setOpen] = useState(false);
  const id = `folder-${group.folder || 'root'}`;
  return (
    <li data-output-folder={group.folder}>
      <button type="button" aria-expanded={open} aria-controls={id} className={ROW} onClick={() => setOpen(!open)}>
        <CaretRight
          aria-hidden
          className={cn(
            'text-muted-foreground size-3.5 shrink-0 transition-transform duration-150 ease-out motion-reduce:transition-none',
            open && 'rotate-90',
          )}
        />
        <span className="text-foreground min-w-0 flex-1 truncate">
          {group.folder || t('rootFolder')}
        </span>
        <span className="text-muted-foreground shrink-0 tabular-nums">{t('files', { count: group.files.length })}</span>
      </button>
      {/* The grid row animates from 0fr to 1fr: no measured height. */}
      <div
        id={id}
        inert={!open}
        className={cn(
          'grid transition-[grid-template-rows] duration-200 ease-out motion-reduce:transition-none',
          open ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]',
        )}
      >
        <div className="min-h-0 overflow-hidden pl-5">
          <FileRows {...props} files={group.files} />
        </div>
      </div>
    </li>
  );
}

/** How many sample pictures the strip shows. */
const SAMPLE = 8;
/** How many rows Browse draws before it asks for a search. */
const BROWSE_ROWS = 300;

/**
 * Thousands of outputs: one row per kind with its count, a strip of sample
 * pictures, and Browse all, which searches every file by name.
 */
function ManyOutputs(props: ChangeOutputsProps & { paths: string[] }) {
  const t = useTranslations('hardcodedUi.reviewPage');
  const { paths, projectId, headRef, onPreview } = props;
  const [browsing, setBrowsing] = useState(false);
  const kinds = useMemo(() => countByKind(paths), [paths]);
  const pictures = useMemo(
    () => paths.filter((p) => outputKind(p) === 'image' && isPreviewableOutput(p)).slice(0, SAMPLE),
    [paths],
  );
  const hidden = paths.length - pictures.length + 1;
  return (
    <div data-output-shape="many" className="space-y-3">
      <ul className="divide-border overflow-hidden rounded-xl border">
        {kinds.map(({ kind, count }) => (
          <li key={kind} className="flex items-center gap-2.5 border-t px-3 py-2 text-sm first:border-t-0">
            <FileTypeIcon name={`x.${KIND_EXT[kind]}`} className="size-4 shrink-0" />
            <span className="text-foreground flex-1">{t(`kind.${kind}`)}</span>
            <span className="text-foreground tabular-nums">{count.toLocaleString()}</span>
          </li>
        ))}
      </ul>
      {onPreview && pictures.length > 0 ? (
        <ul className="grid grid-cols-8 gap-1.5">
          {pictures.map((path, i) => (
            <li key={path}>
              <OutputThumb
                file={asTile(path)}
                projectId={projectId}
                headRef={headRef}
                onOpen={i === pictures.length - 1 && hidden > 1 ? () => setBrowsing(true) : onPreview}
                overlay={i === pictures.length - 1 && hidden > 1 ? `+${hidden.toLocaleString()}` : undefined}
              />
            </li>
          ))}
        </ul>
      ) : null}
      <Button variant="outline" size="sm" onClick={() => setBrowsing(true)}>
        {t('browseAll', { count: paths.length.toLocaleString() })}
      </Button>
      <BrowseOutputs open={browsing} onOpenChange={setBrowsing} {...props} />
    </div>
  );
}

/** A file of each kind, for the kind's icon. */
const KIND_EXT = { document: 'pdf', page: 'html', image: 'png', video: 'mp4', code: 'ts' } as const;

/**
 * Every output, searchable by name: the first rows, then "search to narrow".
 * A row opens the file's preview, or its diff for code.
 */
function BrowseOutputs({
  open,
  onOpenChange,
  paths,
  onPreview,
  onShowDiff,
}: ChangeOutputsProps & { paths: string[]; open: boolean; onOpenChange: (open: boolean) => void }) {
  const t = useTranslations('hardcodedUi.reviewPage');
  const [query, setQuery] = useState('');
  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? paths.filter((p) => p.toLowerCase().includes(q)) : paths;
  }, [paths, query]);
  const shown = matches.slice(0, BROWSE_ROWS);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[80vh] flex-col gap-0 p-0 sm:max-w-xl">
        <div className="flex items-center gap-2 border-b px-4 py-3">
          <DialogTitle className="text-sm font-medium tabular-nums">
            {t('browseTitle', { count: paths.length.toLocaleString() })}
          </DialogTitle>
        </div>
        <label className="flex items-center gap-2 border-b px-4">
          <MagnifyingGlass aria-hidden className="text-muted-foreground size-4 shrink-0" />
          <input
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('search')}
            aria-label={t('search')}
            className="placeholder:text-muted-foreground h-10 w-full bg-transparent text-sm outline-none"
          />
        </label>
        <ul className="min-h-0 flex-1 overflow-y-auto overscroll-contain py-1">
          {shown.map((path) => {
            const { name, dir } = splitPath(path);
            const previews = Boolean(onPreview) && outputKind(path) !== 'code' && isPreviewableOutput(path);
            return (
              <li key={path}>
                <button
                  type="button"
                  className={ROW}
                  onClick={() => {
                    onOpenChange(false);
                    if (previews) onPreview?.(path);
                    else onShowDiff(path);
                  }}
                >
                  <FileTypeIcon name={name} className="size-4 shrink-0" />
                  <span className="text-foreground min-w-0 shrink truncate">{name}</span>
                  <span className="text-muted-foreground min-w-0 flex-1 truncate">{dir}</span>
                </button>
              </li>
            );
          })}
          {matches.length === 0 ? (
            <li className="text-muted-foreground px-4 py-6 text-center text-sm">{t('noMatch')}</li>
          ) : null}
        </ul>
        {matches.length > shown.length ? (
          <p className="text-muted-foreground border-t px-4 py-2.5 text-xs tabular-nums">
            {t('showing', { shown: shown.length.toLocaleString(), total: matches.length.toLocaleString() })}
          </p>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
