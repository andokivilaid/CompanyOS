'use client';

import { isSandboxNotReadyError } from '@kortix/sdk';
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from 'react';

import { useTranslations } from '../../i18n';
import { FileTypeIcon, fileTypeKind } from '../../icons/file-type-icon';
import { DownloadIcon } from '../../icons/download';
import { FileContextMenu } from '../../files/actions/file-menu';
import { downloadTarget, type FileTarget } from '../../files/actions/file-operations';
import { useDriveLink } from '../../files/actions/use-drive-link';
import { sessionFileLink } from '../../files/actions/file-paths';
import { useDragOut } from '../../files/actions/use-drag-out';
import { track } from '../../lib/telemetry';
import { FileAnnotationsProvider } from '../../files/viewer/file-annotations';
import { HTML_PREVIEW_IFRAME_CLASS } from '../../files/viewer/html-preview';
// The runtime binding: the live workspace's files, the same reads the panel's preview makes.
import { FileContentRenderer } from '../../files/runtime/components/file-content-renderer';
import { workspaceFileSource } from '../../files/runtime/file-source';
import { NO_OWNER, useSessionFileSource } from '../../files/runtime/session-file-source';
import type { FileSource } from '../../files/viewer/file-source';
import { postedFileOwner, useFilePreview } from '../../internal/stores/file-preview-store';
import { useNearViewport } from '../../hooks/use-near-viewport';
import { inertHtmlPage, resultPreview, shownResultGlyph, type BotMediaItem, type ResultPreview } from './bot-media';
import { HoverCard, HoverCardContent, HoverCardTrigger } from '../../primitives/hover-card';
import { ChatOutcomeAction, ChatOutcomeCard, ChatOutcomeTile, type ChatOutcomePageState } from '../../internal/components/chat-outcome-card';

type FileResult = Extract<BotMediaItem, { kind: 'file' }>;

/** A document at this zoom: the ~250px page lays it out at ~630px, one page wide. */
const PAGE_SCALE = 0.4;
/** An HTML page lays out at about 1200px, a desktop window, then shrinks to the card. */
const HTML_SCALE = 0.21;
const noAnnotations = () => [];

const scaled = (scale: number) => ({ transform: `scale(${scale})`, width: `${100 / scale}%`, height: `${100 / scale}%` });

/**
 * A file the Agent made, as a preview card: its first lines (Markdown, a PDF,
 * a sheet, code, an HTML page) framed over its icon and name, or its kind's
 * glyph in the frame when it has nothing to read. A `row` is the icon and name
 * alone, for a reply with many files. Either opens the file in the side panel
 * on a click, and its one action is Download.
 */
export function BotFileCard({
  result,
  row = false,
  shape,
  updated,
}: {
  result: FileResult;
  /** One line, with the first page on hover. */
  row?: boolean;
  shape?: string;
  /** The Agent sent this file before: the card says so. */
  updated?: boolean;
}) {
  const t = useTranslations('botPage.files');
  const { openPreview, owner: posted } = useFilePreview();
  // A `/workspace` file is on the computer of the session that posted it; a Drive file is the page's own read.
  const owner = postedFileOwner(result.path, posted);
  const ownerSource = useSessionFileSource(owner ?? NO_OWNER, 'skip');
  const source = owner ? ownerSource : workspaceFileSource;
  const preview = resultPreview(result.path);
  const open = { label: t('openFile', { name: result.name }), title: result.name, onOpen: () => openPreview(result.path) };
  const note = updated ? t('updated') : undefined;
  const driveLink = useDriveLink(result.path);
  const target: FileTarget = {
    path: result.path,
    name: result.path.split('/').pop() || result.name,
    source,
    link: owner ? sessionFileLink(owner, result.path) : driveLink,
    driveLink,
  };
  const tile = (
    <ChatOutcomeTile
      note={note}
      shape={shape}
      open={open}
      glyph={<FileGlyph result={result} />}
      title={<FileName name={result.name} />}
      action={<DownloadAction target={target} label={t('download')} />}
    />
  );
  return (
    <FileContextMenu target={target} onOpen={open.onOpen}>
      <DraggableFile target={target}>
        {!row ? (
          <FilePreviewCard key={source.id} source={source} result={result} preview={preview} shape={shape} open={open} note={note} target={target} />
        ) : preview === 'page' ? (
          // Rest on the row to see the first page: no click, and the panel stays as it is.
          <HoverCard openDelay={500}>
            <HoverCardTrigger asChild>
              <div className="w-72 max-w-full min-w-0">{tile}</div>
            </HoverCardTrigger>
            <HoverCardContent side="right" align="start" className="h-80 w-72 overflow-hidden p-0">
              <div aria-hidden className="pointer-events-none relative size-full">
                <RendererPage source={source} path={result.path} picture={false} onStatus={noStatus} onFail={noStatus} />
              </div>
            </HoverCardContent>
          </HoverCard>
        ) : (
          tile
        )}
      </DraggableFile>
    </FileContextMenu>
  );
}

/** The card's right-click area, and in the desktop app its drag out to the desktop. */
function DraggableFile({ target, children, ...menu }: { target: FileTarget; children: ReactNode } & ComponentProps<'div'>) {
  return (
    <div {...menu} {...useDragOut(target)} className="max-w-full min-w-0">
      {children}
    </div>
  );
}

const noStatus = () => {};

/** The kind's coloured glyph; a kind with no colour of its own keeps its muted outline glyph. */
function FileGlyph({ result, className = 'size-4' }: { result: FileResult; className?: string }) {
  const family = fileTypeKind(result.path);
  // A file is never a link: one whose extension has no glyph of its own is a plain page.
  if (family === 'code' || family === 'text') return <span className="text-muted-foreground">{shownResultGlyph({ ...result, type: 'file' }, className)}</span>;
  return <FileTypeIcon name={result.path} className={className} />;
}

/** The letters a long name always keeps: its version and extension tell two files apart. */
const NAME_END = 9;

/** The file's name. A long one gives way before its ending. */
function FileName({ name }: { name: string }) {
  const cut = Math.max(0, name.length - NAME_END);
  return (
    <span className="flex min-w-0 whitespace-pre">
      <span className="min-w-0 truncate">{name.slice(0, cut)}</span>
      <span className="shrink-0">{name.slice(cut)}</span>
    </span>
  );
}

/** Download: the bytes take a moment to arrive, so the button spins and takes no second click meanwhile. */
function DownloadAction({ target, label }: { target: FileTarget; label: string }) {
  const [pending, setPending] = useState(false);
  const run = async () => {
    setPending(true);
    try {
      await downloadTarget(target);
      track('deliverable_downloaded', { scope: 'one' });
    } catch {
      // The browser reports its own failure; the button recovers.
    } finally {
      setPending(false);
    }
  };
  return (
    <ChatOutcomeAction label={label} busy={pending} onClick={() => void run()}>
      <DownloadIcon />
    </ChatOutcomeAction>
  );
}

/**
 * The preview card. Its page mounts once the card nears the viewport. HTML
 * and SVG draw from the file's text, which the card reads once.
 */
function FilePreviewCard({
  source,
  result,
  preview,
  shape,
  open,
  note,
  target,
}: {
  note?: string;
  target: FileTarget;
  /** Where the file's bytes come from. Fixed per mount (the card is keyed by it). */
  source: FileSource;
  result: FileResult;
  preview: ResultPreview;
  shape?: string;
  open: { label: string; onOpen: () => void };
}) {
  const t = useTranslations('botPage.files');
  const [pageRef, near] = useNearViewport<HTMLDivElement>();
  const fromText = preview === 'html' || preview === 'svg';
  const content = source.useFileContent(near && fromText ? result.path : null);
  const text = content.data?.type === 'text' ? content.data.content : null;
  const unreadable = (!!content.error && !isSandboxNotReadyError(content.error)) || (!!content.data && text === null);
  const [status, setStatus] = useState<ChatOutcomePageState>('loading');
  const [failed, setFailed] = useState(false);
  const ready = useCallback(() => setStatus('ready'), []);
  const fail = useCallback(() => setFailed(true), []);
  const onRendererStatus = useCallback((next: 'loading' | 'ready' | 'error') => setStatus(next === 'error' ? 'failed' : next), []);
  const state: ChatOutcomePageState = preview === 'glyph' || failed || (fromText && unreadable) ? 'failed' : status;

  return (
    <ChatOutcomeCard
      shape={shape}
      open={open}
      glyph={<FileGlyph result={result} />}
      note={note}
      title={<FileName name={result.name} />}
      titleText={result.name}
      action={<DownloadAction target={target} label={t('download')} />}
      state={state}
      fallback={<FileGlyph result={result} className="size-8" />}
      pageRef={pageRef}
    >
      {!near || preview === 'glyph' ? null : fromText ? (
        text === null ? null : preview === 'html' ? (
          <HtmlPage html={text} title={result.name} onLoad={ready} />
        ) : (
          <SvgPage svg={text} onLoad={ready} onError={fail} />
        )
      ) : (
        <RendererPage source={source} path={result.path} picture={preview === 'picture'} onStatus={onRendererStatus} onFail={fail} />
      )}
    </ChatOutcomeCard>
  );
}

/** The Files viewer's own renderer, zoomed out, with no toolbar. A picture keeps its size: it fits the page itself. */
function RendererPage({
  source,
  path,
  picture,
  onStatus,
  onFail,
}: {
  source: FileSource;
  path: string;
  picture: boolean;
  onStatus: (status: 'loading' | 'ready' | 'error') => void;
  onFail: () => void;
}) {
  return (
    <div
      className="absolute top-0 left-0 origin-top-left [&_[data-viewer-toolbar]]:hidden [&_[role=toolbar]]:hidden [&_aside]:hidden [&_button]:hidden"
      style={scaled(picture ? 1 : PAGE_SCALE)}
    >
      <FileAnnotationsProvider diagnosticsFor={noAnnotations}>
        <FileContentRenderer
          source={source}
          filePath={path}
          readOnly
          showHeader={false}
          compact
          // A portrait page fills the card and shows its top, not a thin strip of the whole page.
          fitOnOpen="width"
          imageControls="none"
          className="h-full"
          onStatusChange={onStatus}
          errorFallback={() => <ReportFailure onFail={onFail} />}
        />
      </FileAnnotationsProvider>
    </div>
  );
}

/** A renderer that could not draw the file says so once; the card then shows the kind glyph. */
function ReportFailure({ onFail }: { onFail: () => void }) {
  useEffect(() => onFail(), [onFail]);
  return null;
}

/**
 * An HTML page as a picture: its text in a frame with an empty sandbox, so
 * none of its scripts run in the chat. It runs only when the person opens
 * the file in the panel.
 */
function HtmlPage({ html, title, onLoad }: { html: string; title: string; onLoad: () => void }) {
  const page = useMemo(() => inertHtmlPage(html), [html]);
  return (
    <div className="absolute top-0 left-0 origin-top-left" style={scaled(HTML_SCALE)}>
      <iframe
        srcDoc={page}
        sandbox=""
        referrerPolicy="no-referrer"
        tabIndex={-1}
        title={title}
        onLoad={onLoad}
        className={HTML_PREVIEW_IFRAME_CLASS}
      />
    </div>
  );
}

/** An SVG through an image: the browser draws it static, with no script and no fetch. */
function SvgPage({ svg, onLoad, onError }: { svg: string; onLoad: () => void; onError: () => void }) {
  const image = useRef<HTMLImageElement>(null);
  useEffect(() => {
    const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
    if (image.current) image.current.src = url;
    return () => URL.revokeObjectURL(url);
  }, [svg]);
  // eslint-disable-next-line @next/next/no-img-element -- a blob URL of the Agent's own file
  return <img ref={image} alt="" onLoad={onLoad} onError={onError} className="size-full object-contain p-4" />;
}
