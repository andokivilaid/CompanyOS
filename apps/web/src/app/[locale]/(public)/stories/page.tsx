import { storiesIndexMetadata } from '@/features/marketing/stories/metadata';
import { StoriesIndex } from '@/features/marketing/stories/stories-index';

export const metadata = storiesIndexMetadata();

export default function Page() {
  return <StoriesIndex />;
}
