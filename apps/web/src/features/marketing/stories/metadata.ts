import { socialMetadata } from '@/lib/seo/metadata';
import { CANONICAL_ORIGIN } from '@kortix/ui/internal/lib/site-metadata';
import type { Metadata } from 'next';

import {
  getStory,
  storiesIndex,
  storiesIndexShareImage,
  storyPath,
  storyShareImage,
  type StorySlug,
} from './registry';

/**
 * A story page's metadata: its title, description, canonical URL and share
 * card. English only: every locale's copy of the page names the English URL
 * as canonical. `itunes: null` drops the root layout's Safari App Store
 * banner: a story is an ad landing page, and the banner pushes it down.
 */
export function storyMetadata(slug: StorySlug): Metadata {
  const story = getStory(slug);
  const url = `${CANONICAL_ORIGIN}${storyPath(slug)}`;
  return {
    title: story.metaTitle,
    description: story.description,
    alternates: { canonical: url },
    itunes: null,
    ...socialMetadata(story.title, story.description, url, storyShareImage(slug, story.title)),
  };
}

/** The index page's metadata. */
export function storiesIndexMetadata(): Metadata {
  const url = `${CANONICAL_ORIGIN}/stories`;
  return {
    title: storiesIndex.title,
    description: storiesIndex.description,
    alternates: { canonical: url },
    itunes: null,
    ...socialMetadata(storiesIndex.title, storiesIndex.description, url, storiesIndexShareImage),
  };
}
