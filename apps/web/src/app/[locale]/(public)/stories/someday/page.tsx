import { storyMetadata } from '@/features/marketing/stories/metadata';
import { SomedayStory } from '@/features/marketing/stories/someday/someday-story';

export const metadata = storyMetadata('someday');

export default function Page() {
  return <SomedayStory />;
}
