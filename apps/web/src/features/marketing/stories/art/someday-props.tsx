/**
 * Art module for "The someday list": the DOM shades over the kitchen canvas.
 * The handover itself (the photo of the list and the line written under it)
 * is drawn on the canvas by `someday-scene.ts`, in the scene's own paper and
 * pencil, so nothing here looks like a screen. The scene drives every
 * opacity. Raw colors live here by design (graphic-elements.md).
 */

/** The shades over the scene: the night's vignette, the camera flash, and the night and morning scrims that keep the captions readable. */
export function SomedayShades() {
  return (
    <>
      <div
        data-part="vignette"
        aria-hidden
        className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle_at_50%_42%,rgba(0,0,0,0)_30vmax,rgba(0,0,0,.5)_85vmax)]"
      />
      <div
        data-part="flash"
        aria-hidden
        className="pointer-events-none absolute inset-0 bg-[#fffaf0] opacity-0"
      />
      <div
        data-part="scrim-night"
        aria-hidden
        className="pointer-events-none absolute inset-0 bg-[linear-gradient(to_top,rgba(10,8,6,.92),rgba(10,8,6,0)_40%)]"
      />
      <div
        data-part="scrim-day"
        aria-hidden
        className="pointer-events-none absolute inset-0 bg-[linear-gradient(to_top,rgba(244,243,239,.97),rgba(244,243,239,.92)_24%,rgba(244,243,239,0)_55%)] opacity-0"
      />
    </>
  );
}

/** The morning light behind the last frame's words, so they read over the kitchen. */
export function SomedayGlow() {
  return (
    <div
      aria-hidden
      className="pointer-events-none absolute -inset-x-[16%] -inset-y-[22%] -z-10 bg-[radial-gradient(closest-side,rgba(244,243,239,.94),rgba(244,243,239,.6)_55%,rgba(244,243,239,0))]"
    />
  );
}
