'use client';

import { attachmentMime } from '../../internal/lib/attachment-mime';
import { AttachmentPreview } from './attachment-preview';
import { isTextPreview } from './text-preview';
import { getFileCategory } from '../../files/viewer/preview-policy';
import { errorToast } from '../../primitives/toast';
import {
  fetchAttachmentPart,
  fetchSessionAttachment,
  isAttachmentPartRef,
  isSessionAttachmentRef,
} from '@kortix/sdk';
import { useTranslations } from '../../i18n';
import { utf8Bytes, type PastedContent } from '@kortix/shared';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { PencilSimpleIcon } from '@phosphor-icons/react';
import { CopyButton } from '../../markdown/copy-button';
import { Button } from '../../primitives/button';
import { Callout } from '../../primitives/callout';
import Hint from '../../primitives/hint';
import { InlineMeta } from '../../primitives/inline-meta';
import { MediaViewer, type MediaSource, type MediaViewerItem } from '../media/media-viewer';
import { isLocalSandboxFilePath, useSandboxImageSrc } from '../media/sandbox-image';
import { cn } from '../../lib/utils';
import { readOwnedAttachmentPart } from '../../files/runtime/session-file-source';
import { useFilePreview } from '../../internal/stores/file-preview-store';
import { useKortixComputerStore } from '../../internal/stores/kortix-computer-store';
import {
  AttachmentTile,
  TILE_INTERACTIVE,
  TILE_SURFACE,
  isPreviewableImage,
  pastedTextName,
} from '../composer/attachment-tile';
import {
  releaseSentAttachmentPreview,
  sentAttachmentPreview,
} from '../composer/sent-attachment-previews';
import type { MentionSegment } from '../thread/mention-segments';
import { splitAtQuoteMarkers } from '../thread/message-parsing';
import { RowToolbar } from './message-row';
import { MessageTimeLabel } from './message-time-label';

/**
 * Exported so `optimistic-turn.tsx` imports these instead of keeping its own
 * copy. It used to keep one, "matching this file" by comment only — the two
 * drifted on background shade once already (fixed), then drifted again on
 * padding/radius (`px-3 py-2.5 rounded-xl` vs `px-4.5 py-3.5 rounded-2xl`),
 * which is a visible bubble-size jump the instant a sent message's optimistic
 * turn hands over to the real server turn. A shared constant makes that
 * handover a no-op instead of a maintenance promise.
 */
export const BUBBLE_TEXT = cn(
  'text-[0.9rem] leading-[22px] font-medium',
  'wrap-break-word whitespace-pre-wrap select-text',
);

// `muted`, the well surface, in both modes. Light mode used to borrow
// `sidebar`, which most palettes set equal to the canvas (`pure-light` and
// every generated light theme), so the bubble vanished into the page.
export const BUBBLE_SURFACE = cn(
  'bg-muted text-foreground flex max-w-full flex-col px-3.5 py-2.5 select-none rounded-xl',
);

export interface NormalizedAttachment {
  key: string;
  /** The attachment identity of a file this tab sent — see `sent-attachment-previews.ts`. */
  id?: string;
  filename: string;
  mime?: string;
  src?: string;
  path?: string;
  /** A `<pasted_content>` block: drawn as a text tile that opens its full text. */
  pasted?: PastedContent;
}

/** The tile of one paste. Keyed by the paste id, so the optimistic and sent turns draw the same tile. */
export function pastedAttachment(paste: PastedContent): NormalizedAttachment {
  return { key: `pasted:${paste.id}`, filename: 'Pasted text', pasted: paste };
}

/**
 * Attachments shown before the grid collapses into a `+N` tile.
 *
 * Whole rows of four, because the cap exists to bound HEIGHT and a cap that
 * leaves a half-filled tail trades one ragged shape for another.
 */
const ATTACHMENT_TILE_CAP = 8;
export { ATTACHMENT_TILE_CAP };

export interface AttachmentGridPlan {
  visible: NormalizedAttachment[];
  hidden: number;
}

/**
 * How much of the attachment block to show.
 *
 * That is the whole decision. Images and files are the SAME square tile, so
 * there is no kind to branch on, no order to group, and no per-kind cap — the
 * grid lays attachments out exactly as the user attached them.
 */
export function planAttachmentGrid(
  attachments: NormalizedAttachment[],
  expanded: boolean,
): AttachmentGridPlan {
  if (expanded || attachments.length <= ATTACHMENT_TILE_CAP) {
    return { visible: attachments, hidden: 0 };
  }
  return {
    visible: attachments.slice(0, ATTACHMENT_TILE_CAP),
    hidden: attachments.length - ATTACHMENT_TILE_CAP,
  };
}

/** A picture tile: a previewable image with a delivered source or a sent identity. */
export const isImageAttachment = (file: NormalizedAttachment) =>
  isPreviewableImage(file.filename, file.mime) && Boolean(file.src || file.id);

// `AttachmentTile` (name top-left, extension badge bottom-left, or the picture
// itself) lives in `../composer/attachment-tile` — shared with the composer's preview so
// the two can never drift apart. See that module for why.

/**
 * The address of a picture attachment.
 *
 * Source order: the picture the composer showed (a file this tab sent, from
 * the first frame), then the delivered source. The delivered source loads
 * offscreen, and the picture swaps to it only after `img.decode()` resolves, so it
 * never passes through a spinner. With neither (a reload, bytes still loading)
 * it is null until they decode.
 */
function useAttachmentPicture(file: NormalizedAttachment): string | null {
  // Read at mount: the cache revokes this URL once the delivered source decodes.
  const [sentPreview] = useState(() => sentAttachmentPreview(file.id));
  const { resolvedSrc } = useSandboxImageSrc(file.src ?? '');
  // With no sent picture on screen, bytes the browser already holds show on the first frame. A
  // sent picture stays until the delivered source decodes. HEIC may not decode here, so it waits.
  const decodedSrc = useDecodedImageSrc(resolvedSrc, !sentPreview && !isHeicImage(file));

  useEffect(() => {
    if (decodedSrc && file.id) releaseSentAttachmentPreview(file.id);
  }, [decodedSrc, file.id]);

  return decodedSrc ?? sentPreview ?? null;
}

/** Opens a message's pictures and videos full screen at one of them. `src` is the picture its tile shows. */
type OpenMedia = (key: string, src?: string) => void;

/** A picture attachment's tile. With no picture yet it is the named tile, and swaps once when the bytes decode. */
export function AttachmentImage({ file, onOpenMedia }: { file: NormalizedAttachment; onOpenMedia: OpenMedia }) {
  const src = useAttachmentPicture(file);
  return (
    <AttachmentTile
      filename={file.filename}
      mime={file.mime}
      imageSrc={src}
      onOpen={src ? () => onOpenMedia(file.key, src) : undefined}
    />
  );
}

function PictureSource({ file, children }: { file: NormalizedAttachment; children: (source: MediaSource) => ReactNode }) {
  return children({ src: useAttachmentPicture(file) });
}

/** A video or an SVG: its stored bytes under an object URL, typed by its name so the browser draws it. */
function BytesSource({ file, children }: { file: NormalizedAttachment; children: (source: MediaSource) => ReactNode }) {
  const { load } = useAttachmentFile(file);
  const [source, setSource] = useState<MediaSource>({ src: null });
  const type = attachmentMime(file.mime === 'application/octet-stream' ? undefined : file.mime, file.filename);
  useEffect(() => {
    let cancelled = false;
    let url: string | undefined;
    load().then(
      (bytes) => {
        if (cancelled) return;
        url = URL.createObjectURL(new Blob([bytes], { type }));
        setSource({ src: url });
      },
      () => {
        if (!cancelled) setSource({ src: null, failed: true });
      },
    );
    return () => {
      cancelled = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [load, type]);
  return children(source);
}

/** A video on the session's computer (an agent's chat keeps a sent file there): its bytes, read by path. */
function PathSource({ file, children }: { file: NormalizedAttachment; children: (source: MediaSource) => ReactNode }) {
  const { resolvedSrc, isLoading } = useSandboxImageSrc(file.src ?? '');
  return children({ src: resolvedSrc, failed: !resolvedSrc && !isLoading });
}

const hasStoredBytes = (file: NormalizedAttachment) =>
  isSessionAttachmentRef(file.src) || isAttachmentPartRef(file.src) || Boolean(sentAttachmentPreview(file.id));

/** What the viewer draws an attachment as, or null for a file it does not show. */
function attachmentMedia(file: NormalizedAttachment): 'image' | 'video' | null {
  if (file.pasted) return null;
  if (isImageAttachment(file)) return 'image';
  if (!hasStoredBytes(file) && !isLocalSandboxFilePath(file.src ?? '')) return null;
  const category = getFileCategory(file.filename, file.mime);
  return category === 'image' || category === 'video' ? category : null;
}

type ViewerHandoff = { names: string; openKey: string; opened: { key: string; src?: string } | null };
/**
 * One sent message is drawn by up to three elements in turn (the page's stand-in,
 * the chat's stand-in, the stored message). The viewer open on one goes on over the
 * next: an element that unmounts hands it to a mounted one with the same files, or
 * leaves it for one that mounts within `HANDOFF_MS`.
 */
const HANDOFF_MS = 500;
let handoff: ViewerHandoff | null = null;
const viewerTakers = new Set<(left: ViewerHandoff) => boolean>();

/** One message's pictures and videos, in the order they were attached. `viewer` mounts beside the strip. */
export function useAttachmentMedia(files: readonly NormalizedAttachment[]): { openMedia: OpenMedia; viewer: ReactNode } {
  // By place, not by the file's own key: that key changes when a sent message is stored.
  const names = files.map((file) => file.filename).join('\n');
  const [resumed, setResumed] = useState(false);
  const [opened, setOpened] = useState<{ key: string; src?: string } | null>(null);
  const [openKey, setOpenKey] = useState<string | null>(null);
  const placeOf = (key: string) => String(files.findIndex((file) => file.key === key));
  const openMedia: OpenMedia = (key, src) => {
    setOpened({ key: placeOf(key), src });
    setOpenKey(placeOf(key));
    setResumed(false);
  };
  const openNow = useRef<ViewerHandoff | null>(null);
  const namesNow = useRef(names);
  useLayoutEffect(() => {
    namesNow.current = names;
    openNow.current = openKey === null ? null : { names, openKey, opened };
  }, [names, openKey, opened]);
  useLayoutEffect(() => {
    const take = (left: ViewerHandoff) => {
      if (!left.names || left.names !== namesNow.current) return false;
      setOpened(left.opened);
      setOpenKey(left.openKey);
      setResumed(true);
      return true;
    };
    if (handoff && take(handoff)) handoff = null;
    viewerTakers.add(take);
    return () => {
      viewerTakers.delete(take);
      const left = openNow.current;
      if (!left || [...viewerTakers].reverse().some((other) => other(left))) return;
      handoff = left;
      setTimeout(() => {
        if (handoff === left) handoff = null;
      }, HANDOFF_MS);
    };
  }, []);
  const items = files.flatMap((file, place): MediaViewerItem[] => {
    const kind = attachmentMedia(file);
    if (!kind) return [];
    const Source = isImageAttachment(file) ? PictureSource : hasStoredBytes(file) ? BytesSource : PathSource;
    return [
      {
        key: String(place),
        name: file.filename,
        kind,
        // The pressed tile's own picture is loaded, so it opens with no wait.
        source:
          opened?.key === String(place) && opened.src
            ? { src: opened.src }
            : (draw) => <Source file={file}>{draw}</Source>,
      },
    ];
  });
  return { openMedia, viewer: <MediaViewer items={items} openKey={openKey} onOpenKeyChange={setOpenKey} resumed={resumed} /> };
}

/** Bytes the browser already holds: an inline part or a local object URL. */
const IN_BROWSER_SOURCE = /^(data|blob):/i;

const isHeicImage = (file: NormalizedAttachment) =>
  /^image\/hei[cf]\b/i.test(file.mime ?? '') || /\.hei[cf]$/i.test(file.filename);

/**
 * `src` once it can show without a visible swap. With `showBytesNow`, a `data:` or `blob:`
 * source shows on the first frame. Any other source decodes offscreen first; until then the
 * last decoded source, or null.
 */
function useDecodedImageSrc(src: string | null, showBytesNow: boolean): string | null {
  const [decoded, setDecoded] = useState<string | null>(null);
  const now = showBytesNow && !!src && IN_BROWSER_SOURCE.test(src);
  useEffect(() => {
    if (!src || now) return;
    let cancelled = false;
    const image = new Image();
    image.src = src;
    image.decode().then(
      () => {
        if (!cancelled) setDecoded(src);
      },
      // Undecodable here (a HEIC echo, a broken file): keep what is on screen.
      () => { },
    );
    return () => {
      cancelled = true;
    };
  }, [src, now]);
  return now ? src : decoded;
}

/**
 * What the user handed over with the message.
 *
 * One grid, four columns, right-aligned, in the order the user attached things.
 * This replaced a rows-or-tiles switch whose "a file pulls images back to rows"
 * branch turned a 15-attachment message into 15 filename-width rows stacked
 * against the right edge — roughly 700px of staircase.
 */
/**
 * Shared attachment strip — used by the real user turn and the optimistic turn
 * so the shell → chat crossfade never swaps card chrome for tile chrome.
 */
/**
 * A failed send, the one attachment state the strip says out loud.
 *
 * Upload progress lives on the composer tile only. A sent message is a
 * finished object from its first frame, so the strip has no uploading state.
 */
export interface AttachmentUploadStatus {
  state: 'failed';
  /** Why it failed, shown verbatim. */
  message?: string;
  /** Sends the message again. Present when the host kept a failed send on screen. */
  onRetry?: () => void;
}

/** An attachment's stored bytes, and saving them to the computer. */
function useAttachmentFile(file: NormalizedAttachment) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const { owner } = useFilePreview();
  const { src, id } = file;
  const load = useMemo(
    () => async () => {
      if (src && isSessionAttachmentRef(src)) return fetchSessionAttachment(src);
      if (src && isAttachmentPartRef(src)) return owner ? readOwnedAttachmentPart(owner, src) : fetchAttachmentPart(src);
      const url = sentAttachmentPreview(id);
      if (!url) throw new Error('Attachment is unavailable');
      const response = await fetch(url);
      if (!response.ok) throw new Error('Could not load attachment');
      return response.blob();
    },
    [src, id, owner],
  );
  const [downloading, setDownloading] = useState(false);
  const download = async () => {
    if (downloading) return;
    setDownloading(true);
    let objectUrl: string | null = null;
    let revokeScheduled = false;
    try {
      const remote = isSessionAttachmentRef(src) || isAttachmentPartRef(src);
      if (remote) objectUrl = URL.createObjectURL(await load());
      const url = objectUrl ?? sentAttachmentPreview(id);
      if (!url) return;
      const link = document.createElement('a');
      link.href = url;
      link.download = file.filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      if (objectUrl) {
        const toRevoke = objectUrl;
        revokeScheduled = true;
        setTimeout(() => URL.revokeObjectURL(toRevoke), 30_000);
      }
    } catch (error) {
      if (objectUrl && !revokeScheduled) URL.revokeObjectURL(objectUrl);
      errorToast(error instanceof Error ? error.message : tI18nComplete('text7f755292bf51'));
    } finally {
      setDownloading(false);
    }
  };
  return { load, download, downloading };
}

function StoredAttachmentFile({ file, onOpenMedia }: { file: NormalizedAttachment; onOpenMedia: OpenMedia }) {
  const { load, download, downloading } = useAttachmentFile(file);
  const [previewOpen, setPreviewOpen] = useState(false);
  const open = () => {
    if (attachmentMedia(file)) onOpenMedia(file.key);
    else if (isTextPreview(file.filename, file.mime)) setPreviewOpen(true);
    else void download();
  };
  return (
    <div aria-busy={downloading}>
      <AttachmentTile
        filename={file.filename}
        mime={file.mime}
        className={downloading ? 'cursor-wait' : undefined}
        onOpen={open}
      />
      {previewOpen && (
        <AttachmentPreview
          name={file.filename}
          mime={file.mime ?? ''}
          load={load}
          onClose={() => setPreviewOpen(false)}
        />
      )}
    </div>
  );
}

export function MessageAttachments({
  attachments,
  status,
  onOpenPastedContent,
}: {
  attachments: NormalizedAttachment[];
  /** A failed send — see {@link AttachmentUploadStatus}. */
  status?: AttachmentUploadStatus;
  /** Opens a paste's full text. Absent (no side panel), a paste tile is inert. */
  onOpenPastedContent?: (id: string, text: string) => void;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const tComposerAttachments = useTranslations('hardcodedUi.composerAttachments');
  const openFileInComputer = useKortixComputerStore((s) => s.openFileInComputer);
  const { embedded, openPreview } = useFilePreview();
  const [expanded, setExpanded] = useState(false);

  const { visible, hidden } = planAttachmentGrid(attachments, expanded);
  const { openMedia, viewer } = useAttachmentMedia(attachments);

  // A sent message never shows upload chrome: no spinner, no progress, no
  // status text. A failed send is the one state a tile cannot show, so only it
  // gets a line: "Couldn't send", then the reason when one is known. A kept
  // send with no files (a text-only send delivered detached) gets the line too.
  const failed = status?.state === 'failed' ? status : null;
  if (visible.length === 0 && !failed) return null;

  return (
    <div className="flex flex-col items-end gap-1.5">
      {viewer}
      {visible.length > 0 && (
        <ul className="flex max-w-md flex-wrap justify-end gap-2">
          {visible.map((file, index) => {
            // The LAST visible tile carries the overflow count over its own
            // contents, so the grid never shows a blank slot — the count is an
            // overlay, not a placeholder. It opens the rest instead of the file, so
            // it is a plain button: nesting one inside the preview trigger would be
            // two buttons deep and invalid.
            if (hidden > 0 && index === visible.length - 1) {
              return (
                <li key={file.key} className="contents">
                  <button
                    type="button"
                    aria-expanded={false}
                    onClick={(e) => {
                      e.stopPropagation();
                      setExpanded(true);
                    }}
                    aria-label={tI18nComplete('textf9c98eec768a', {
                      value0: hidden,
                      value1: hidden === 1 ? '' : 's',
                    })}
                    className={cn(
                      TILE_SURFACE,
                      TILE_INTERACTIVE,
                      'text-muted-foreground flex items-center justify-center text-sm font-medium',
                    )}
                  >
                    +{hidden}
                  </button>
                </li>
              );
            }

            const { pasted } = file;
            if (pasted) {
              return (
                <li key={file.key} className="contents">
                  <AttachmentTile
                    filename={file.filename}
                    pastedName={pastedTextName(pasted.id)}
                    bytes={utf8Bytes(pasted.text)}
                    onOpen={
                      onOpenPastedContent
                        ? () => onOpenPastedContent(pasted.id, pasted.text)
                        : undefined
                    }
                  />
                </li>
              );
            }

            if (isImageAttachment(file)) {
              return (
                <li key={file.key} className="contents">
                  <AttachmentImage file={file} onOpenMedia={openMedia} />
                </li>
              );
            }

            if (hasStoredBytes(file)) {
              return <li key={file.key} className="contents"><StoredAttachmentFile file={file} onOpenMedia={openMedia} /></li>;
            }
            const path = file.path;
            return (
              <li key={file.key} className="contents">
                <AttachmentTile
                  filename={file.filename}
                  mime={file.mime}
                  onOpen={attachmentMedia(file) ? () => openMedia(file.key) : path ? () => (embedded ? openPreview(path) : openFileInComputer(path)) : undefined}
                />
              </li>
            );
          })}
        </ul>
      )}
      {failed && (
        // Right-aligned under the strip, on the same rail as the tiles. Muted
        // text, not a status card: the WORDS carry the failure, so it needs no
        // colour the palette does not have.
        <p
          className="text-muted-foreground max-w-md text-right text-xs leading-tight"
          role="alert"
        >
          {tComposerAttachments('couldNotSend')}
          {failed.message && <span className="block">{failed.message}</span>}
        </p>
      )}
      {failed?.onRetry && (
        <Button type="button" variant="ghost" onClick={failed.onRetry}>
          {tI18nComplete('text942087cc2d41')}
        </Button>
      )}
    </div>
  );
}

// ============================================================================
// Inline reply quotes
// ============================================================================

/**
 * Key each mention segment by its character offset in the text — stable
 * across renders, unlike an array index.
 */
export function keyMentionSegments(segs: MentionSegment[]) {
  const keyed: Array<MentionSegment & { key: string }> = [];
  let offset = 0;
  for (const seg of segs) {
    keyed.push({ ...seg, key: `${offset}-${seg.type ?? 'text'}` });
    offset += seg.text.length;
  }
  return keyed;
}

/** One piece of a message body split at its quote markers. */
export type QuotedBodyPiece = ReturnType<typeof splitAtQuoteMarkers>[number];

/**
 * A message body with its `<reply_context>` quotes drawn where they were
 * written — quote, reply, quote, reply — instead of one quote pinned
 * above the text.
 *
 * Shared by the sent bubble and `OptimisticTurn`, so the optimistic → echo
 * swap draws the same markup and cannot jump. `renderText` draws one text run
 * (mention chips included); this component owns only the order, the quote
 * treatment and the spacing.
 *
 * A quote is a rule, not a card. A filled, bordered banner sitting on the
 * already-filled bubble made two nested surfaces, and the louder one was the
 * quote rather than the message the reader came for. `line-clamp-2` wraps to a
 * second line and ends cleanly, and the full text stays in the DOM to copy.
 *
 * `gap-2` is the old quote's `mb-2`, moved to the parent so every gap has one
 * owner: quote → reply, reply → quote and quote → quote are all the same step.
 * `BUBBLE_TEXT` sits on each text run, not on the column: a quote inside the
 * `font-medium whitespace-pre-wrap` run would inherit both.
 */
export function QuotedMessageBody({
  pieces,
  renderText,
}: {
  pieces: readonly QuotedBodyPiece[];
  renderText: (text: string) => React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-2">
      {pieces.map((piece, position) => {
        if (piece.kind === 'quote') {
          return (
            <Callout key={`quote-${piece.index}`} variant="secondary" role={undefined} className="pl-2.5">
              <blockquote className="text-muted-foreground line-clamp-2 text-sm leading-5">{piece.text}</blockquote>
            </Callout>
          );
        }
        // Two text runs are never adjacent — a quote always separates them —
        // so "the run after quote N" is a unique, content-stable key.
        const previous = pieces[position - 1];
        const after = previous?.kind === 'quote' ? previous.index : 'start';
        return (
          <div key={`text-after-${after}`} className={BUBBLE_TEXT}>
            {renderText(piece.text)}
          </div>
        );
      })}
    </div>
  );
}

// ============================================================================
// User message meta — when it was sent, what you can do
// ============================================================================

/**
 * The line under a user bubble: when it was sent and what you can do to it —
 * one row, right-aligned against the same rail as the bubble.
 *
 * ONE row, deliberately, and the whole row reveals on hover. The transcript is
 * the message thread — a timestamp on every turn, permanently, is chrome
 * competing with the conversation. Putting it on the same reveal as the
 * actions keeps the quiet reading intact and puts the "when" exactly where a
 * reader already goes to act on a message.
 *
 * The reveal is `opacity`, never mount/unmount, so the row occupies its height
 * either way and hovering a turn never reflows the thread.
 *
 * `focus-within` matches the assistant turn's action bar: anything that only
 * appears on hover is unreachable by keyboard otherwise. The timestamp is a
 * `<time datetime=…>` element, so its machine-readable value stays in the
 * accessibility tree regardless of the visual reveal.
 *
 * Shared with `OptimisticTurn` so the pending turn and the server turn cannot
 * drift — the same reason `MessageAttachments` is shared.
 */
export function UserMessageActions({
  timestamp,
  copyText,
  messageId,
  rewindPromptText,
  onRewind,
  rewindDisabled,
  deliveryStatus,
  toolbar = false,
  lead,
  trail,
}: {
  /** In a row's toolbar: the host's actions before the row's own (the quick reactions). */
  lead?: React.ReactNode;
  /** In a row's toolbar: the host's actions after the row's own (copy the thread's link, More). */
  trail?: React.ReactNode;
  /**
   * A message row (`TranscriptRowsContext`): the row's header shows the time,
   * so the buttons float in its toolbar and only the delivery status stays in
   * the flow.
   */
  toolbar?: boolean;
  /** Epoch milliseconds, or `null` when the backend never stamped one. */
  timestamp: number | null;
  /** Omitted when there is nothing to copy — the row then carries meta alone
   *  rather than disappearing, so an attachment-only message keeps its time. */
  copyText?: string;
  messageId?: string;
  rewindPromptText?: string;
  onRewind?: (messageId: string, text: string) => void;
  rewindDisabled?: boolean;
  /**
   * ALWAYS visible, at the row's right edge — a queued prompt's delivery
   * progress (`QueuedPromptProgress`) or its failure and recovery actions
   * (`QueuedPromptFailure`).
   */
  deliveryStatus?: React.ReactNode;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  // Copy stays available while the agent is busy / rewind is locked.
  // Only edit-from-here is gated — hiding the whole bar was wrong.
  const canRewind = Boolean(onRewind && messageId && !rewindDisabled);
  const hasMeta = timestamp !== null;

  // Nothing to say and nothing to do — don't leave an empty row behind.
  if (!hasMeta && !copyText && !deliveryStatus && !lead && !trail) return null;

  const buttons = copyText ? (
    <div className="flex shrink-0 items-center gap-0.5">
      {canRewind && (
        <Hint label={tI18nComplete.raw('textc72e5d059e24')} side="top" align="center">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            // 24px visible, 40px target — grown with a pseudo-element so the
            // dense action row keeps its rhythm.
            className={toolbar ? undefined : 'hit-area-2'}
            aria-label={tI18nComplete.raw('text673d6a594efa')}
            onClick={() => onRewind?.(messageId as string, rewindPromptText ?? '')}
          >
            <PencilSimpleIcon weight="regular" className="text-foreground size-4" />
          </Button>
        </Hint>
      )}

      <CopyButton
        code={copyText}
        size={toolbar ? 'md' : 'sm'}
        // In a row's toolbar every glyph is 16px, the channel row's too.
        className={toolbar ? 'focus-visible:ring-ring focus-visible:ring-2' : undefined}
        hintSide="top"
        label={tI18nComplete.raw('texte21f935f11d7')}
      />
    </div>
  ) : null;

  if (toolbar) {
    return (
      <>
        {deliveryStatus}
        {buttons || lead || trail ? (
          <RowToolbar>
            {lead}
            {buttons}
            {trail}
          </RowToolbar>
        ) : null}
      </>
    );
  }

  return (
    // The fade sits on the ROW, so the timestamp and the buttons reveal
    // together as one object rather than a label with controls growing out of
    // it. `opacity`, never mounting: the row holds its height whether or not
    // the pointer is over the turn, so nothing in the transcript reflows.
    // The status word (when there is one) sits OUTSIDE the fade: it is the
    // one thing on this row a user must not have to hover to learn. It is the
    // LAST child, pinned to the right edge: the faded group still takes its
    // width, and the server stamp lands while a prompt is still `delivering`,
    // so a status to its left slid 56px for a frame before it vanished.
    <div className="flex w-full items-center justify-end gap-2">
      <div
        className={cn(
          'flex items-center gap-2 transition-opacity duration-normal',
          // `max-md:opacity-100` — the reveal is a DESKTOP affordance only.
          //
          // A touch screen has no hover, so under 768px this row would sit
          // at zero opacity for the whole session: the timestamp, Copy and
          // Edit-from-here all present, all invisible, all unreachable.
          // Worse than absent, because the row still holds its height.
          //
          // Touch browsers also emulate `:hover` on tap and leave it stuck
          // on the last-tapped element until you tap elsewhere — so the
          // pre-fix behavior was not "never shows", it was "one arbitrary
          // turn's actions stay lit while every other turn's stay hidden".
          //
          // Appended rather than folded into the desktop classes on
          // purpose: the only utility it truly conflicts with is the bare
          // `opacity-0`, and a variant always sorts after its bare
          // counterpart. The two `opacity-100` variants it sits beside
          // agree with it, so no ordering assumption is being made and the
          // desktop string is unchanged.
          'opacity-0 group-hover/turn:opacity-100 focus-within:opacity-100 max-md:opacity-100',
        )}
      >
        {/* `InlineMeta` owns the `·` separator and drops absent children, so a
          message with no stamp never renders a leading bullet. Skipped
          entirely when there is no meta at all — the optimistic turn would
          otherwise carry an empty node the real turn does not. */}
        {hasMeta && (
          <InlineMeta>
            {timestamp !== null && <MessageTimeLabel timestamp={timestamp} />}
          </InlineMeta>
        )}
        {buttons}
      </div>
      {deliveryStatus}
    </div>
  );
}
