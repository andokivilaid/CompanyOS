'use client';

import { kindIconSvg, type LibraryKind } from '@kortix/ui/kind-glyphs';
import { useEffect } from 'react';

const PAUSED = 'kx-paused-icon';

/**
 * While an artifact is open, the browser tab shows its kind's glyph (the blue doc, the orange
 * slides, the green sheet) instead of the Kortix mark. The site's own icon links are paused, not
 * removed, and come back when the page closes or the kind changes.
 *
 * A client navigation (a new sheet opens from the library) renders the route's metadata again
 * after this effect, which puts the site's icon links back, and the browser shows the last one.
 * So the head is watched while the artifact is open: a site icon that comes back is paused again,
 * and the kind's link stays the only icon.
 */
export function useKindFavicon(kind: LibraryKind | null) {
  useEffect(() => {
    if (!kind) return;
    const link = document.createElement('link');
    link.rel = 'icon';
    link.type = 'image/svg+xml';
    link.href = `data:image/svg+xml,${encodeURIComponent(kindIconSvg(kind))}`;
    const paused = new Set<HTMLLinkElement>();
    const assert = () => {
      for (const site of document.head.querySelectorAll<HTMLLinkElement>('link[rel~="icon"]')) {
        if (site === link) continue;
        site.rel = PAUSED;
        paused.add(site);
      }
      // Only a missing link is added, so the observer's own callback changes nothing and stops.
      if (!link.isConnected) document.head.append(link);
    };
    assert();
    const observer = new MutationObserver(assert);
    observer.observe(document.head, { childList: true, subtree: true, attributes: true, attributeFilter: ['rel'] });
    return () => {
      observer.disconnect();
      link.remove();
      for (const site of paused) if (site.isConnected && site.rel === PAUSED) site.rel = 'icon';
    };
  }, [kind]);
}
