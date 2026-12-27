'use client';

import { useEffect, useRef, useState } from 'react';

import {
  ApprovalCard,
  FloorScrim,
  PaperGlow,
  ReachingHand,
  TableMessages,
} from '../art/one-table-props';
import { createOneTableScene, ONE_TABLE_STAGE, ONE_TABLE_TIMELINE } from '../art/one-table-scene';
import { mountScrollStory } from '../engine/scroll-story';
import { ScrollStory, type StoryTheme } from '../scroll-story';
import { oneTable } from './content';

/**
 * "One table": one office seen from above, in daylight. Everyone works with
 * their own AI behind their own walls, until the walls come down and the team
 * sits at one table. Daylight throughout: the words take the light tokens,
 * and the stage starts on the floor's color so the first paint is daylight.
 */
export function OneTableStory() {
  const ref = useRef<HTMLElement>(null);
  const [theme, setTheme] = useState<StoryTheme>('light');

  useEffect(() => {
    if (!ref.current) return;
    return mountScrollStory(ref.current, ONE_TABLE_TIMELINE, (part, parts) =>
      createOneTableScene(part, parts, { copies: oneTable.copies, onTheme: setTheme }),
    );
  }, []);

  return (
    <ScrollStory
      ref={ref}
      slug="one-table"
      label="One table: a short story"
      screens={ONE_TABLE_TIMELINE.screens}
      copy={oneTable}
      theme={theme}
      lead="call"
      finalBackdrop={<PaperGlow />}
      className={ONE_TABLE_STAGE}
    >
      <canvas data-part="floor" aria-hidden className="absolute inset-0 block size-full" />
      <TableMessages messages={oneTable.messages} />
      <ApprovalCard copy={oneTable.approval} />
      <ReachingHand />
      <FloorScrim />
    </ScrollStory>
  );
}
