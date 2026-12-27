/**
 * The film registry. A film is a slug, a frame count, a root component, and
 * its sound cues. Add a row to publish /presentations/film/<slug>.
 * The authoring guide: `.agents/skills/kortix-film/SKILL.md`.
 */

import type { FilmDef } from './engine/film';
import { launchFilm } from './films/launch';
import { rentVsOwnFilm, rentVsOwnVerticalFilm } from './films/rent-vs-own';
import { sovereignFilm } from './films/sovereign';
import { STORY_FILMS } from './films/stories';

export const FILMS: readonly FilmDef[] = [
  sovereignFilm,
  launchFilm,
  rentVsOwnFilm,
  rentVsOwnVerticalFilm,
  ...STORY_FILMS,
];

export const findFilm = (slug: string) => FILMS.find((f) => f.slug === slug);
