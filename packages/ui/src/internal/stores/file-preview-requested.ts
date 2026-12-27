import { create } from 'zustand';

/**
 * True once a file preview opened in this document. `FilePreviewHost` mounts on
 * every page and reads this alone, so a page that opens no file loads neither
 * the preview store (which reaches the session panel's stores) nor the dialog.
 */
export const useFilePreviewRequested = create(() => false);
