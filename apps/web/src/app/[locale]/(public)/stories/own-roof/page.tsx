import { storyMetadata } from '@/features/marketing/stories/metadata';
import { OwnRoofStory } from '@/features/marketing/stories/own-roof/own-roof-story';

export const metadata = storyMetadata('own-roof');

export default function Page() {
  return <OwnRoofStory />;
}
