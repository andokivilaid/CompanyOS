/**
 * The app's error screen. A file of its own: with one specifier for both, Babel
 * merges the re-export in `app/_layout.tsx` with the side-effect import that
 * installs the hooks, and inline requires delay the two together.
 */
import { ErrorBoundary as RouteErrorBoundary, type ErrorBoundaryProps } from 'expo-router';
import React, { useEffect } from 'react';

import { report } from '.';

/** expo-router's error screen, which also reports the render error it shows. */
export function ErrorBoundary(props: ErrorBoundaryProps) {
  useEffect(() => void report?.(props.error, 'render'), [props.error]);
  return <RouteErrorBoundary {...props} />;
}
