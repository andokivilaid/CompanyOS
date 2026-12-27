import { ConsentGate } from '@/components/consent-gate';
import { localeStaticParams } from '@/i18n/static-params';
import type { Viewport } from 'next';
import type { ReactNode } from 'react';

// Prerender every story once per locale, as the marketing pages are
// (see i18n/static-params.ts). The stories are English for now.
export const generateStaticParams = localeStaticParams;

// A story opens on a night sky: the browser paints its first frame, the
// address bar and the overscroll dark before any CSS loads.
export const viewport: Viewport = { colorScheme: 'dark', themeColor: 'black' };

/**
 * The scroll stories (`/stories/<slug>`, features/marketing/stories). No site
 * navbar: each story draws its own bar inside its stage, and ends on the
 * site footer.
 */
export default function StoriesLayout({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <div className="relative min-h-dvh w-full">
      <ConsentGate />
      {children}
    </div>
  );
}
