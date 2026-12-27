import { ONE_TABLE_FLOOR } from '@/features/marketing/stories/art/one-table-scene';
import { storyMetadata } from '@/features/marketing/stories/metadata';
import { OneTableStory } from '@/features/marketing/stories/one-table/one-table-story';
import type { Viewport } from 'next';

export const metadata = storyMetadata('one-table');

// The first daylight story: the browser chrome and the first paint take the
// office floor, not the stories layout's night (which this overrides).
export const viewport: Viewport = { colorScheme: 'light', themeColor: ONE_TABLE_FLOOR };

export default function Page() {
  return <OneTableStory />;
}
