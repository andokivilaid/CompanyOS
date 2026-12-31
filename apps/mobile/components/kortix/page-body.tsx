/**
 * PageBody — a page answers the tap first and builds its content right after.
 *
 * On Android nothing of a new screen is drawn until its whole first render has
 * mounted. A list page mounts hundreds of views, so on a slow phone the tap
 * looked ignored until they were all there. `PageBody` splits that work: the
 * commit the tap makes holds only `frame` (the page's header on its
 * background), and `children` mount once that frame has been drawn.
 *
 * A page opened from the drawer is already covered by its header
 * (`NextPageCover`), so its content mounts at once.
 *
 * iOS renders `children` at once: its push already runs beside the render.
 * There is no motion here, so "Reduce animation" changes nothing.
 */
import * as React from 'react';
import { Platform } from 'react-native';

import { uncoverNextPage, useNextPage } from '@/lib/session/next-page';

interface PageBodyProps {
  /** What the tap shows: the page's header, at its final place and size. */
  frame: React.ReactNode;
  /** The page. A function when creating the element would already load its module (`Pages.*`). */
  children: React.ReactNode | (() => React.ReactNode);
}

const DEFERS = Platform.OS === 'android';

export function PageBody({ frame, children }: PageBodyProps) {
  const [ready, setReady] = React.useState(() => !DEFERS || useNextPage.getState().page !== null);

  // This page is here now: its cover, if it has one, can come down.
  React.useEffect(() => {
    uncoverNextPage();
  }, []);

  React.useEffect(() => {
    if (ready) return undefined;
    // The first callback runs before the frame with `frame` is drawn, the
    // second after it.
    let second: number | null = null;
    const first = requestAnimationFrame(() => {
      second = requestAnimationFrame(() => setReady(true));
    });
    return () => {
      cancelAnimationFrame(first);
      if (second !== null) cancelAnimationFrame(second);
    };
  }, [ready]);

  if (!ready) return <>{frame}</>;
  return <>{typeof children === 'function' ? children() : children}</>;
}
