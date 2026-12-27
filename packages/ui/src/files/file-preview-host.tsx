'use client';

import { lazy, Suspense } from 'react';

import { useFilePreviewRequested } from '../internal/stores/file-preview-requested';

// The viewer pulls CodeMirror, KaTeX, Shiki and the diff renderer. It loads on
// the first open, never with the page. See `file-preview-dialog.tsx`.
const FilePreviewDialog = lazy(() =>
  import('./file-preview-dialog').then((mod) => ({ default: mod.FilePreviewDialog })),
);

/**
 * The file preview for a page with no session side panel: one flag, and the
 * dialog code on the first open. The dialog renders nothing while it is closed.
 * Mount it once.
 */
export function FilePreviewHost() {
  if (!useFilePreviewRequested()) return null;
  return (
    <Suspense fallback={null}>
      <FilePreviewDialog />
    </Suspense>
  );
}
