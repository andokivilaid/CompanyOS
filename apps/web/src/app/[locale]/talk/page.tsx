import type { Metadata } from 'next';

import { localeStaticParams } from '@/i18n/static-params';

import { TalkDeck } from '@/features/marketing/talk/talk-deck';

// Prerender once per locale, like the marketing pages (see presentations/layout.tsx).
export const generateStaticParams = localeStaticParams;

export const metadata: Metadata = {
  title: 'The AI-native company · Kortix',
  description: 'Marko O. Kraemer on loopmaxxing and Kortix CompanyOS.',
  robots: { index: false, follow: false },
};

export default function TalkPage() {
  return <TalkDeck />;
}
