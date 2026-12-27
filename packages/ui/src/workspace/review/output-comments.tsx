'use client';

/**
 * Comments on a change's outputs, in the full-screen preview. "Comment" turns
 * on a mode where a click on a page, slide, sheet cell or line drops a
 * numbered pin; the rail at the right lists every draft (its place and an
 * editable note, removable), and "Send N comments as Ask for changes" sends
 * them as one reply with anchors (`replyToChangeRequest`, mode `changes`).
 *
 * An anchor is the place in the file's own terms (`PreviewAnchor`), never a
 * pixel. The pin's position is only where it is drawn on this screen: it
 * lives in the coordinates of the element that scrolls, so it moves with the
 * page, and it is not drawn once that element is gone (another file).
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ChatCircleIcon as ChatCircle, XIcon as X } from '@phosphor-icons/react';
import type { ChangeRequestReplyAnchor } from '@kortix/sdk';
import { useTranslations } from '../../i18n';
import { Button } from '../../primitives/button';
import Loading from '../../primitives/loading';
import { cn } from '../../internal/lib/utils';
import {
  anchorAt,
  isSheetTarget,
  readSheetAnchor,
  scrollParentOf,
  type PreviewAnchor,
} from '../../files/viewer/comment-anchor';

export interface OutputComment {
  id: string;
  path: string;
  anchor: PreviewAnchor;
  note: string;
  /** Where the pin is drawn: a point in `scroller`'s content. Null: no pin (the rail only). */
  pin: { scroller: HTMLElement; x: number; y: number } | null;
}

/** The API's limit of anchors in one reply. */
export const MAX_COMMENTS = 20;

/** The draft comments of one change, kept while its pane is open. */
export function useOutputComments() {
  const [comments, setComments] = useState<OutputComment[]>([]);
  const [focusId, setFocusId] = useState<string | null>(null);
  const seq = useRef(0);
  const add = useCallback((comment: Omit<OutputComment, 'id' | 'note'>) => {
    seq.current += 1;
    const id = `c${seq.current}`;
    // A reply carries at most 20 anchors: a 21st click drops nothing.
    setComments((list) => (list.length >= MAX_COMMENTS ? list : [...list, { ...comment, id, note: '' }]));
    setFocusId(id);
  }, []);
  const update = useCallback(
    (id: string, note: string) => setComments((list) => list.map((c) => (c.id === id ? { ...c, note } : c))),
    [],
  );
  const remove = useCallback((id: string) => setComments((list) => list.filter((c) => c.id !== id)), []);
  const clear = useCallback(() => setComments([]), []);
  /** Puts drafts back (a send that failed), ahead of any added since. */
  const restore = useCallback(
    (drafts: OutputComment[]) =>
      setComments((list) =>
        [...drafts, ...list.filter((c) => !drafts.some((d) => d.id === c.id))].slice(0, MAX_COMMENTS),
      ),
    [],
  );
  return { comments, add, update, remove, clear, restore, focusId, setFocusId };
}
export type OutputCommentsState = ReturnType<typeof useOutputComments>;

/**
 * The drafts as one reply's anchors: notes only (an empty draft is not sent),
 * at most 20, each note cut to the API's 500 characters.
 */
export function commentAnchors(comments: readonly OutputComment[]): ChangeRequestReplyAnchor[] {
  return comments
    .filter((c) => c.note.trim())
    .slice(0, MAX_COMMENTS)
    .map((c) => ({ path: c.path, ...c.anchor, note: c.note.trim().slice(0, 500) }));
}

/** The anchor as the rail reads it: "Page 3", "Slide 2", "Week 1, cell B4", "Line 8". */
export function anchorLabel(
  anchor: PreviewAnchor,
  t: (key: string, values?: Record<string, string | number>) => string,
): string {
  if (anchor.page) return t('page', { n: anchor.page });
  if (anchor.slide) return t('slide', { n: anchor.slide });
  if (anchor.cell && anchor.sheet) return t('sheetCell', { sheet: anchor.sheet, cell: anchor.cell });
  if (anchor.cell) return t('cell', { cell: anchor.cell });
  if (anchor.sheet) return anchor.sheet;
  if (anchor.line) return t('line', { n: anchor.line });
  return t('file');
}

const fileName = (path: string) => path.slice(path.lastIndexOf('/') + 1);

/**
 * While `active`, a click in `content` drops a comment at that place. The
 * viewer under it does not see the press (no text selection, no slide edit),
 * except a sheet grid, which must select the cell it then reads.
 */
export function useCommentClicks(
  content: HTMLElement | null,
  active: boolean,
  path: string,
  onPick: (comment: Omit<OutputComment, 'id' | 'note'>) => void,
) {
  const pickRef = useRef(onPick);
  useLayoutEffect(() => {
    pickRef.current = onPick;
  });
  useEffect(() => {
    if (!content || !active) return;
    const own = (target: EventTarget | null) =>
      target instanceof Element && Boolean(target.closest('[data-comment-pin]'));
    const onPress = (e: Event) => {
      if (own(e.target) || isSheetTarget(e.target as Element)) return;
      e.preventDefault();
      e.stopPropagation();
    };
    const onClick = (e: MouseEvent) => {
      if (own(e.target)) return;
      e.preventDefault();
      e.stopPropagation();
      const target = e.target as Element;
      const scroller = scrollParentOf(target, content);
      const rect = scroller.getBoundingClientRect();
      const pin = {
        scroller,
        x: e.clientX - rect.left + scroller.scrollLeft,
        y: e.clientY - rect.top + scroller.scrollTop,
      };
      if (isSheetTarget(target)) {
        void readSheetAnchor(content).then((anchor) => pickRef.current({ path, anchor, pin }));
      } else {
        pickRef.current({ path, anchor: anchorAt(target, e.clientY), pin });
      }
    };
    content.addEventListener('pointerdown', onPress, true);
    content.addEventListener('mousedown', onPress, true);
    content.addEventListener('click', onClick, true);
    return () => {
      content.removeEventListener('pointerdown', onPress, true);
      content.removeEventListener('mousedown', onPress, true);
      content.removeEventListener('click', onClick, true);
    };
  }, [content, active, path]);
}

/** The numbered pins of the open file, drawn over its content and kept on their place as it scrolls. */
export function CommentPins({
  content,
  comments,
  path,
  onFocus,
}: {
  content: HTMLElement | null;
  comments: OutputComment[];
  path: string;
  onFocus: (id: string) => void;
}) {
  const [, setTick] = useState(0);
  useLayoutEffect(() => {
    if (!content) return;
    let frame = 0;
    const redraw = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => setTick((n) => n + 1));
    };
    content.addEventListener('scroll', redraw, {
      capture: true,
      passive: true,
    });
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(redraw);
    observer?.observe(content);
    return () => {
      cancelAnimationFrame(frame);
      content.removeEventListener('scroll', redraw, { capture: true });
      observer?.disconnect();
    };
  }, [content]);
  if (!content) return null;
  const frame = content.getBoundingClientRect();
  return (
    <div aria-hidden className="pointer-events-none absolute inset-0 z-10 overflow-hidden">
      {comments.map((comment, index) => {
        if (comment.path !== path || !comment.pin || !comment.pin.scroller.isConnected) return null;
        const { scroller, x, y } = comment.pin;
        const box = scroller.getBoundingClientRect();
        const left = box.left - frame.left + x - scroller.scrollLeft;
        const top = box.top - frame.top + y - scroller.scrollTop;
        // Scrolled out of its scroller: not drawn over the toolbar or a neighbour.
        if (top < box.top - frame.top || top > box.bottom - frame.top) return null;
        return (
          <button
            key={comment.id}
            type="button"
            tabIndex={-1}
            data-comment-pin={index + 1}
            onClick={() => onFocus(comment.id)}
            style={{ left, top }}
            className="bg-foreground text-background pointer-events-auto absolute flex size-5 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full text-xs font-medium tabular-nums shadow-sm"
          >
            {index + 1}
          </button>
        );
      })}
    </div>
  );
}

/** The toolbar toggle that turns comment mode on and off. */
export function CommentModeButton({ active, onToggle }: { active: boolean; onToggle: () => void }) {
  const t = useTranslations('hardcodedUi.reviewV2.comments');
  return (
    <Button
      type="button"
      variant="secondary"
      aria-pressed={active}
      data-testid="comment-mode"
      onClick={onToggle}
      // The toolbar's size (Download's): one height and icon size across the row.
      // On: the mode is a state, so it takes the state hue until it is turned off.
      className={cn('gap-1.5 active:scale-[0.96]', active && 'bg-kortix-blue/15 text-kortix-blue hover:bg-kortix-blue/15')}
    >
      <ChatCircle className="size-3.5" />
      {t('mode')}
    </Button>
  );
}

/** The right rail: every draft comment of the change, then Send. */
export function CommentRail({
  state,
  onSend,
  sending,
  onShowFile,
}: {
  state: OutputCommentsState;
  onSend: () => void;
  sending: boolean;
  onShowFile: (path: string) => void;
}) {
  const t = useTranslations('hardcodedUi.reviewV2.comments');
  const { comments, update, remove, focusId, setFocusId } = state;
  const ready = comments.filter((c) => c.note.trim());
  const areas = useRef(new Map<string, HTMLTextAreaElement>());
  useEffect(() => {
    if (!focusId) return;
    areas.current.get(focusId)?.focus();
    setFocusId(null);
  }, [focusId, setFocusId]);
  const translate = (key: string, values?: Record<string, string | number>) => t(key as never, values as never);
  return (
    <aside
      data-testid="comment-rail"
      aria-label={t('title')}
      className="bg-background flex w-80 shrink-0 flex-col border-l"
    >
      <div className="flex h-11 shrink-0 items-center gap-2 border-b px-3">
        <h2 className="text-foreground text-sm font-medium">{t('title')}</h2>
        {comments.length > 0 ? (
          <span className="text-muted-foreground text-xs tabular-nums">{comments.length}</span>
        ) : null}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {comments.length === 0 ? (
          <p className="text-muted-foreground px-3 py-4 text-sm text-pretty">{t('hint')}</p>
        ) : (
          <ol className="divide-y">
            {comments.map((comment, index) => (
              <li key={comment.id} data-testid="comment-draft" className="space-y-1.5 px-3 py-3">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="bg-foreground text-background flex size-5 shrink-0 items-center justify-center rounded-full text-xs font-medium tabular-nums">
                    {index + 1}
                  </span>
                  <button
                    type="button"
                    onClick={() => onShowFile(comment.path)}
                    title={comment.path}
                    className="text-muted-foreground hover:text-foreground duration-fast min-w-0 flex-1 truncate text-left text-xs transition-colors"
                  >
                    {fileName(comment.path)} · {anchorLabel(comment.anchor, translate)}
                  </button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={t('remove')}
                    className="text-muted-foreground hover:text-foreground shrink-0"
                    onClick={() => remove(comment.id)}
                  >
                    <X className="size-3.5" />
                  </Button>
                </div>
                <textarea
                  ref={(el) => {
                    if (el) areas.current.set(comment.id, el);
                    else areas.current.delete(comment.id);
                  }}
                  value={comment.note}
                  rows={2}
                  maxLength={500}
                  aria-label={t('note', { n: index + 1 })}
                  placeholder={t('notePlaceholder')}
                  onChange={(e) => update(comment.id, e.target.value)}
                  onKeyDown={(e) => {
                    // Enter ends the note; Shift+Enter starts a new line.
                    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      e.currentTarget.blur();
                    }
                  }}
                  className="placeholder:text-muted-foreground focus-visible:bg-muted/40 duration-fast block w-full resize-none rounded-md bg-transparent px-1.5 py-1 text-sm transition-colors outline-none"
                />
              </li>
            ))}
          </ol>
        )}
      </div>
      {/* Progressive: Send appears once a draft has a note to send. */}
      {ready.length > 0 ? (
        <div className="shrink-0 border-t p-3">
          <Button
            type="button"
            className="w-full"
            size="sm"
            data-testid="comments-send"
            disabled={ready.length === 0 || sending}
            onClick={onSend}
          >
            {sending ? <Loading className="size-3.5 shrink-0" /> : null}
            {t('send', { count: ready.length })}
          </Button>
        </div>
      ) : null}
    </aside>
  );
}
