/**
 * The in-session preview sheet's state: which sandbox / HTML preview is open.
 *
 * A `show` output's preview row, a running app named under a message, a
 * preview card and the session panel's rows all open HERE — a bottom sheet over the session — instead of the
 * Browser page tab. The Browser page tab replaces the session (`tab-store`
 * `navigateToPage` clears `activeSessionId`), so the reader loses their place
 * and must reopen the session. The sheet leaves the session mounted, so the
 * title row's one-tap X returns to the exact position (KRTX-602).
 *
 * The explicit "open in the full browser" control still opens the Browser page
 * tab; this store only backs the primary tap.
 */

import { create } from 'zustand';

interface ToolPreviewState {
  /** The preview URL to show, or `null` while the sheet is closed. */
  url: string | null;
  /** The sheet title: the tool's label / display title. */
  label: string;
  /** `screenshot`: the URL is a picture of a screen, read again while it shows. */
  kind: 'page' | 'screenshot';
  openPreview: (url: string, label?: string, kind?: 'page' | 'screenshot') => void;
  closePreview: () => void;
}

export const useToolPreviewStore = create<ToolPreviewState>()((set) => ({
  url: null,
  label: '',
  kind: 'page',
  openPreview: (url, label = '', kind = 'page') => set({ url, label, kind }),
  closePreview: () => set({ url: null, label: '', kind: 'page' }),
}));
