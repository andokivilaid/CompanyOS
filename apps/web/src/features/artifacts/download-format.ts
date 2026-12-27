import type { ArtifactDownloadFormat } from '@kortix/ui/artifacts';
import {
  FileCsvIcon,
  FileDocIcon,
  FileHtmlIcon,
  FileMdIcon,
  FilePdfIcon,
  FilePptIcon,
  FileXlsIcon,
} from '@phosphor-icons/react';

/** The glyph of a Download menu row, by the format it saves. */
export const DOWNLOAD_FORMAT_ICON: Record<ArtifactDownloadFormat, typeof FilePdfIcon> = {
  pptx: FilePptIcon,
  pdf: FilePdfIcon,
  xlsx: FileXlsIcon,
  csv: FileCsvIcon,
  docx: FileDocIcon,
  md: FileMdIcon,
  html: FileHtmlIcon,
};
