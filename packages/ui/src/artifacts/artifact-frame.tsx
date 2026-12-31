'use client';

import { forwardRef, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

/** A frame's inline style, as the pool applies it. */
type FrameStyle = Partial<CSSStyleDeclaration>;

import Loading from '../primitives/loading';
import {
  claimFrame,
  ensureFrame,
  frameStatus,
  getFrameElement,
  restyleFrame,
  useFrameStatus,
} from '../apps/app-preview-pool';
import { useOverPage } from '../files/viewer/over-page';
import { ARTIFACT_FRAME_ALLOW, ARTIFACT_IFRAME_SANDBOX } from './frame-policy';

/**
 * The frame's canvas: what shows where the page has not painted yet. Open, a
 * third-party page with no background of its own reads as a white page, as it
 * would in a browser tab, in both themes. As a card preview it is the app's
 * background: a preview that is still painting (on load, on a tab switch)
 * must not flash white in the dark theme.
 */
const ARTIFACT_CANVAS = 'bg-white';
const PREVIEW_CANVAS = 'bg-background';

/** A slide's canvas: what a deck page is laid out for (the presentations skill builds 1920 × 1080). */
export const SLIDE_STAGE = { width: 1920, height: 1080 } as const;

/**
 * The page at a fixed size, scaled to fit the slot and centered: a deck laid
 * out for 1920 × 1080 shows whole slides at any panel size, never a clipped
 * right edge. Null until the slot is measured.
 */
function stageStyle(slot: { width: number; height: number } | null, stage: { width: number; height: number }): FrameStyle | null {
  if (!slot || slot.width <= 0 || slot.height <= 0) return null;
  const scale = Math.min(slot.width / stage.width, slot.height / stage.height);
  const x = (slot.width - stage.width * scale) / 2;
  const y = (slot.height - stage.height * scale) / 2;
  return {
    position: 'absolute',
    left: '0',
    top: '0',
    width: `${stage.width}px`,
    height: `${stage.height}px`,
    transform: `translate(${x}px, ${y}px) scale(${scale})`,
    transformOrigin: '0 0',
  };
}

/**
 * An artifact page. The frame lives in the project's frame pool
 * (`@kortix/ui/apps`, shared with App previews): it loads once, in the
 * background or on first show, and moves between the gallery card and the
 * viewer without reloading. `frameKey` changes after a save, so an edit loads
 * the new page. The ref is the slot (the viewer's full screen target).
 */
export const ArtifactFrame = forwardRef<
  HTMLDivElement,
  {
    frameKey: string;
    src: string;
    title: string;
    className?: string;
    preview?: boolean;
    /** Lay the page out at this size and scale it to fit (a deck: `SLIDE_STAGE`). */
    stage?: { width: number; height: number };
    /** What the page learns of where it is shown: the app's origin by default; `no-referrer` on a public page. */
    referrerPolicy?: ReferrerPolicy;
    /** The page takes input but leaves the keyboard where it is (a review: its keys and note keep it). */
    keepFocus?: boolean;
  }
>(function ArtifactFrame({ frameKey, src, title, className, preview, stage, referrerPolicy, keepFocus: asked = false }, ref) {
  // In a window over the page the keyboard stays with the window: Escape closes it.
  const overPage = !!useOverPage();
  const keepFocus = asked || overPage;
  const [slot, setSlot] = useState<HTMLDivElement | null>(null);
  const interactive = !preview;
  const [inView, setInView] = useState(
    () => !preview || typeof IntersectionObserver === 'undefined' || frameStatus(frameKey) !== null,
  );
  const active = !preview || inView;
  useEffect(() => {
    if (active || !slot || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setInView(true);
          observer.disconnect();
        }
      },
      { rootMargin: '250px' },
    );
    observer.observe(slot);
    return () => observer.disconnect();
  }, [active, slot]);
  const status = useFrameStatus(frameKey);
  const [shownKey, setShownKey] = useState(frameKey);
  const shownStatus = useFrameStatus(shownKey);
  // Prepare saved revisions in the existing parking lot; keep the loaded page until ready.
  useLayoutEffect(() => {
    if (!active) return;
    ensureArtifactFrame(frameKey, src, title, referrerPolicy);
  }, [active, frameKey, src, title, referrerPolicy]);
  useLayoutEffect(() => {
    if (frameKey !== shownKey && (artifactOf(frameKey) !== artifactOf(shownKey) || shownStatus !== 'loaded' || status === 'loaded')) setShownKey(frameKey);
  }, [frameKey, shownKey, shownStatus, status]);
  const frameClass = stage
    ? `border-0 ${preview ? `pointer-events-none ${PREVIEW_CANVAS}` : ARTIFACT_CANVAS}`
    : `${className ?? ''} ${preview ? PREVIEW_CANVAS : ARTIFACT_CANVAS}`;
  const stageWidth = stage?.width;
  const stageHeight = stage?.height;
  const staged = !!stageWidth && !!stageHeight;
  const [slotSize, setSlotSize] = useState<{ width: number; height: number } | null>(null);
  useLayoutEffect(() => {
    if (!slot || !staged || typeof ResizeObserver === 'undefined') return;
    const measure = () => setSlotSize({ width: slot.clientWidth, height: slot.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(slot);
    return () => observer.disconnect();
  }, [slot, staged]);
  const placementStyle = useMemo<FrameStyle>(
    () => (stageWidth && stageHeight ? (stageStyle(slotSize, { width: stageWidth, height: stageHeight }) ?? { visibility: 'hidden' }) : {}),
    [slotSize, stageWidth, stageHeight],
  );
  // The claim reads the style of its moment; later sizes restyle it in place.
  const latestStyle = useRef(placementStyle);
  latestStyle.current = placementStyle;
  const placementStyleRef = () => latestStyle.current;
  // A resize restyles the claimed frame in place: claiming again would move focus.
  useLayoutEffect(() => {
    if (active && slot && stageWidth) restyleFrame(shownKey, slot, { className: frameClass, style: placementStyle, interactive });
  }, [active, slot, shownKey, frameClass, placementStyle, interactive, stageWidth]);

  useLayoutEffect(() => {
    if (!active || !slot) return;
    const release = claimFrame(shownKey, slot, {
      className: frameClass,
      style: placementStyleRef(),
      interactive,
    });
    // The viewer hands the keyboard to the page, so a deck's arrow keys work at once.
    const claimed = getFrameElement(shownKey);
    // A page that reloads under the person (a new version saved by someone else) keeps the
    // keyboard where it was: it takes it only if the page it replaces had it, and never from a
    // field the person types in.
    const page = artifactOf(shownKey);
    const previous = releasedFocus.get(page);
    releasedFocus.delete(page);
    const reload = !!previous && Date.now() - previous.at < RELOAD_MS;
    if (interactive && !keepFocus && (!reload || previous.focused) && !typingElsewhere())
      claimed?.focus({ preventScroll: true });
    return () => {
      const current = getFrameElement(shownKey);
      releasedFocus.set(page, {
        at: Date.now(),
        focused: current !== null && current.ownerDocument.activeElement === current,
      });
      release();
    };
    // The URL is read once per key: a refetch must not reload the page.
  }, [active, shownKey, slot, interactive, frameClass, keepFocus]);

  return (
    <div
      ref={(node) => {
        setSlot(node);
        if (typeof ref === 'function') ref(node);
        else if (ref) ref.current = node;
      }}
      className={stage ? 'absolute inset-0 overflow-hidden' : 'absolute inset-0'}
    >
      {(shownStatus === null || shownStatus === 'loading') && !preview ? (
        <div className="bg-background pointer-events-none absolute inset-0 z-10 grid place-items-center">
          <Loading className="size-4" />
        </div>
      ) : null}
    </div>
  );
});

/** A frame claimed this soon after the same artifact's frame left is a reload in place. */
const RELOAD_MS = 15_000;
// One browser tab: whether each artifact's last released frame had the keyboard.
const releasedFocus = new Map<string, { at: number; focused: boolean }>();
/** `artifact:<id>` of a frame key (`artifact:<id>:<version>`). */
const artifactOf = (frameKey: string) => frameKey.split(':').slice(0, 2).join(':');

/** The keyboard is in a text field or an editor of this document. */
function typingElsewhere(): boolean {
  const active = typeof document === 'undefined' ? null : document.activeElement;
  return (
    active instanceof HTMLElement &&
    (active.isContentEditable || active.matches('input, textarea, select'))
  );
}

/** Create (and park) the pooled frame for an artifact page; a no-op when it exists. */
export function ensureArtifactFrame(
  key: string,
  src: string,
  title: string,
  referrerPolicy: ReferrerPolicy = 'strict-origin',
): void {
  ensureFrame(key, src, {
    title,
    sandbox: ARTIFACT_IFRAME_SANDBOX,
    allow: ARTIFACT_FRAME_ALLOW,
    testid: 'artifact-frame',
    // The page sees this app's origin, never the path with project ids.
    referrerPolicy,
  });
}
