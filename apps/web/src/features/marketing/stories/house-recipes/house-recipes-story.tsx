'use client';

import { useEffect, useRef, useState } from 'react';

import { HearthShade, RecipeShades } from '../art/house-recipes-props';
import {
  createHouseRecipesScene,
  HOUSE_RECIPES_STAGE,
  HOUSE_RECIPES_TIMELINE,
} from '../art/house-recipes-scene';
import { mountScrollStory } from '../engine/scroll-story';
import { ScrollStory, type StoryTheme } from '../scroll-story';
import { houseRecipes } from './content';

/**
 * "House recipes": a company's know-how, scattered over one work table seen
 * from above, filed into one recipe box that every agent and every new person
 * works from. Daylight on dark walnut throughout: the words take the dark
 * tokens, and the stage starts on the floor's color so the first paint
 * matches the scene.
 */
export function HouseRecipesStory() {
  const ref = useRef<HTMLElement>(null);
  const [theme, setTheme] = useState<StoryTheme>('dark');

  useEffect(() => {
    if (!ref.current) return;
    return mountScrollStory(ref.current, HOUSE_RECIPES_TIMELINE, (part, parts) =>
      createHouseRecipesScene(part, parts, { copy: houseRecipes, onTheme: setTheme }),
    );
  }, []);

  return (
    <ScrollStory
      ref={ref}
      slug="house-recipes"
      label="House recipes: a short story"
      screens={HOUSE_RECIPES_TIMELINE.screens}
      copy={houseRecipes}
      theme={theme}
      lead="start"
      finalBackdrop={<HearthShade />}
      className={HOUSE_RECIPES_STAGE}
    >
      <canvas data-part="table" aria-hidden className="absolute inset-0 block size-full" />
      <RecipeShades />
    </ScrollStory>
  );
}
