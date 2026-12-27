import { closeTheLid } from '@/features/marketing/stories/close-the-lid/content';
import { goHome } from '@/features/marketing/stories/go-home/content';
import { houseRecipes } from '@/features/marketing/stories/house-recipes/content';
import { oneTable } from '@/features/marketing/stories/one-table/content';
import { ownRoof } from '@/features/marketing/stories/own-roof/content';
import { someday } from '@/features/marketing/stories/someday/content';

import type { FilmDef } from '../../engine/film';
import { STORY_SCENES } from './scenes';
import {
  DawnGlow,
  HearthShade,
  MorningGlow,
  PaperGlow,
  RoofNightGlow,
  SomedayGlow,
} from './story-art';
import { storyFilm } from './story-film';

/**
 * The story films: one 4:5 cut per scroll story, for LinkedIn and X. Each one
 * plays the story's problem and its turn, then stops before the ending and
 * sends the viewer to the story. Every caption is the story's own line from
 * its `content.ts`, so the film says only what the page says; the last
 * frame's `tease` is the one line written for the film. The story's small
 * kicker line is left out: over the art it is too small to read in a feed,
 * and the post that carries the film names the story's subject.
 */

const goHomeFilm = storyFilm({
  story: 'go-home',
  title: 'Tonight, go home · story film',
  description: 'A 4:5 cut of the "Tonight, go home" story for social feeds.',
  ...STORY_SCENES['go-home'],
  shots: [
    { beats: 7, t: [0.1, 1.45], ...goHome.captions[0] },
    { beats: 5, t: [1.45, 2.3], delay: 1, ...goHome.captions[1] },
    { beats: 6, t: [2.35, 3.1], move: 'run', ...goHome.captions[2] },
    { beats: 6, t: [3.2, 4.08], ...goHome.captions[3] },
    {
      beats: 6,
      t: [4.15, 4.98],
      ...goHome.captions[4],
      sfx: [{ at: 1, sfx: 'typing', gain: 0.35 }],
    },
    { beats: 6, t: [5.55, 6.38], dip: true, accent: 'Agents', ...goHome.captions[5] },
    { beats: 6, t: [6.48, 7.4], ...goHome.captions[6] },
  ],
  turn: 4,
  end: {
    beats: 10,
    t: [8.85, 8.95],
    dip: true,
    title: goHome.final.title,
    tease: 'See what’s waiting in the morning.',
    backdrop: <MorningGlow />,
  },
});

const closeTheLidFilm = storyFilm({
  story: 'close-the-lid',
  title: 'Close the lid · story film',
  description: 'A 4:5 cut of the "Close the lid" story for social feeds.',
  ...STORY_SCENES['close-the-lid'],
  shots: [
    { beats: 6, t: [0.95, 1.3], ...closeTheLid.captions[0] },
    {
      beats: 6,
      t: [1.35, 2.15],
      ...closeTheLid.captions[1],
      sfx: [{ at: 1.5, sfx: 'tick', gain: 0.45 }],
    },
    { beats: 6, t: [2.3, 3.05], ...closeTheLid.captions[2] },
    { beats: 6, t: [3.2, 4.02], ...closeTheLid.captions[3] },
    {
      beats: 7,
      t: [4.15, 4.98],
      accent: 'cloud computer',
      ...closeTheLid.captions[4],
      sfx: [{ at: 1, sfx: 'whoosh', gain: 0.5 }],
    },
    {
      beats: 6,
      t: [5.1, 5.95],
      ...closeTheLid.captions[5],
      sfx: [{ at: 2, sfx: 'click', gain: 0.5 }],
    },
    { beats: 6, t: [6.25, 7.05], ...closeTheLid.captions[6] },
  ],
  turn: 4,
  end: {
    beats: 9,
    t: [9.55, 9.7],
    dip: true,
    title: closeTheLid.final.title,
    tease: 'See how the run ends.',
    backdrop: <DawnGlow />,
  },
});

const somedayFilm = storyFilm({
  story: 'someday',
  title: 'The someday list · story film',
  description: 'A 4:5 cut of "The someday list" story for social feeds.',
  ...STORY_SCENES.someday,
  shots: [
    { beats: 6, t: [0, 0.8], ...someday.captions[0] },
    { beats: 8, t: [0.95, 2.7], move: 'run', ...someday.captions[1] },
    { beats: 6, t: [2.95, 3.9], ...someday.captions[2] },
    { beats: 6, t: [4.2, 5.02], ...someday.captions[3] },
    {
      beats: 7,
      t: [5.25, 6.35],
      accent: 'Agents',
      ...someday.captions[4],
      sfx: [{ at: 0.5, sfx: 'whoosh', gain: 0.4 }],
    },
    { beats: 5, t: [6.5, 7.45], move: 'run' },
  ],
  turn: 3,
  end: {
    beats: 9,
    t: [10.85, 10.95],
    dip: true,
    title: someday.final.title,
    tease: 'See what’s done by breakfast.',
    backdrop: <SomedayGlow />,
  },
});

const oneTableFilm = storyFilm({
  story: 'one-table',
  title: 'One table · story film',
  description: 'A 4:5 cut of the "One table" story for social feeds.',
  ...STORY_SCENES['one-table'],
  shots: [
    { beats: 6, t: [0.2, 1.05], ...oneTable.captions[0] },
    { beats: 6, t: [1.3, 2.15], ...oneTable.captions[1] },
    { beats: 6, t: [2.34, 3.15], ...oneTable.captions[2] },
    { beats: 6, t: [3.36, 4.2], ...oneTable.captions[3] },
    {
      beats: 6,
      t: [4.4, 5.3],
      ...oneTable.captions[4],
      sfx: [{ at: 1, sfx: 'whoosh', gain: 0.45 }],
    },
    { beats: 7, t: [5.5, 6.4], accent: 'same agents', ...oneTable.captions[5] },
  ],
  turn: 4,
  end: {
    beats: 9,
    t: [9.75, 9.9],
    dip: true,
    title: oneTable.final.title,
    tease: 'See what it costs to bring the whole team.',
    backdrop: <PaperGlow />,
  },
});

const ownRoofFilm = storyFilm({
  story: 'own-roof',
  title: 'Under your own roof · story film',
  description: 'A 4:5 cut of the "Under your own roof" story for social feeds.',
  ...STORY_SCENES['own-roof'],
  shots: [
    { beats: 6, t: [0.8, 1.3], ...ownRoof.captions[0] },
    {
      beats: 6,
      t: [1.45, 2.38],
      ...ownRoof.captions[1],
      sfx: [{ at: 1, sfx: 'whoosh', gain: 0.4 }],
    },
    { beats: 8, t: [2.55, 3.4], ...ownRoof.captions[2] },
    // No accent here: the agents arrive as blue lights behind this line, and a blue word over them blurs.
    { beats: 8, t: [3.55, 5.08], ...ownRoof.captions[3] },
    { beats: 5, t: [5.42, 6.0], ...ownRoof.captions[4] },
    { beats: 6, t: [6.2, 6.8], ...ownRoof.captions[5] },
  ],
  turn: 3,
  end: {
    beats: 9,
    t: [10.6, 10.7],
    dip: true,
    title: ownRoof.final.title,
    tease: 'See who keeps the keys.',
    backdrop: <RoofNightGlow />,
  },
});

const houseRecipesFilm = storyFilm({
  story: 'house-recipes',
  title: 'House recipes · story film',
  description: 'A 4:5 cut of the "House recipes" story for social feeds.',
  ...STORY_SCENES['house-recipes'],
  shots: [
    { beats: 6, t: [0.15, 0.92], ...houseRecipes.captions[0] },
    { beats: 7, t: [1.1, 1.98], ...houseRecipes.captions[1] },
    { beats: 7, t: [2.15, 3.02], ...houseRecipes.captions[2] },
    {
      beats: 8,
      t: [3.2, 4.92],
      ...houseRecipes.captions[3],
      sfx: [{ at: 1, sfx: 'whoosh', gain: 0.4 }],
    },
    { beats: 4, t: [5.1, 5.8], ...houseRecipes.captions[4] },
    { beats: 4, t: [6.0, 6.68], ...houseRecipes.captions[5] },
    { beats: 5, t: [6.85, 7.52], ...houseRecipes.captions[6] },
    // The cards cross the caption's place until about 8.35: the caption waits for them.
    { beats: 8, t: [7.7, 8.74], delay: 3, accent: 'Every agent', ...houseRecipes.captions[7] },
  ],
  turn: 3,
  end: {
    beats: 9,
    t: [12.3, 12.5],
    dip: true,
    title: houseRecipes.final.title,
    tease: 'See what the new hire gets right.',
    backdrop: <HearthShade />,
  },
});

export const STORY_FILMS: readonly FilmDef[] = [
  goHomeFilm,
  closeTheLidFilm,
  somedayFilm,
  oneTableFilm,
  ownRoofFilm,
  houseRecipesFilm,
];
