'use client';

import { cn } from '@kortix/ui';
import { KortixLogo } from '@kortix/ui/kortix-logo';
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';

import type { Part, Parts, Scene } from '@/features/marketing/stories/engine/scroll-story';
import type { StoryTheme } from '@/features/marketing/stories/scroll-story';

import { ease, interp, rise, span } from '../../engine/time';

/** Builds a story's scene on the film's stage: the same factory the scroll page calls. */
export type MakeScene = (part: Part, parts: Parts, onTheme: (theme: StoryTheme) => void) => Scene;

/**
 * A scroll story's scene, driven by the film clock instead of the scroll. The
 * scene draws the whole picture from story time `t` alone
 * (`features/marketing/stories/engine/scroll-story.ts`), so a film frame is
 * the page at that scroll position: the same art, the same light.
 *
 * `art` is what the story renders inside its stage (canvases and props, with
 * their `data-part` names). The words on top (`children`) take the theme the
 * scene asks for, as the story's own captions do: dark tokens at night, light
 * ones by day.
 */
export function StoryScene({
  make,
  t,
  art,
  stageClass,
  dim = 0,
  captionTop,
  children,
}: {
  make: MakeScene;
  t: number;
  art: ReactNode;
  stageClass?: string;
  /** 0 to 1: the stage fades toward the film's black, for a dip across a cut. */
  dim?: number;
  /** Where the captions start, in px from the top: a scene that fits its art above the captions measures it. */
  captionTop: number;
  children?: ReactNode;
}) {
  const root = useRef<HTMLDivElement>(null);
  const scene = useRef<{ scene: Scene; W: number; H: number; DPR: number } | null>(null);
  const last = useRef(t);
  const [theme, setTheme] = useState<StoryTheme>('dark');

  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    const part: Part = <T extends Element = HTMLElement>(name: string) => {
      const found = el.querySelector<T>(`[data-part="${name}"]`);
      if (!found) throw new Error(`story film: missing part ${name}`);
      return found;
    };
    const parts: Parts = <T extends Element = HTMLElement>(name: string) => [
      ...el.querySelectorAll<T>(`[data-part="${name}"]`),
    ];
    const made = make(part, parts, setTheme);
    // The renderer sets the device scale (2 on a 540 × 675 stage = 1080 × 1350); canvases match it.
    const DPR = Math.min(window.devicePixelRatio || 1, 3);
    const W = el.clientWidth;
    const H = el.clientHeight;
    made.resize?.(W, H, DPR);
    scene.current = { scene: made, W, H, DPR };
    // A scene's canvas text measures with the web font: draw again once it is in.
    let live = true;
    void document.fonts.ready.then(() => {
      if (live) made.draw({ t: last.current, raw: last.current, W, H, DPR, reduced: false });
    });
    return () => {
      live = false;
      made.destroy?.();
      scene.current = null;
    };
  }, [make]);

  useLayoutEffect(() => {
    last.current = t;
    const s = scene.current;
    if (!s) return;
    s.scene.draw({ t, raw: t, W: s.W, H: s.H, DPR: s.DPR, reduced: false });
  });

  return (
    <div
      className={cn('absolute inset-0', theme === 'dark' && 'dark')}
      data-theme-preview={theme === 'light' ? 'pure-light' : undefined}
    >
      <div
        ref={root}
        data-part="stage"
        className={cn('bg-background absolute inset-0 overflow-hidden', stageClass)}
        style={{ opacity: 1 - dim }}
      >
        {art}
        {/* The scene writes its status line here: the clock, the battery, the month, the copies. */}
        <span
          data-part="status"
          aria-hidden
          className="text-muted-foreground absolute top-6 left-6 text-base whitespace-nowrap tabular-nums"
        />
        {/* A scene that fits its art above the captions reads their top from these. */}
        <i data-part="caption" aria-hidden className="absolute inset-x-0 block" style={{ top: captionTop }} />
      </div>
      {children}
    </div>
  );
}

/**
 * One caption: the line, and the sentence under it, in the story's own
 * caption style, larger for a feed. `accent` names the words set in the one
 * accent: the agent, which the art draws in the same blue.
 */
export function Caption({
  f,
  from,
  to,
  line,
  sub,
  accent,
  bottom,
}: {
  f: number;
  from: number;
  to: number;
  line: string;
  sub?: string;
  accent?: string;
  bottom: number;
}) {
  if (f < from - 2 || f > to + 16) return null;
  const at = accent ? line.indexOf(accent) : -1;
  return (
    <div
      className="pointer-events-none absolute inset-x-6 text-center"
      style={{ bottom }}
      aria-hidden
    >
      <p
        className="text-foreground text-4xl font-medium tracking-tight text-balance"
        style={span(f, from, to, { dist: 14, blur: 6 })}
      >
        {at < 0 ? (
          line
        ) : (
          <>
            {line.slice(0, at)}
            <span className="text-kortix-base">{accent}</span>
            {line.slice(at + accent!.length)}
          </>
        )}
      </p>
      {sub ? (
        <p className="text-muted-foreground mt-3 text-lg text-balance" style={span(f, from + 10, to)}>
          {sub}
        </p>
      ) : null}
    </div>
  );
}

/**
 * The last frame of a story film: the story's title, one line that says what
 * the story still holds, and its address. The story's own last-frame backdrop
 * sits behind the words, so they read over the art. One mark: the symbol.
 */
export function EndCard({
  f,
  from,
  title,
  tease,
  url,
  backdrop,
}: {
  f: number;
  from: number;
  title: string;
  tease: string;
  url: string;
  backdrop: ReactNode;
}) {
  if (f < from - 2) return null;
  const glow = interp(f, from, from + 24, 0, 1, ease.outQuad);
  return (
    <div className="pointer-events-none absolute inset-x-8 top-1/3 isolate -translate-y-1/2 text-center" aria-hidden>
      <div style={{ opacity: glow }}>{backdrop}</div>
      <div className="mb-6 flex justify-center" style={rise(f, from, { scale: 0.94, blur: 8 })}>
        <KortixLogo variant="icon" size={26} className="text-foreground" />
      </div>
      <h2
        className="text-foreground text-5xl font-medium tracking-tight text-balance"
        style={rise(f, from + 8, { dist: 16, blur: 6 })}
      >
        {title}
      </h2>
      <p className="text-foreground mt-5 text-xl text-balance" style={rise(f, from + 30, { dist: 10 })}>
        {tease}
      </p>
      <p className="text-muted-foreground mt-3 font-mono text-base" style={rise(f, from + 42, { dist: 10 })}>
        {url}
      </p>
    </div>
  );
}
