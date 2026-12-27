/**
 * The iframe sandbox. It allows same-origin; the content server's CSP sandbox
 * decides: an opaque origin on the API host, the page's own origin on the
 * dedicated content host (ARTIFACT_CONTENT_URL), where embedded players work.
 */
export const ARTIFACT_IFRAME_SANDBOX =
  'allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads';

/** Features an embedded player in the page may use. */
export const ARTIFACT_FRAME_ALLOW =
  'fullscreen; clipboard-write; autoplay; encrypted-media; picture-in-picture';

/** Artifact frames share the Apps frame pool (`@kortix/ui/apps`); their keys start with this. */
export const ARTIFACT_FRAME_PREFIX = 'artifact:';

/** One pooled frame per artifact state: a save (`updated_at`) or an old version gets its own. */
export function artifactFrameKey(
  artifact: { artifact_id: string; updated_at: string },
  version?: string | null,
): string {
  return `${ARTIFACT_FRAME_PREFIX}${artifact.artifact_id}:${version ?? artifact.updated_at}`;
}

/**
 * Print a doc to PDF without leaving the page: its print view (`?print=1`)
 * loads in a hidden frame and opens the print dialog for that frame alone. The
 * page posts `artifact-printed` after the dialog closes; the frame then goes.
 */
/** What a print reports: the dialog is about to open, or the page never loaded. */
export interface PrintArtifactEvents {
  onOpening?: () => void;
  onFailed?: () => void;
}

/** No load in this long: the print failed. */
const PRINT_LOAD_TIMEOUT_MS = 45_000;
/** A page served before `artifact-print-opening` existed: its dialog is up within this of its load. */
const PRINT_OPEN_FALLBACK_MS = 10_000;

export function printArtifact(viewUrl: string, events: PrintArtifactEvents = {}): void {
  const frame = document.createElement('iframe');
  frame.setAttribute('sandbox', ARTIFACT_IFRAME_SANDBOX);
  frame.setAttribute('aria-hidden', 'true');
  frame.tabIndex = -1;
  frame.style.cssText =
    'position:fixed;right:0;bottom:0;width:1px;height:1px;border:0;opacity:0;pointer-events:none';
  let settled = false;
  const timers: number[] = [];
  // Once: the dialog opened (or failed); later reports change nothing.
  const settle = (outcome: 'opening' | 'failed') => {
    if (settled) return;
    settled = true;
    for (const timer of timers) window.clearTimeout(timer);
    if (outcome === 'opening') events.onOpening?.();
    else events.onFailed?.();
  };
  const cleanup = () => {
    settle('opening');
    window.removeEventListener('message', onMessage);
    frame.remove();
  };
  const onMessage = (event: MessageEvent) => {
    if (event.source !== frame.contentWindow) return;
    const kortix = (event.data as { kortix?: string } | null)?.kortix;
    if (kortix === 'artifact-print-opening') settle('opening');
    if (kortix === 'artifact-printed') cleanup();
  };
  window.addEventListener('message', onMessage);
  timers.push(
    window.setTimeout(() => {
      settle('failed');
      frame.remove();
    }, PRINT_LOAD_TIMEOUT_MS),
  );
  frame.addEventListener('load', () => {
    for (const timer of timers) window.clearTimeout(timer);
    timers.push(window.setTimeout(() => settle('opening'), PRINT_OPEN_FALLBACK_MS));
  });
  // A dialog left open past this still prints; the frame is only cleanup.
  window.setTimeout(cleanup, 10 * 60_000);
  frame.src = `${viewUrl}?print=1`;
  document.body.appendChild(frame);
}

/** The artifact an app link names. Lives in the SDK so every host parses links the same way. */
export { parseArtifactUrl } from '@kortix/sdk';
