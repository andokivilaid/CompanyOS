/**
 * The small math every story scene uses. A scene is a pure function of one
 * number, `t` (story units, one per screen of scroll), so these helpers turn
 * `t` into fades, eases, positions and colors. No state, no colors of its own.
 */

export const clamp = (v: number, a = 0, b = 1) => Math.min(b, Math.max(a, v));

/** 0 before `a`, 1 after `b`, linear between. */
export const ramp = (t: number, a: number, b: number) => clamp((t - a) / (b - a));

/** Cubic ease in and out. */
export const ease = (x: number) => (x < 0.5 ? 4 * x * x * x : 1 - (-2 * x + 2) ** 3 / 2);

export const lerp = (a: number, b: number, k: number) => a + (b - a) * k;

/** Fades in over `fade` after `a` and out over `fade` before `b`: how long a thing is on screen. */
export const span = (t: number, a: number, b: number, fade = 0.1) =>
  ramp(t, a, a + fade) * (1 - ramp(t, b - fade, b));

/** A value keyed by `t`: `[t, value]` pairs in order, linear between them. */
export function piecewise(pts: readonly (readonly [number, number])[], t: number) {
  const first = pts[0]!;
  if (t <= first[0]) return first[1];
  for (let i = 1; i < pts.length; i++) {
    const [b, vb] = pts[i]!;
    if (t <= b) {
      const [a, va] = pts[i - 1]!;
      return lerp(va, vb, (t - a) / (b - a));
    }
  }
  return pts[pts.length - 1]![1];
}

export type Cam = { x: number; y: number; z: number };

/** The camera between two keys. Zoom moves on a log scale and keeps the zoom target gliding to the center. */
export function cameraAt(
  keys: readonly (readonly [t: number, x: number, y: number, z: number])[],
  t: number,
): Cam {
  let i = 1;
  while (i < keys.length - 1 && t > keys[i]![0]) i++;
  const A = keys[i - 1]!,
    B = keys[i]!;
  const k = ease(clamp((t - A[0]) / (B[0] - A[0])));
  const z = Math.exp(lerp(Math.log(A[3]), Math.log(B[3]), k));
  const an = B[3] >= A[3] ? B : A;
  const ox = lerp((an[1] - A[1]) * A[3], (an[1] - B[1]) * B[3], k);
  const oy = lerp((an[2] - A[2]) * A[3], (an[2] - B[2]) * B[3], k);
  return { x: an[1] - ox / z, y: an[2] - oy / z, z };
}

const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));

/** Mix `base` (`#rrggbb`) toward each stop in turn, by that stop's weight. */
export function mix(base: string, stops: readonly (readonly [string, number])[]) {
  let c = rgb(base);
  for (const [hex, k] of stops) {
    const n = rgb(hex);
    c = c.map((v, i) => lerp(v, n[i] ?? v, k));
  }
  return `rgb(${c.map(Math.round).join(',')})`;
}

/** A seeded random source: the same seed draws the same scene on the server and in every browser. */
export function seeded(seed: number) {
  let s = seed;
  return () => (s = (s * 16807) % 2147483647) / 2147483647;
}
