'use client';

import { useEffect, useRef, useState } from 'react';

import { SomedayGlow, SomedayShades } from '../art/someday-props';
import { createSomedayScene, SOMEDAY_TIMELINE } from '../art/someday-scene';
import { mountScrollStory } from '../engine/scroll-story';
import { ScrollStory, type StoryTheme } from '../scroll-story';
import { someday } from './content';

/**
 * "The someday list": a year-old list of ideas on a kitchen fridge, handed
 * over one night, told by scroll. Night, then morning: the words take the
 * dark tokens until dawn, then the light ones.
 */
export function SomedayStory() {
  const ref = useRef<HTMLElement>(null);
  const [theme, setTheme] = useState<StoryTheme>('dark');

  useEffect(() => {
    if (!ref.current) return;
    return mountScrollStory(ref.current, SOMEDAY_TIMELINE, (part, parts) =>
      createSomedayScene(part, parts, { copy: someday, onTheme: setTheme }),
    );
  }, []);

  return (
    <ScrollStory
      ref={ref}
      slug="someday"
      label="The someday list: a short story"
      screens={SOMEDAY_TIMELINE.screens}
      copy={someday}
      theme={theme}
      finalBackdrop={<SomedayGlow />}
    >
      <canvas data-part="kitchen" aria-hidden className="absolute inset-0 block size-full" />
      <SomedayShades />
    </ScrollStory>
  );
}
