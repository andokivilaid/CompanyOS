/** The glyph of each Library kind and of one artifact: the Library, its filter pill and the Inbox. */
import type { Artifact } from '@kortix/sdk';

import { artifactKind, type LibraryKind } from '@/lib/artifacts/artifacts';
import {
  AppWindowIcon,
  BooksIcon,
  BrowserIcon,
  FilePdfIcon,
  FileTextIcon,
  HashIcon,
  PresentationChartIcon,
  TableIcon,
} from '@/lib/icons';

type IconType = typeof FileTextIcon;

export const KIND_ICONS: Record<LibraryKind, IconType> = {
  all: BooksIcon,
  doc: FileTextIcon,
  slides: PresentationChartIcon,
  sheet: TableIcon,
  page: BrowserIcon,
  canvas: HashIcon,
  app: AppWindowIcon,
};

/** The glyph of one artifact: its own kind's, a PDF its own. */
export function artifactIcon(artifact: Pick<Artifact, 'kind' | 'type' | 'entry'>): IconType {
  const kind = artifactKind(artifact);
  return kind === 'pdf' ? FilePdfIcon : KIND_ICONS[kind];
}
