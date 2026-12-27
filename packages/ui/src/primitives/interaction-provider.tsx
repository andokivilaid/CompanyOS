'use client';

import { domMax, LazyMotion } from 'motion/react';
import type { ReactNode } from 'react';

import { TooltipProvider } from './tooltip';

/**
 * What the interactive components need above them: Motion's engine for `m.*`,
 * and one hover-delay group for every hint below.
 *
 * `UiProvider` loads the engine for a whole host. A host with public pages that
 * never animate mounts `UiHostProvider` at its root and this around its app
 * routes instead, so those pages download neither Motion nor Base UI.
 *
 * `domMax` is a static import, never `domAnimation`: `layout` and `drag` work on
 * the first render of every route below, whichever page the visit started on.
 * Motion's feature registry is global, so a smaller set here would work or fail
 * by mount order.
 */
export function InteractionProvider({ children }: { children: ReactNode }) {
  return (
    <LazyMotion features={domMax}>
      <TooltipProvider>{children}</TooltipProvider>
    </LazyMotion>
  );
}
