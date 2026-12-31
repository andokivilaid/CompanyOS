/**
 * Marks the page while the primary mouse button is held and moves. `theme.css` then lays out
 * everything `content-visibility: auto` would skip.
 *
 * Chromium stops the whole page ("crashed", exit 5) when a drag selects text and the element
 * under the pointer became skipped after the hit test of that same event: a check in
 * `HitTestResult::GetPosition`. A scroll during the drag is enough. This listener runs between
 * the hit test and the selection, so nothing is skipped when the check runs. Still in Chromium 156.
 *
 * @returns stops marking
 */
export function markMouseDrag(): (() => void) | undefined {
  if (typeof document === 'undefined') return undefined; // a renderer without a page
  const root = document.documentElement;
  // The first move without the button ends it: a drag released outside the window sends no `mouseup`.
  const onMove = (event: MouseEvent) => root.toggleAttribute('data-mouse-drag', (event.buttons & 1) === 1);
  window.addEventListener('mousemove', onMove, { capture: true, passive: true });
  return () => {
    window.removeEventListener('mousemove', onMove, { capture: true });
    root.removeAttribute('data-mouse-drag');
  };
}
