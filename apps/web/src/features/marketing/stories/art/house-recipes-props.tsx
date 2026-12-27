/**
 * Art module for "House recipes": the DOM shades over the table canvas. The
 * table, the box and every card are drawn on the canvas by
 * `house-recipes-scene.ts`; these keep the captions and the last frame
 * readable. Raw colors live here by design (graphic-elements.md).
 */

/** The table's vignette, and the scrim that keeps the captions readable over the wood. */
export function RecipeShades() {
  return (
    <>
      <div
        aria-hidden
        className="pointer-events-none absolute inset-0 bg-[radial-gradient(ellipse_at_50%_40%,rgba(0,0,0,0)_45%,rgba(10,7,5,.42)_100%)]"
      />
      <div
        aria-hidden
        className="pointer-events-none absolute inset-0 bg-[linear-gradient(to_top,rgba(14,10,7,.95),rgba(14,10,7,.84)_18%,rgba(14,10,7,0)_42%)]"
      />
    </>
  );
}

/** The dark behind the last frame's words, so they read over the floor and its lines. */
export function HearthShade() {
  return (
    <div
      aria-hidden
      className="pointer-events-none absolute -inset-x-[22%] -inset-y-[34%] -z-10 bg-[radial-gradient(closest-side,rgba(14,10,7,.96),rgba(14,10,7,.86)_50%,rgba(14,10,7,0))]"
    />
  );
}
