/**
 * Art module for the "under your own roof" story: the shades over the canvas.
 * A dusk scrim under the captions, a deeper one the scene fades in when the
 * camera is close on one room, and the night glow behind the last frame's
 * words. Raw colors live here by design (graphic-elements.md).
 */

/** The scrims that keep the captions readable over the canal and the lit rooms. The scene sets both opacities. */
export function RoofShades() {
  return (
    <>
      <div
        data-part="scrim"
        aria-hidden
        className="pointer-events-none absolute inset-0 bg-[linear-gradient(to_top,rgba(8,10,14,.88),rgba(8,10,14,.5)_20%,rgba(8,10,14,0)_44%)]"
      />
      <div
        data-part="scrim-deep"
        aria-hidden
        className="pointer-events-none absolute inset-0 bg-[linear-gradient(to_top,rgba(8,10,14,.86),rgba(8,10,14,.6)_22%,rgba(8,10,14,0)_40%)] opacity-0"
      />
    </>
  );
}

/** The night sky behind the last frame's words, so they read over the roof. */
export function RoofNightGlow() {
  return (
    <div
      aria-hidden
      className="pointer-events-none absolute -inset-x-[16%] -inset-y-[22%] -z-10 bg-[radial-gradient(closest-side,rgba(6,8,12,.78),rgba(6,8,12,0))]"
    />
  );
}
