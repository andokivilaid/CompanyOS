'use client';

import { useEffect, useRef, useState } from 'react';

import { MorningGlow, MorningPhone, OutcomePrompt, Spark, StageShades } from '../art/go-home-props';
import { GoHomeRoom } from '../art/go-home-room';
import { createGoHomeScene, GO_HOME_TIMELINE } from '../art/go-home-scene';
import { mountScrollStory } from '../engine/scroll-story';
import { ScrollStory, type StoryTheme } from '../scroll-story';
import { goHome } from './content';

/**
 * "Tonight, go home": one evening at the office, lived twice, told by scroll.
 * Night, then morning: the words take the dark tokens until dawn, then the
 * light ones.
 */
export function GoHomeStory() {
  const ref = useRef<HTMLElement>(null);
  const [theme, setTheme] = useState<StoryTheme>('dark');

  useEffect(() => {
    if (!ref.current) return;
    return mountScrollStory(ref.current, GO_HOME_TIMELINE, (part, parts) =>
      createGoHomeScene(part, parts, { outcome: goHome.outcome, onTheme: setTheme }),
    );
  }, []);

  return (
    <ScrollStory
      ref={ref}
      slug="go-home"
      label="Tonight, go home: a short story"
      screens={GO_HOME_TIMELINE.screens}
      copy={goHome}
      theme={theme}
      finalBackdrop={<MorningGlow />}
    >
      <canvas data-part="city" aria-hidden className="absolute inset-0 block size-full" />
      <div data-part="room" aria-hidden className="invisible absolute inset-0 opacity-0">
        <GoHomeRoom cards={goHome.cards} />
      </div>
      <StageShades />
      <OutcomePrompt />
      <Spark />
      <MorningPhone copy={goHome.phone} />
    </ScrollStory>
  );
}
