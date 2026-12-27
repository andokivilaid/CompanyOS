import { HouseRecipesStory } from '@/features/marketing/stories/house-recipes/house-recipes-story';
import { storyMetadata } from '@/features/marketing/stories/metadata';

export const metadata = storyMetadata('house-recipes');

export default function Page() {
  return <HouseRecipesStory />;
}
