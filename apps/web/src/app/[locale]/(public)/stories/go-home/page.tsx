import { GoHomeStory } from '@/features/marketing/stories/go-home/go-home-story';
import { storyMetadata } from '@/features/marketing/stories/metadata';

export const metadata = storyMetadata('go-home');

export default function Page() {
  return <GoHomeStory />;
}
