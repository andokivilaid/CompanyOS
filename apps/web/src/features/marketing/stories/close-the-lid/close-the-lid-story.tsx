'use client';

import { useEffect, useRef, useState } from 'react';

import { ArrivalPhone, DawnGlow, LaptopScreen, LidShades } from '../art/close-the-lid-props';
import { CLOSE_THE_LID_TIMELINE, createCloseTheLidScene } from '../art/close-the-lid-scene';
import { mountScrollStory } from '../engine/scroll-story';
import { ScrollStory, type StoryTheme } from '../scroll-story';
import { closeTheLid } from './content';

/**
 * "Close the lid": a night train, a coding agent's run half done, and a
 * laptop at 4%, told by scroll. Night, then dawn: the words take the dark
 * tokens until the train reaches the station, then the light ones.
 */
export function CloseTheLidStory() {
  const ref = useRef<HTMLElement>(null);
  const [theme, setTheme] = useState<StoryTheme>('dark');

  useEffect(() => {
    if (!ref.current) return;
    return mountScrollStory(ref.current, CLOSE_THE_LID_TIMELINE, (part, parts) =>
      createCloseTheLidScene(part, parts, { onTheme: setTheme }),
    );
  }, []);

  return (
    <ScrollStory
      ref={ref}
      slug="close-the-lid"
      label="Close the lid: a short story"
      screens={CLOSE_THE_LID_TIMELINE.screens}
      copy={closeTheLid}
      theme={theme}
      finalBackdrop={<DawnGlow />}
    >
      <canvas data-part="night" aria-hidden className="absolute inset-0 block size-full" />
      <LidShades />
      <LaptopScreen copy={closeTheLid.run} />
      <ArrivalPhone copy={closeTheLid.phone} />
    </ScrollStory>
  );
}
