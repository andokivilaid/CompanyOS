/**
 * The share cards: one 1200 × 630 Open Graph image per scroll story, and one
 * for the stories index. Each card is a page at `/presentations/card/<slug>`;
 * `scripts/film/card.ts` renders it to the PNG the page's metadata names
 * (`file`, under `apps/web/public`). The cards themselves are in `cards.tsx`.
 */
import {
  STORIES,
  storiesIndexShareImage,
  storyShareImage,
} from '@/features/marketing/stories/registry';

export const CARD_SIZE = { w: 1200, h: 630 } as const;

export const CARDS: readonly { slug: string; file: string }[] = [
  ...STORIES.map((s) => ({ slug: s.slug, file: storyShareImage(s.slug, s.title).url })),
  { slug: 'index', file: storiesIndexShareImage.url },
];

export const findCard = (slug: string) => CARDS.find((c) => c.slug === slug);
