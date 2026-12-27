'use client';

import {
  FileContentRenderer as BaseFileContentRenderer,
  FileSourceProvider,
  type FileSource,
  getFileCategory,
  getLanguageFromExt,
  type FileCategory,
  type FileContentRendererProps,
} from '../../viewer';
import { workspaceFileSource } from '../file-source';

// Re-export the shared helpers/types so existing import sites keep working.
export { getFileCategory, getLanguageFromExt };
export type { FileCategory, FileContentRendererProps };

/**
 * The shared file viewer, bound to the live sandbox workspace, or to `source`
 * (an embedded child session's read-only files) when one is given.
 */
export function FileContentRenderer({ source = workspaceFileSource, ...props }: FileContentRendererProps & { source?: FileSource }) {
  return (
    <FileSourceProvider value={source}>
      <BaseFileContentRenderer key={source.id} {...props} />
    </FileSourceProvider>
  );
}
