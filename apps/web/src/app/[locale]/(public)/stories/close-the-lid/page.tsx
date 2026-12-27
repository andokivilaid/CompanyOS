import { CloseTheLidStory } from '@/features/marketing/stories/close-the-lid/close-the-lid-story';
import { storyMetadata } from '@/features/marketing/stories/metadata';

export const metadata = storyMetadata('close-the-lid');

export default function Page() {
  return <CloseTheLidStory />;
}
