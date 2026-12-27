import type { Metadata } from 'next';
import { notFound } from 'next/navigation';

import { CARDS, findCard } from '../registry';
import { CardClient } from './card-client';

export function generateStaticParams() {
  return CARDS.map((c) => ({ card: c.slug }));
}

// A render source for scripts/film/card.ts, never indexed: the same rule as the films.
export const metadata: Metadata = { robots: { index: false, follow: false } };

export default async function CardPage({ params }: { params: Promise<{ card: string }> }) {
  const { card } = await params;
  if (!findCard(card)) notFound();
  return <CardClient slug={card} />;
}
