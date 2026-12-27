'use client';

import { isSandboxNotReadyError } from '@kortix/sdk';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useTranslations } from '../../i18n';
import { FileTypeIcon, fileTypeKind } from '../../icons/file-type-icon';
import { Download } from '../../internal/icons/download';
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
import { ChatOutcomeAction, ChatOutcomeCard, ChatOutcomeTile, type ChatOutcomePageState } from '../../internal/components/chat-outcome-card';

type FileResult = Extract<BotMediaItem, { kind: 'file' }>;

/** A document at this zoom: the ~250px page lays it out at ~630px, one page wide. */
const PAGE_SCALE = 0.4;
/** An HTML page lays out at about 1200px, a desktop window, then shrinks to the card. */
const HTML_SCALE = 0.21;
const noAnnotations = () => [];

const scaled = (scale: number) => ({ transform: `scale(${scale})`, width: `${100 / scale}%`, height: `${100 / scale}%` });

/**
 * A file the Agent made. A file that says something as a small picture (a PDF,
 * an image, an HTML page) is a preview card; any other (Markdown, text, code,
 * a sheet, slides, an archive) is one row with its icon and name. Either opens
 * the file in the side panel on a click, and its one action is Download.
 */
export function BotFileCard({ result, shape }: { result: FileResult; shape?: string }) {
  const t = useTranslations('botPage.files');
  const { openPreview, owner: posted } = useFilePreview();
  // A `/workspace` file is on the computer of the session that posted it; a Drive file is the page's own read.
  const owner = postedFileOwner(result.path, posted);
  const ownerSource = useSessionFileSource(owner ?? NO_OWNER, 'skip');
  const source = owner ? ownerSource : workspaceFileSource;
  const preview = resultPreview(result.path);
  const open = { label: t('openFile', { name: result.name }), title: result.name, onOpen: () => openPreview(result.path) };
  if (preview !== 'tile') return <FilePreviewCard key={source.id} source={source} result={result} preview={preview} shape={shape} open={open} />;
  return (
    <ChatOutcomeTile
      shape={shape}
      open={open}
      glyph={<FileGlyph result={result} />}
      title={result.name}
      action={<DownloadAction source={source} path={result.path} label={t('download')} />}
    />
  );
}

/** The kind's coloured glyph; a kind with no colour of its own keeps its muted outline glyph. */
function FileGlyph({ result }: { result: FileResult }) {
  const family = fileTypeKind(result.path);
  if (family === 'code' || family === 'text') return <span className="text-muted-foreground">{shownResultGlyph(result)}</span>;
  return <FileTypeIcon name={result.path} className="size-4" />;
}

/** Download: the bytes take a moment to arrive, so the button spins and takes no second click meanwhile. */
function DownloadAction({ source, path, label }: { source: FileSource; path: string; label: string }) {
  const [pending, setPending] = useState(false);
  const run = async () => {
    setPending(true);
    try {
      await source.download(path, path.split('/').pop() || path);
      track('deliverable_downloaded', { scope: 'one' });
    } catch {
      // The browser reports its own failure; the button recovers.
    } finally {
      setPending(false);
    }
  };
  return (
    <ChatOutcomeAction label={label} busy={pending} onClick={() => void run()}>
      <Download />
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
}: {
  /** Where the file's bytes come from. Fixed per mount (the card is keyed by it). */
  source: FileSource;
  result: FileResult;
  preview: Exclude<ResultPreview, 'tile'>;
  shape?: string;
  open: { label: string; title: string; onOpen: () => void };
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
  const state: ChatOutcomePageState = failed || (fromText && unreadable) ? 'failed' : status;

  return (
    <ChatOutcomeCard
      shape={shape}
      open={open}
      glyph={<FileGlyph result={result} />}
      title={result.name}
      titleText={result.name}
      action={<DownloadAction source={source} path={result.path} label={t('download')} />}
      state={state}
      fallback={<FileTypeIcon name={result.path} className="size-8" />}
      pageRef={pageRef}
    >
      {!near ? null : fromText ? (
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
