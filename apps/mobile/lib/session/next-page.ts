/**
 * The page a drawer row is opening, while the Android drawer still slides away.
 * `NextPageCover` draws its header; `PageBody` skips its own header-first step
 * while the cover does that job.
 */
import { create } from 'zustand';

export interface NextPage {
  /** `page`: a drawer page's large title. `thread`: a session's header. `sheet`: Settings. */
  kind: 'page' | 'thread' | 'sheet';
  title: string;
}

/** Frames until a page that has just mounted has drawn its own header. */
const FRAMES_UNTIL_DRAWN = 2;

/** A page that was already open changes nothing: the cover then comes down after this long. */
const ALREADY_OPEN_MS = 300;

/** The longest a cover waits for the page that took the focus to be on screen. */
const NEVER_SHOWN_MS = 1_000;

export const useNextPage = create<{ page: NextPage | null }>(() => ({ page: null }));

export function coverWithNextPage(page: NextPage): void {
  useNextPage.setState({ page });
}

let fallback: ReturnType<typeof setTimeout> | null = null;

/** Take down the cover that is up now, unless another tap has put up its own by then. */
function uncoverAfter(ms: number): void {
  const shown = useNextPage.getState().page;
  if (fallback) clearTimeout(fallback);
  fallback = setTimeout(() => {
    fallback = null;
    if (useNextPage.getState().page === shown) useNextPage.setState({ page: null });
  }, ms);
}

/**
 * The opened page calls this once it has mounted: the cover comes down when it
 * has drawn. Not for Settings: it is a screen of its own that is up later than
 * its mount (`nextPageShown`).
 */
export function uncoverNextPage(): void {
  const shown = useNextPage.getState().page;
  if (!shown || shown.kind === 'sheet') return;
  let frames = FRAMES_UNTIL_DRAWN;
  const tick = () => {
    // Another tap put its own cover up: that one takes it down.
    if (useNextPage.getState().page !== shown) return;
    frames -= 1;
    if (frames <= 0) useNextPage.setState({ page: null });
    else requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

/**
 * Right after navigating: the cover comes down even when no page opens. A timer,
 * not frames: a page still being built holds the JS thread, and the timer with it.
 */
export function uncoverIfAlreadyOpen(): void {
  if (useNextPage.getState().page) uncoverAfter(ALREADY_OPEN_MS);
}

/** Another route took the focus: its screen is on the way, so the cover waits for it. */
export function nextPageFocused(): void {
  if (useNextPage.getState().page) uncoverAfter(NEVER_SHOWN_MS);
}

/** The focused route's screen is up. A page built ahead of its tap has its content on it already. */
export function nextPageShown(): void {
  if (useNextPage.getState().page) useNextPage.setState({ page: null });
}
