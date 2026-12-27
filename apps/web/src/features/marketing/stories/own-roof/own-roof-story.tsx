'use client';

import { useEffect, useRef } from 'react';

import { RoofNightGlow, RoofShades } from '../art/own-roof-props';
import { createOwnRoofScene, OWN_ROOF_TIMELINE } from '../art/own-roof-scene';
import { mountScrollStory } from '../engine/scroll-story';
import { ScrollStory } from '../scroll-story';
import { ownRoof } from './content';

/**
 * "Under your own roof": one evening in a company's own house, told twice.
 * First the company's papers fly to a far tower; then the agents come in
 * through the front door and work in its rooms. Dusk to night: the words keep
 * the dark tokens throughout.
 */
export function OwnRoofStory() {
  const ref = useRef<HTMLElement>(null);

  useEffect(() => {
    if (!ref.current) return;
    return mountScrollStory(ref.current, OWN_ROOF_TIMELINE, (part, parts) =>
      createOwnRoofScene(part, parts, { art: ownRoof.art }),
    );
  }, []);

  return (
    <ScrollStory
      ref={ref}
      slug="own-roof"
      label="Under your own roof: a short story"
      screens={OWN_ROOF_TIMELINE.screens}
      copy={ownRoof}
      theme="dark"
      lead="call"
      finalBackdrop={<RoofNightGlow />}
    >
      <canvas data-part="house" aria-hidden className="absolute inset-0 block size-full" />
      <RoofShades />
    </ScrollStory>
  );
}
