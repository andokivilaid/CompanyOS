'use client';

import { Suspense, useEffect } from 'react';

import { Card } from '../cards';
import { CARD_SIZE, findCard } from '../registry';

declare global {
  interface Window {
    __card?: {
      size: { w: number; h: number };
      file: string;
      /** Resolves once the card is fully painted: fonts loaded, images decoded, the scene drawn. */
      ready: () => Promise<void>;
    };
  }
}

const nextPaint = () =>
  new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));

/** The card at its native size, top-left, and the handle `scripts/film/card.ts` waits on. */
export function CardClient({ slug }: { slug: string }) {
  useEffect(() => {
    window.__card = {
      size: CARD_SIZE,
      file: findCard(slug)!.file,
      ready: async () => {
        await document.fonts.ready;
        await Promise.all([...document.images].map((img) => img.decode().catch(() => {})));
        // A scene draws once more when the fonts are in: let that frame paint.
        await nextPaint();
        await nextPaint();
      },
    };
    return () => {
      delete window.__card;
    };
  }, [slug]);
  return (
    <div className="fixed top-0 left-0">
      <Suspense>
        <Card slug={slug} />
      </Suspense>
    </div>
  );
}
