import type { ReactNode } from 'react';

import { storyPath, type StorySlug } from '@/features/marketing/stories/registry';

import { useFrame, type Cue, type FilmDef } from '../../engine/film';
import { BAR, BEAT, ease, interp } from '../../engine/time';
import { Caption, EndCard, StoryScene, type MakeScene } from './story-scene';

/**
 * A story film: a short cut of one scroll story (`/stories/<slug>`) for a
 * social feed, made to send the viewer to the story. It plays the story's
 * first act (the problem), its turn, and stops before the ending; the last
 * frame names what the story still holds and its address.
 *
 * Every frame draws the story's own scene at a story time, so the film and
 * the page are one picture. Shots are counted in beats (0.5 s at 120 BPM) so
 * cuts land on the score.
 *
 * Stage: 540 × 675 CSS px, 4:5, rendered at scale 2 → 1080 × 1350, the feed
 * size on LinkedIn and X. At that width the story draws its phone layout.
 */
export const STORY_FILM_SIZE = { w: 540, h: 675 } as const;

/** Captions sit this far above the bottom edge: clear of a feed player's own controls. */
const CAPTION_BOTTOM = 84;
/** Where the caption block starts, for a scene that fits its art above it. */
const CAPTION_TOP = STORY_FILM_SIZE.h - CAPTION_BOTTOM - 120;

export type StoryShot = {
  /** Length in beats (0.5 s). */
  beats: number;
  /** Story time at the shot's first and last frame. */
  t: readonly [number, number];
  /** `ease` settles into the shot and out of it; `run` keeps story time steady, for a time-lapse. */
  move?: 'ease' | 'run';
  /** The caption, a line of the story's own copy. */
  line?: string;
  sub?: string;
  /** Words of `line` set in the accent. */
  accent?: string;
  /** Beats after the cut before the caption rises, while the picture settles. */
  delay?: number;
  /** The cut into this shot jumps in story time: dip through black instead of a hard cut. */
  dip?: boolean;
  /** Sound effects, at beats from the shot's start. */
  sfx?: readonly { at: number; sfx: string; gain?: number }[];
};

export type StoryFilmPlan = {
  story: StorySlug;
  title: string;
  description: string;
  make: MakeScene;
  /** The story's stage children: canvases and props, with their `data-part` names. */
  art: () => ReactNode;
  stageClass?: string;
  shots: readonly StoryShot[];
  /** The shot whose start the score turns on: the riser lands here and the groove starts. */
  turn: number;
  end: {
    beats: number;
    /** Story time under the last frame: a still, or a slow drift from the first to the second. */
    t: readonly [number, number];
    title: string;
    /** One line that says what the story still holds. */
    tease: string;
    /** The story's own last-frame backdrop, so the words read over the art. */
    backdrop: ReactNode;
    /** The cut into the last frame jumps in story time: dip through black. */
    dip?: boolean;
  };
};

const DIP = 10;

export function storyFilm(plan: StoryFilmPlan): FilmDef {
  const starts: number[] = [];
  let at = 0;
  for (const s of plan.shots) {
    starts.push(at);
    at += s.beats * BEAT;
  }
  const endAt = at;
  // The last frame holds to the end of its bar, so the score's closing fade plays whole.
  const frames = Math.ceil((endAt + plan.end.beats * BEAT) / BAR) * BAR;
  const url = `kortix.com${storyPath(plan.story)}`;

  /** Story time at film frame `f`, and how far the stage dips toward black across a cut. */
  function camera(f: number) {
    if (f >= endAt) {
      const [a, b] = plan.end.t;
      return {
        t: interp(f, endAt, frames, a, b, ease.inOutCubic),
        dim: plan.end.dip ? dipAt(f, endAt, true) : 0,
      };
    }
    let i = starts.length - 1;
    while (i > 0 && f < starts[i]!) i--;
    const s = plan.shots[i]!;
    const from = starts[i]!;
    const to = from + s.beats * BEAT;
    const curve = s.move === 'run' ? ease.linear : ease.inOutCubic;
    const t = interp(f, from, to, s.t[0], s.t[1], curve);
    const next = plan.shots[i + 1];
    const dipsOut = next ? !!next.dip : !!plan.end.dip;
    const dim = Math.max(s.dip ? dipAt(f, from, true) : 0, dipsOut ? dipAt(f, to, false) : 0);
    return { t, dim };
  }

  /** The black half of a dip: rising before the cut, falling after it. */
  function dipAt(f: number, cut: number, after: boolean) {
    if (after) return f >= cut && f < cut + DIP ? 1 - (f - cut) / DIP : 0;
    return f < cut && f >= cut - DIP ? 1 - (cut - f) / DIP : 0;
  }

  function Film() {
    const f = useFrame();
    const { t, dim } = camera(f);
    return (
      <StoryScene make={plan.make} t={t} art={plan.art()} stageClass={plan.stageClass} dim={dim} captionTop={CAPTION_TOP}>
        {plan.shots.map((s, i) => {
          if (!s.line) return null;
          const from = i === 0 ? -40 : starts[i]! + (s.delay ?? 0) * BEAT + 4;
          const to = starts[i]! + s.beats * BEAT - 14;
          return (
            <Caption
              key={i}
              f={f}
              from={from}
              to={to}
              line={s.line}
              sub={s.sub}
              accent={s.accent}
              bottom={CAPTION_BOTTOM}
            />
          );
        })}
        <EndCard
          f={f}
          from={endAt + 6}
          title={plan.end.title}
          tease={plan.end.tease}
          url={url}
          backdrop={plan.end.backdrop}
        />
      </StoryScene>
    );
  }

  const cues: Cue[] = plan.shots.flatMap((s, i) =>
    (s.sfx ?? []).map((c) => ({ frame: starts[i]! + Math.round(c.at * BEAT), sfx: c.sfx, gain: c.gain })),
  );
  cues.push({ frame: endAt, sfx: 'impact', gain: 0.55 });

  const bars = frames / BAR;
  const turnBar = Math.round(starts[plan.turn]! / BAR);
  const endBar = Math.floor(endAt / BAR);

  return {
    slug: `story-${plan.story}`,
    title: plan.title,
    description: plan.description,
    frames,
    Film,
    cues,
    size: STORY_FILM_SIZE,
    audio: `/film/story-${plan.story}.m4a`,
    score: {
      bars,
      sections: [
        [0, 'intro'],
        [Math.max(1, turnBar - 1), 'reveal'],
        [turnBar, 'groove'],
        [endBar, 'end'],
      ],
      cycle_from: turnBar,
      risers: [[turnBar, 2]],
      impacts: [[turnBar, 0.6]],
    },
  };
}
