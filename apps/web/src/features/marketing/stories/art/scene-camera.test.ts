/**
 * Pins where each scroll story's camera looks, through the real scenes: their
 * own keys, their own `resize`, on a wide and a narrow stage. A row is
 * `[t, x, y, z]`: at story time `t` the camera looks at the world point (x, y)
 * at zoom `z`. The rows cover zooms in and out, a held zoom, a key itself, and `t`
 * before the first key and after the last.
 */
import { expect, test } from 'bun:test';
import { Window } from 'happy-dom';

import type { Part, Parts, Scene } from '../engine/scroll-story';
import { ownRoof } from '../own-roof/content';
import { someday } from '../someday/content';
import { createCloseTheLidScene } from './close-the-lid-scene';
import { createGoHomeScene } from './go-home-scene';
import { createOwnRoofScene } from './own-roof-scene';
import { createSomedayScene } from './someday-scene';

type Row = readonly [t: number, x: number, y: number, z: number];

const win = new Window();
/** The transforms the scene set since the last reset: `[a, b, c, d, e, f]`. */
let transforms: number[][] = [];
const context = new Proxy<Record<string, unknown>>(
  {
    setTransform: (...m: number[]) => transforms.push(m),
    measureText: () => ({ width: 10 }),
    createLinearGradient: () => ({ addColorStop() {} }),
    createRadialGradient: () => ({ addColorStop() {} }),
  },
  { get: (target, name) => (name in target ? Reflect.get(target, name) : () => {}) },
);
Object.assign(globalThis, {
  document: win.document,
  getComputedStyle: win.getComputedStyle.bind(win),
  Path2D: new Proxy(class {}, {
    construct: () => new Proxy({}, { get: () => () => {} }),
  }),
});
Object.defineProperty(win.HTMLCanvasElement.prototype, 'getContext', { value: () => context });

const CANVASES = new Set(['city', 'night', 'house', 'kitchen']);
/** Finds the part in the document, and adds it the first time a scene asks. */
const part: Part = <T extends Element>(name: string): T => {
  const found = document.querySelector<T>(`[data-part="${name}"]`);
  if (found) return found;
  const el = document.createElement(CANVASES.has(name) ? 'canvas' : 'div');
  el.dataset.part = name;
  document.body.append(el);
  return part<T>(name);
};
const parts: Parts = () => [];
const onTheme = () => {};

const STAGES = { wide: [1440, 900], narrow: [390, 844] } as const;
/** `eye`: how far down the stage the camera's point sits, as a share of the height. */
const STORIES: Record<string, { make: () => Scene; eye: number; wide: Row[]; narrow: Row[] }> = {
  'go-home': {
    make: () => createGoHomeScene(part, parts, { outcome: 'An outcome.', onTheme }),
    eye: 0.5,
    wide: [
      [-1, 800, 470, 1],
      [0.5, 800, 448.411492, 1.086278],
      [1, 800, 430, 1.18],
      [1.4, 800, 364.00895, 4.87082],
      [6.5, 804.75368, 471.383983, 0.952879],
      [7, 1536.340252, 684.377542, 2.216551],
      [8, 1440.337889, 605.741149, 1.70948],
      [12, 880, 230, 0.8],
    ],
    narrow: [
      [-1, 800, 470, 1],
      [0.5, 800, 448.411492, 1.086278],
      [1, 800, 430, 1.18],
      [1.4, 800, 367.552498, 3.858653],
      [6.5, 804.75368, 471.383983, 0.952879],
      [7, 1536.340252, 684.377542, 2.216551],
      [8, 1440.337889, 605.741149, 1.70948],
      [12, 880, 230, 0.8],
    ],
  },
  'close-the-lid': {
    make: () => createCloseTheLidScene(part, parts, { onTheme }),
    eye: 0.5,
    wide: [
      [-1, 797, 620, 5.2],
      [0.7, 802.005828, 629.455453, 6.9103],
      [0.95, 806, 637, 10.4],
      [3.5, 797.905615, 627.443549, 8.129164],
      [5.4, 795.313584, 622, 6.736124],
      [6.4, 826.519187, 601.416458, 1.977524],
      [6.9, 900, 560, 1],
      [12, 880, 452, 1.03],
    ],
    narrow: [
      [-1, 790, 616, 5],
      [0.7, 798.89925, 627.680266, 6.644519],
      [0.95, 806, 637, 10],
      [3.5, 794.770341, 625.710622, 7.705702],
      [5.4, 782.719509, 622, 6.477042],
      [6.4, 784.996388, 604.29638, 1.425514],
      [6.9, 800, 560, 0.62],
      [12, 1000, 440, 0.9],
    ],
  },
  'own-roof': {
    make: () => createOwnRoofScene(part, parts, { art: ownRoof.art }),
    eye: 0.5,
    wide: [
      [-1, 588, 712, 11.25],
      [0.5, 603.481919, 699.439198, 4.808654],
      [2, 867.204034, 508.982753, 1.035098],
      [5.3, 691.523101, 304.097494, 2.694856],
      [6.5, 735, 622, 5.333333],
      [8.5, 601.881305, 693.060832, 3.748292],
      [9.36, 660, 690, 3.789474],
      [12, 740, 222, 1.25],
    ],
    narrow: [
      [-1, 584, 708, 6.301163],
      [0.5, 595.397365, 689.528409, 3.162516],
      [2, 800, 495, 0.884844],
      [5.3, 675.614744, 350.447682, 1.305792],
      [6.5, 726, 604, 3.249037],
      [8.5, 589.467859, 743.675367, 2.24308],
      [9.36, 640, 690, 1.80816],
      [12, 700, 256, 0.884844],
    ],
  },
  someday: {
    make: () => createSomedayScene(part, parts, { copy: someday, onTheme }),
    eye: 0.42,
    wide: [
      [-1, 316, 484, 4.42623],
      [1, 316.380513, 487.853846, 3.656598],
      [2.9, 689.983461, 485.905392, 1.052474],
      [3.1, 950, 476, 0.830769],
      [4.46, 340, 484, 4.42623],
      [6.6, 1216.492627, 387.106172, 1.232376],
      [7.5, 1223.27945, 371.752116, 1.335887],
      [12, 930, 135, 0.8],
    ],
    narrow: [
      [-1, 316, 484, 3.898845],
      [1, 316.340125, 488.401253, 3.003647],
      [2.9, 866.434746, 476.454901, 1.18466],
      [3.05, 990, 470, 1.134209],
      [4.46, 316, 487.336523, 3.715381],
      [6.6, 1339.787211, 350.106394, 1.158288],
      [7.5, 1091.057258, 400.487731, 1.050508],
      [12, 330, 99, 0.891165],
    ],
  },
};

for (const [slug, story] of Object.entries(STORIES)) {
  for (const stage of ['wide', 'narrow'] as const) {
    test(`${slug}: the camera at its keys and between them, ${stage} stage`, () => {
      const [W, H] = STAGES[stage];
      const S = Math.max(W / 1600, H / 900);
      const scene = story.make();
      scene.resize?.(W, H, 1);
      for (const [t, x, y, z] of story[stage]) {
        transforms = [];
        scene.draw({ t, raw: t, W, H, DPR: 1, reduced: false });
        const k = z * S;
        const want = [k, 0, 0, k, W / 2 - x * k, H * story.eye - y * k];
        const hit = transforms.some((m) => m.every((v, i) => Math.abs(v - want[i]) < 0.01));
        expect({ t, hit }).toEqual({ t, hit: true });
      }
    });
  }
}
