/**
 * @kortix/ui/file-viewer — The single, surface-agnostic file content renderer.
 *
 * The renderer is presentation-only. Each surface (a live session's sandbox
 * files in `files/runtime`, a project's git-ref view in `files/project`)
 * provides data access through a <FileSourceProvider>. See ./file-source.
 */
export { FileContentRenderer } from './file-content-renderer';
export type { FileContentRendererProps } from './file-content-renderer';
export { FilePreviewModal } from './file-preview-modal';
export type { FilePreviewModalProps, FilePreviewState } from './file-preview-modal';
export { FILE_SAVE_SUGGESTED, FileSourceProvider, useFileSource } from './file-source';
export { FileAnnotationsProvider, useFileAnnotations } from './file-annotations';
export type {
  BinaryBlobResult,
  FileContent,
  FileContentResult,
  FilePatch,
  FilePatchHunk,
  FileSource,
  ListedRefusal,
} from './file-source';
export { HTML_PREVIEW_IFRAME_CLASS, HtmlPreview } from './html-preview';
export { PreviewFitProvider, isUsableIntrinsicSize } from './preview-fit';
export { SaveAsPdfButton } from './save-as-pdf-button';
export { framePolicy, getFileCategory, getLanguageFromExt } from './preview-policy';
export type { FileCategory, FrameContent, FramePolicy } from './preview-policy';
export { FileViewer } from './file-viewer';
export { InPanelTabProvider, useInPanelTab } from './in-panel-tab';
export { useOverPage } from './over-page';
export { DetailSidebarToggle } from './viewer-chrome';
export { PanelWidthButton } from './viewer-actions';
export { type ShowCarouselItem } from '../renderers/show-content-renderer';
