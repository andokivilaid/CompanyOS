import Footer from '@/components/home/footer';
import Link from '@/components/site-link';
import { cn } from '@kortix/ui';
import Image from 'next/image';

import { STORIES, storiesIndex, storyPath, storyPoster } from './registry';
import { StoryBar } from './story-chrome';

/**
 * `/stories`: every scroll story as a still and a plain card: who it is for,
 * what it explains, and the parts of Kortix it shows. The page wears the
 * stories' own night (dark tokens); the site footer follows the visitor's
 * theme.
 */
export function StoriesIndex() {
  return (
    <>
      <div className="dark">
        <main className="bg-background text-foreground relative min-h-svh">
          <StoryBar source="stories" />
          <div className="mx-auto max-w-6xl px-4 pt-32 pb-20 sm:px-6 md:pt-40 md:pb-28">
            <h1 className="max-w-4xl text-5xl font-medium tracking-tight text-balance md:text-7xl">
              {storiesIndex.heading}
            </h1>
            <p className="text-muted-foreground mt-4 max-w-xl text-lg text-balance md:text-xl">
              {storiesIndex.lead}
            </p>

            <ul className="bg-border border-border mt-14 grid grid-cols-1 gap-px overflow-hidden rounded-lg border md:mt-20 md:grid-cols-2">
              {STORIES.map((story, i) => {
                // The first story leads, full width. A last story left alone on its row takes the full width too.
                const lead = i === 0;
                const wide = lead || (i === STORIES.length - 1 && STORIES.length % 2 === 0);
                return (
                  <li key={story.slug} className={cn('bg-background', wide && 'md:col-span-2')}>
                    <Link
                      href={storyPath(story.slug)}
                      className="group outline-ring block focus-visible:outline-2 focus-visible:-outline-offset-2"
                    >
                      <Image
                        src={storyPoster(story.slug)}
                        alt=""
                        width={1600}
                        height={1000}
                        priority={lead}
                        sizes={
                          wide
                            ? '(min-width: 1152px) 1152px, 100vw'
                            : '(min-width: 768px) 50vw, 100vw'
                        }
                        className={cn(
                          'block w-full object-cover',
                          wide ? 'aspect-[16/10] md:aspect-[21/9]' : 'aspect-[16/10]',
                        )}
                      />
                      <div className="p-6 lg:p-8">
                        <p className="text-muted-foreground text-sm">{story.audience}</p>
                        <h2 className="text-foreground group-hover:text-muted-foreground duration-normal mt-1 text-xl font-medium tracking-tight text-balance transition-colors md:text-2xl">
                          {story.title}
                        </h2>
                        <p
                          className={cn(
                            'text-muted-foreground mt-2 text-base text-pretty',
                            wide && 'max-w-3xl',
                          )}
                        >
                          {story.summary}
                        </p>
                        <p className="text-foreground mt-4 text-sm">{story.shows.join(' · ')}</p>
                      </div>
                    </Link>
                  </li>
                );
              })}
            </ul>
          </div>
        </main>
      </div>
      <Footer />
    </>
  );
}
