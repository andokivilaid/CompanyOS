/**
 * Art module for "The someday list" (/stories/someday): a home kitchen seen
 * from the front at fridge height, drawn on one canvas, and the timeline that
 * drives every part of the stage from the scroll position. Raw colors live
 * here by design (graphic-elements.md, art modules); the brand audit skips
 * `stories/art/`.
 *
 * The story runs on one number, `t`, from 0 to 11: one unit per screen of
 * scroll. Every part reads `t` and nothing else, so the page is the same
 * picture at the same scroll position, forwards or backwards.
 *
 * The world is one kitchen wall in art units (3 units to a centimeter): the
 * fridge on the left, the table under a pendant lamp in the middle, the
 * window over the counter on the right. Behind the window, a town on its own
 * plane moves slower than the room (parallax) and stands on the sill. Agents
 * are the only Kortix blue: each line of the list lifts off the paper as a
 * light, works out there in a lit window all night, and comes back as a
 * finished sheet.
 */
import { clamp, ease, lerp, mix, piecewise, ramp, seeded } from '../engine/motion';
import type { Part, Parts, Scene, Timeline } from '../engine/scroll-story';
import type { StoryTheme } from '../scroll-story';

export type SomedayCopy = {
  list: { title: string; items: readonly string[]; added: string };
  sheets: readonly { item: number; label: string; title: string; note?: string }[];
  /** The line written under the photo of the list, one entry per written line. */
  outcome: readonly string[];
  /** The mark a separate agent leaves on each sheet it checked. */
  reviewed: string;
  months: readonly string[];
};

type Cam = { x: number; y: number; z: number };
type Key = readonly [t: number, x: number, y: number, w: number, h: number];
type Pt = { x: number; y: number };
type Piece = {
  kind: 'sticky' | 'invoice' | 'receipt' | 'photo' | 'drawing' | 'menu' | 'postcard';
  x: number;
  y: number;
  w: number;
  h: number;
  rot: number;
  at: number;
  magnet?: string;
};
type Bldg = { x: number; w: number; top: number; roof: boolean; wins: Pt[] };
type Glow = { p: Pt; r: number; a: number; outside: boolean };

/** Eleven screens: one caption each for eight of them, a wordless night, and the last frame. With reduced motion, the still each one describes. */
export const SOMEDAY_TIMELINE: Timeline = {
  screens: 11,
  captions: [
    [-1, 0.8],
    [0.95, 2.7],
    [2.95, 3.95],
    [4.2, 5.06],
    [5.25, 6.4],
    [8.12, 8.72],
    [8.78, 9.58],
    [9.68, 10.4],
  ],
  rest: [0.3, 2.55, 3.75, 4.87, 5.6, 6.95, 7.3, 8.5, 9.36, 10.3, 10.95],
  final: 10.55,
};

const WARM = '246,238,220';
const BLUE = '0,153,255';
const FLOOR = 780;
/** Where the world point the camera looks at sits on screen, as a share of the height: above the captions. */
const AY = 0.42;
/** The fridge, the list on its door, the magnetic calendar, the window opening, the lamp. */
const FR = { x0: 190, x1: 470, y0: 226 };
const LIST = { x: 316, y: 482, w: 86, h: 112, rot: -0.03 };
const CAL = { x: 236, y: 488, w: 52, h: 62, rot: 0.025 };
const WIN = { x0: 1220, x1: 1480, y0: 205, y1: 468 };
const WX = 1350;
const LAMP = 840;
/** The year on the fridge: the calendar turns from January to December between these two times. */
const YEAR = [0.62, 2.42] as const;
/** The morning sheets hang in a row on the freezer door, each from its own magnet, clear of the handle (x 450). */
const SHEET = { w: 68, h: 90 };
const SHEET_AT: readonly [number, number, number][] = [
  [250, 304, -0.03],
  [326, 302, 0.02],
  [402, 305, -0.015],
];
/** The town behind the window: it pans at this share of the room's motion, and zooms at this share. */
const DEPTH_X = 0.7;
const DEPTH_Z = 0.6;
/** Where the agents' windows sit in the town, so the lights reach them in the wide shot and the close-up alike. */
const TOWN_X = 1385;
/** Item lines on the list, in its own frame (origin at its center). */
const LINE_Y = (i: number) => -17 + i * 10.6;
const BOX_X = -36;
const TEXT_X = -27;
const MAX_W = LIST.w / 2 - TEXT_X - 4;
/** Where each light waits after it lifts off its line: just right of the paper, at its own line's height. */
const HOVER_X = [50, 63, 54, 66, 51, 61] as const;
/** How far a line's words rise off the paper before they condense into a light. */
const RISE = 6.5;
/** The photo of the list shows this many art units around it. */
const CROP = 132;

/** The camera on a wide screen: [t, x, y, w, h], the world box to fit. */
const WIDE_KEYS: readonly Key[] = [
  [0, 316, 484, 96, 122],
  [0.62, 316, 485, 90, 115],
  [1.5, 318, 500, 220, 250],
  [2.6, 320, 500, 228, 258],
  [3.1, 950, 476, 1500, 650],
  [3.9, 940, 478, 1460, 632],
  [4.28, 316, 484, 96, 122],
  [4.36, 316, 484, 96, 122],
  [4.56, 364, 484, 96, 122],
  [4.98, 364, 484, 96, 122],
  [5.14, 316, 484, 96, 122],
  [5.6, 328, 482, 110, 130],
  [6.02, 950, 476, 1500, 650],
  [6.34, 960, 468, 1470, 640],
  [6.86, 1350, 345, 330, 300],
  [7.3, 1350, 345, 320, 292],
  [7.72, 900, 440, 1380, 620],
  [8.1, 326, 318, 268, 120],
  [9.46, 326, 318, 268, 120],
  [9.84, 316, 486, 96, 124],
  [10.3, 316, 488, 94, 122],
  [10.85, 930, 135, 1620, 300],
];
/** The camera on a narrow screen: it follows the action instead of showing the whole kitchen. */
const NARROW_KEYS: readonly Key[] = [
  [0, 316, 484, 96, 122],
  [0.62, 316, 485, 92, 116],
  [1.5, 318, 505, 236, 270],
  [2.6, 320, 505, 246, 280],
  [3.05, 990, 470, 330, 420],
  [3.35, 984, 470, 320, 410],
  [3.6, 980, 470, 312, 400],
  [4.32, 316, 484, 96, 122],
  [4.4, 316, 484, 96, 122],
  [4.6, 316, 530, 150, 210],
  [4.98, 316, 530, 150, 210],
  [5.14, 316, 484, 96, 122],
  [5.6, 330, 482, 124, 130],
  [5.84, 480, 420, 360, 440],
  [6.05, 900, 360, 380, 460],
  [6.3, 1320, 360, 380, 460],
  [6.86, 1350, 345, 290, 290],
  [7.3, 1350, 345, 280, 280],
  [7.62, 1000, 420, 380, 460],
  [7.9, 620, 380, 380, 460],
  [8.1, 250, 304, 98, 120],
  [8.9, 250, 304, 98, 120],
  [8.96, 326, 304, 98, 120],
  [9.1, 326, 304, 98, 120],
  [9.16, 402, 306, 98, 120],
  [9.5, 402, 306, 98, 120],
  [9.84, 316, 486, 96, 124],
  [10.3, 316, 488, 94, 122],
  [10.85, 330, 99, 420, 300],
];

/* The clock, in minutes after 6:00 p.m., once the year has gone by. */
const MINUTES: [number, number][] = [
  [2.7, 341],
  [3.95, 352],
  [5.05, 356],
  [6.35, 364],
  [7.3, 768],
  [7.75, 778],
  [10.55, 801],
];

/** `mix` takes `#rrggbb`; this turns its own `rgb()` output back into one. */
const hex = (c: string) =>
  `#${(c.match(/\d+/g) ?? [])
    .slice(0, 3)
    .map((v) => Number(v).toString(16).padStart(2, '0'))
    .join('')}`;
/** An `rgb()` color at an alpha. */
const alpha = (c: string, a: number) =>
  c.replace('rgb(', 'rgba(').replace(')', `,${a.toFixed(3)})`);

/** One quadratic Bézier point. */
const bez = (a: number, c: number, b: number, k: number) =>
  (1 - k) * (1 - k) * a + 2 * (1 - k) * k * c + k * k * b;

/** The calendar's month at `t`: the page on top (`m`), how far the year is into it (`f`), and the month a viewer reads (`shown`). */
function monthAt(t: number) {
  const yr = ramp(t, YEAR[0], YEAR[1]) * 11;
  const m = Math.min(11, Math.floor(yr + 0.0001));
  const f = m >= 11 ? 1 : yr - m;
  const lift = m > 0 && f < 0.6 ? ease(clamp(f / 0.6)) : 1;
  return { m, lift, shown: lift < 0.5 ? m - 1 : m };
}

/** One line of the list, from its glow to its light coming home: every time it reads. */
const flyOut = (i: number) => {
  const glow = 5.14 + i * 0.035;
  const lift = glow + 0.05;
  const free = lift + 0.14;
  const hover = free + 0.08;
  const go = 5.64 + i * 0.035;
  const win = go + 0.4;
  return { glow, lift, free, hover, go, win, end: win + 0.22 };
};
/** When sheet `j` goes back into its box on the list, after you approve it. */
const homeAt = (j: number) => 9.56 + j * 0.06;
/** When a separate agent checks sheet `j`. */
const reviewAt = (j: number) => 8.14 + j * 0.06;

/** The clutter that piles up around the list over the year. */
const PIECES: readonly Piece[] = [
  { kind: 'drawing', x: 238, y: 412, w: 52, h: 40, rot: -0.05, at: 0.72, magnet: '#c9a24a' },
  { kind: 'photo', x: 404, y: 420, w: 42, h: 50, rot: 0.06, at: 0.86, magnet: '#3b3733' },
  { kind: 'sticky', x: 357, y: 434, w: 26, h: 26, rot: 0.13, at: 1.02 },
  { kind: 'invoice', x: 402, y: 506, w: 40, h: 52, rot: 0.08, at: 1.2, magnet: '#3b3733' },
  { kind: 'receipt', x: 236, y: 560, w: 17, h: 52, rot: -0.12, at: 1.42 },
  { kind: 'postcard', x: 410, y: 612, w: 48, h: 32, rot: -0.07, at: 1.66, magnet: '#b5654b' },
  { kind: 'menu', x: 320, y: 636, w: 40, h: 62, rot: -0.04, at: 1.92, magnet: '#b5654b' },
];

function buildTown() {
  const rnd = seeded(29);
  const town: Bldg[] = [];
  for (let x = WX - 560; x < WX + 640;) {
    const roof = rnd() < 0.55;
    const w = roof ? lerp(50, 80, rnd()) : lerp(44, 96, rnd());
    const top = roof ? lerp(372, 410, rnd()) : lerp(330, 398, rnd());
    const b: Bldg = { x, w, top, roof, wins: [] };
    for (let y = top + 10; y < 476; y += 15) {
      for (let wx = x + 8; wx < x + w - 11; wx += 13) b.wins.push({ x: wx, y });
    }
    town.push(b);
    x += w + lerp(2, 14, rnd());
  }
  // Six windows near the middle of the view become the agents' computers for the night: clear of the mullion and the plant on the sill in the close-up.
  const near = town
    .flatMap((b) => b.wins)
    .filter(
      (w) =>
        Math.abs(w.x - TOWN_X) < 90 &&
        w.x < 1418 &&
        (w.x + 5 < 1343 || w.x > 1357) &&
        w.y > 372 &&
        w.y < 446,
    );
  const targets: Pt[] = [];
  for (const dx of [-58, 30, -22, 14, -4, -44]) {
    let best: Pt | null = null;
    let bestScore = Infinity;
    for (const w of near) {
      if (targets.includes(w)) continue;
      const score = Math.abs(w.x - (TOWN_X + dx)) + Math.abs(w.y - 408) * 0.6;
      if (score < bestScore) {
        best = w;
        bestScore = score;
      }
    }
    targets.push(best ?? { x: TOWN_X + dx, y: 408 });
  }
  const warm = new Set(town.flatMap((b) => b.wins).filter(() => rnd() < 0.06));
  const stars = Array.from({ length: 80 }, () => ({
    x: WX - 420 + rnd() * 900,
    y: 110 + rnd() * 260,
    r: 0.6 + rnd() * 1.1,
    a: 0.3 + rnd() * 0.6,
  }));
  return { town, targets, warm, stars };
}

/** Hand-drawn boxes: four slightly uneven corners each, one seeded draw. */
function buildBoxes(n: number) {
  const rnd = seeded(5);
  return Array.from({ length: n }, () => Array.from({ length: 8 }, () => (rnd() - 0.5) * 0.9));
}

/** A radial sprite, drawn once: the light every agent is, or a soft haze with no core. */
function sprite(stops: readonly [number, string][]) {
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const g2 = c.getContext('2d');
  if (g2) {
    const g = g2.createRadialGradient(64, 64, 0, 64, 64, 64);
    for (const [k, color] of stops) g.addColorStop(k, color);
    g2.fillStyle = g;
    g2.fillRect(0, 0, 128, 128);
  }
  return c;
}

export function createSomedayScene(
  part: Part,
  _parts: Parts,
  opts: { copy: SomedayCopy; onTheme: (theme: StoryTheme) => void },
): Scene {
  const canvas = part<HTMLCanvasElement>('kitchen');
  const ctx = canvas.getContext('2d');
  if (!ctx) return { draw() {} };
  const c2 = ctx;
  const flash = part('flash');
  const status = part('status');
  const scrimNight = part('scrim-night');
  const scrimDay = part('scrim-day');
  const vignette = part('vignette');

  const { list, sheets, outcome, reviewed, months } = opts.copy;
  const { town, targets, warm, stars } = buildTown();
  const boxes = buildBoxes(list.items.length + 1);
  const angles = (() => {
    const rnd = seeded(17);
    return list.items.map(() => (rnd() - 0.5) * 0.035);
  })();
  /** For each line of the list, the sheet that brings it home approved, if one does. */
  const approvedSheet = list.items.map((_, i) => sheets.findIndex((s) => s.item === i && !s.note));
  const family = getComputedStyle(canvas).fontFamily || 'sans-serif';
  const widths = new Map<string, number>();

  // The light every agent is: a white core in a Kortix-blue halo. The haze is the same blue with no core, for glows that spread along a line.
  const light = sprite([
    [0, 'rgba(255,255,255,1)'],
    [0.1, `rgba(${BLUE},1)`],
    [0.32, `rgba(${BLUE},.38)`],
    [1, `rgba(${BLUE},0)`],
  ]);
  const haze = sprite([
    [0, `rgba(${BLUE},.9)`],
    [0.5, `rgba(${BLUE},.3)`],
    [1, `rgba(${BLUE},0)`],
  ]);

  let W = 0,
    H = 0,
    DPR = 1,
    S = 1,
    narrow = false;
  let keys: [number, number, number, number][] = [];
  let lastTheme: StoryTheme | '' = '';
  let last: { t: number; reduced: boolean } | null = null;
  /** The light in the room this frame: how far the lamp is off, the cool of dawn, the day. */
  const tone = { off: 0, cool: 0, day: 0 };
  /** A room color: its night value `n`, darker with the lamp off, cool at dawn, `d` by day. */
  const col = (n: string, d: string) =>
    mix(n, [
      ['#050506', tone.off * 0.55],
      ['#2f3a4e', tone.cool],
      [d, tone.day],
    ]);

  /** A point on the list, in the world. */
  const onList = (lx: number, ly: number): Pt => {
    const cs = Math.cos(LIST.rot),
      sn = Math.sin(LIST.rot);
    return { x: LIST.x + lx * cs - ly * sn, y: LIST.y + lx * sn + ly * cs };
  };
  const boxAt = (i: number) => onList(BOX_X + 2.2, LINE_Y(i) - 1.9);

  function resize(w: number, h: number, dpr: number) {
    W = w;
    H = h;
    DPR = dpr;
    canvas.width = Math.round(W * DPR);
    canvas.height = Math.round(H * DPR);
    S = Math.max(W / 1600, H / 900);
    narrow = W / S < 1000;
    keys = (narrow ? NARROW_KEYS : WIDE_KEYS).map(([t, x, y, bw, bh]) => [
      t,
      x,
      y,
      Math.min((W * 0.9) / (S * bw), (H * 0.6) / (S * bh)),
    ]);
  }

  /** The camera between two keys. Zoom moves on a log scale and keeps the zoom target gliding to the center. */
  function cam(t: number): Cam {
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

  const room = (c: Cam) => {
    const k = c.z * S;
    c2.setTransform(DPR * k, 0, 0, DPR * k, DPR * (W / 2 - c.x * k), DPR * (H * AY - c.y * k));
  };
  const toScreen = (c: Cam, p: Pt): Pt => ({
    x: W / 2 + (p.x - c.x) * c.z * S,
    y: H * AY + (p.y - c.y) * c.z * S,
  });
  /** The town's own camera: it pans and zooms at a share of the room's rate, and always stands on the window sill. */
  const townCam = (c: Cam): Cam => {
    const z = 1 + (c.z - 1) * DEPTH_Z;
    return { x: WX + (c.x - WX) * DEPTH_X, y: WIN.y1 - ((WIN.y1 - c.y) * c.z) / z, z };
  };

  function width(str: string, size: number) {
    const key = `${size}|${str}`;
    let v = widths.get(key);
    if (v === undefined) {
      c2.font = `430 ${size}px ${family}`;
      v = c2.measureText(str).width;
      widths.set(key, v);
    }
    return v;
  }

  /** Words in the founder's hand: the site font, leaning, on a slightly uneven line. `reveal` writes it left to right. */
  function hand(
    str: string,
    x: number,
    y: number,
    size: number,
    ang: number,
    color: string,
    reveal = 1,
    maxW = Infinity,
  ) {
    if (reveal <= 0) return;
    const w = width(str, size);
    const sx = Math.min(1, maxW / w);
    c2.save();
    c2.translate(x, y);
    c2.rotate(ang);
    c2.transform(sx, 0, -0.17, 1, 0, 0);
    if (reveal < 1) {
      c2.beginPath();
      c2.rect(-2, -size * 1.2, (w + 4) * reveal, size * 1.8);
      c2.clip();
    }
    c2.font = `430 ${size}px ${family}`;
    c2.fillStyle = color;
    c2.fillText(str, 0, 0);
    c2.restore();
  }

  function handBox(i: number, x: number, y: number, s: number, color: string, draw = 1) {
    const j = boxes[i]!;
    const pts = [
      [x + j[0]!, y + j[1]!],
      [x + s + j[2]!, y + j[3]!],
      [x + s + j[4]!, y + s + j[5]!],
      [x + j[6]!, y + s + j[7]!],
    ] as const;
    c2.strokeStyle = color;
    c2.lineWidth = 0.6;
    c2.lineJoin = 'round';
    c2.beginPath();
    c2.moveTo(pts[0][0], pts[0][1]);
    const n = Math.ceil(draw * 4);
    for (let q = 1; q <= n; q++) {
      const p = pts[q % 4]!;
      const prev = pts[q - 1]!;
      const f = q === n ? draw * 4 - (n - 1) : 1;
      c2.lineTo(lerp(prev[0], p[0], f), lerp(prev[1], p[1], f));
    }
    c2.stroke();
  }

  /** A check mark stroked part of the way: `p` from 0 to 1. */
  function check(x: number, y: number, s: number, p: number, color: string, lw: number) {
    if (p <= 0) return;
    const a = { x: x - s * 0.5, y: y - s * 0.05 };
    const b = { x: x - s * 0.15, y: y + s * 0.38 };
    const d = { x: x + s * 0.6, y: y - s * 0.62 };
    const l1 = Math.hypot(b.x - a.x, b.y - a.y),
      l2 = Math.hypot(d.x - b.x, d.y - b.y);
    const len = (l1 + l2) * p;
    c2.strokeStyle = color;
    c2.lineWidth = lw;
    c2.lineCap = 'round';
    c2.lineJoin = 'round';
    c2.beginPath();
    c2.moveTo(a.x, a.y);
    if (len <= l1) c2.lineTo(lerp(a.x, b.x, len / l1), lerp(a.y, b.y, len / l1));
    else {
      c2.lineTo(b.x, b.y);
      c2.lineTo(lerp(b.x, d.x, (len - l1) / l2), lerp(b.y, d.y, (len - l1) / l2));
    }
    c2.stroke();
  }

  /** A pencil, its tip at the point being written, held by a hand just out of frame. */
  function pencil(x: number, y: number, on: number, day: number) {
    if (on <= 0.01) return;
    c2.save();
    c2.globalAlpha = on;
    c2.translate(x, y);
    c2.rotate(-0.95);
    c2.fillStyle = mix('#8c7a5c', [['#d8c49a', day]]);
    c2.fillRect(9, -2.2, 70, 4.4);
    c2.fillStyle = mix('#6f6150', [['#e9dcc0', day]]);
    c2.beginPath();
    c2.moveTo(0, 0);
    c2.lineTo(9, -2.2);
    c2.lineTo(9, 2.2);
    c2.closePath();
    c2.fill();
    c2.fillStyle = '#2b2824';
    c2.beginPath();
    c2.moveTo(0, 0);
    c2.lineTo(3, -0.75);
    c2.lineTo(3, 0.75);
    c2.closePath();
    c2.fill();
    c2.restore();
  }

  function piece(p: Piece, vis: number, paper: string, ink: string, day: number) {
    if (vis <= 0.01) return;
    c2.save();
    c2.globalAlpha = vis;
    c2.translate(p.x, p.y - (1 - vis) * 6);
    c2.rotate(p.rot);
    c2.scale(lerp(1.08, 1, vis), lerp(1.08, 1, vis));
    const { w, h } = p;
    c2.fillStyle = 'rgba(0,0,0,.22)';
    c2.fillRect(-w / 2 + 1.2, -h / 2 + 1.6, w, h);
    const line = (x: number, y: number, lw: number, th = 1.1) => c2.fillRect(x, y, lw, th);
    switch (p.kind) {
      case 'sticky':
        c2.fillStyle = mix('#c9bd72', [['#efe39a', day]]);
        c2.fillRect(-w / 2, -h / 2, w, h);
        c2.fillStyle = ink;
        c2.globalAlpha = vis * 0.7;
        line(-9, -5, 15, 1.3);
        line(-9, 0, 11, 1.3);
        line(-9, 5, 13, 1.3);
        break;
      case 'invoice':
        c2.fillStyle = paper;
        c2.fillRect(-w / 2, -h / 2, w, h);
        c2.fillStyle = ink;
        line(-16, -21, 16, 2.4);
        c2.globalAlpha = vis * 0.45;
        for (let r = 0; r < 6; r++) {
          line(-16, -12 + r * 5, 20, 0.9);
          line(10, -12 + r * 5, 6, 0.9);
        }
        c2.globalAlpha = vis * 0.8;
        line(4, 18, 12, 1.6);
        break;
      case 'receipt':
        c2.fillStyle = paper;
        c2.beginPath();
        c2.moveTo(-w / 2, -h / 2);
        c2.lineTo(w / 2, -h / 2);
        for (let z = 0; z <= 6; z++) c2.lineTo(w / 2 - (z * w) / 6, h / 2 - (z % 2) * 2);
        c2.closePath();
        c2.fill();
        c2.fillStyle = ink;
        c2.globalAlpha = vis * 0.45;
        for (let r = 0; r < 8; r++) line(-5.5, -22 + r * 5, r % 3 === 2 ? 7 : 11, 0.8);
        break;
      case 'photo':
        c2.fillStyle = mix('#cfc8b8', [['#fbfaf6', day]]);
        c2.fillRect(-w / 2, -h / 2, w, h);
        c2.fillStyle = mix('#4d5560', [['#a9b8c6', day]]);
        c2.fillRect(-w / 2 + 3.5, -h / 2 + 3.5, w - 7, h - 15);
        c2.fillStyle = mix('#39403a', [['#8e9a86', day]]);
        c2.beginPath();
        c2.moveTo(-w / 2 + 3.5, 6);
        c2.quadraticCurveTo(-4, -8, w / 2 - 3.5, 2);
        c2.lineTo(w / 2 - 3.5, h / 2 - 11.5);
        c2.lineTo(-w / 2 + 3.5, h / 2 - 11.5);
        c2.closePath();
        c2.fill();
        break;
      case 'postcard':
        c2.fillStyle = paper;
        c2.fillRect(-w / 2, -h / 2, w, h);
        c2.fillStyle = mix('#7b6a55', [['#d9b48a', day]]);
        c2.fillRect(-w / 2 + 3, -h / 2 + 3, w * 0.5, h - 6);
        c2.fillStyle = ink;
        c2.globalAlpha = vis * 0.45;
        line(4, -4, 16, 0.9);
        line(4, 1, 13, 0.9);
        line(4, 6, 15, 0.9);
        break;
      case 'drawing': {
        c2.fillStyle = paper;
        c2.fillRect(-w / 2, -h / 2, w, h);
        c2.strokeStyle = mix('#8c7a3a', [['#d9aa3a', day]]);
        c2.lineWidth = 1.6;
        c2.beginPath();
        c2.arc(-15, -8, 6, 0, 7);
        c2.stroke();
        c2.strokeStyle = ink;
        c2.lineWidth = 1.2;
        c2.beginPath();
        c2.moveTo(0, 14);
        c2.lineTo(0, 0);
        c2.lineTo(9, -8);
        c2.lineTo(18, 0);
        c2.lineTo(18, 14);
        c2.moveTo(-24, 15);
        c2.lineTo(24, 15);
        c2.stroke();
        break;
      }
      case 'menu':
        c2.fillStyle = paper;
        c2.fillRect(-w / 2, -h / 2, w, h);
        c2.fillStyle = mix('#7a3f2e', [['#c4684d', day]]);
        c2.fillRect(-w / 2, -h / 2, w, 12);
        c2.fillStyle = ink;
        c2.globalAlpha = vis * 0.45;
        for (let r = 0; r < 8; r++) {
          line(-14, -18 + r * 5.5, 18, 0.9);
          line(9, -18 + r * 5.5, 5, 0.9);
        }
        break;
    }
    if (p.magnet) {
      c2.globalAlpha = vis;
      c2.fillStyle = p.magnet;
      c2.beginPath();
      c2.arc(0, -h / 2 + 3, 3.6, 0, 7);
      c2.fill();
    }
    c2.restore();
  }

  /** The magnetic calendar: one page a month, the old page lifting off its top edge. */
  function calendar(t: number, paper: string, ink: string, accent: string) {
    const { m, lift } = monthAt(t);
    c2.save();
    c2.translate(CAL.x, CAL.y);
    c2.rotate(CAL.rot);
    const { w, h } = CAL;
    c2.fillStyle = 'rgba(0,0,0,.22)';
    c2.fillRect(-w / 2 + 1.2, -h / 2 + 1.6, w, h);
    const page = (mi: number, sy: number, shade: number) => {
      c2.save();
      c2.translate(0, -h / 2);
      c2.scale(1, sy);
      c2.fillStyle = mix(hex(paper), [['#000000', shade]]);
      c2.fillRect(-w / 2, 0, w, h);
      c2.fillStyle = accent;
      c2.fillRect(-w / 2, 0, w, 13);
      c2.font = `550 6.4px ${family}`;
      c2.fillStyle = paper;
      c2.fillText(months[mi] ?? '', -w / 2 + 4, 9);
      c2.fillStyle = ink;
      for (let d = 0; d < 35; d++) {
        const cx = -w / 2 + 4.5 + (d % 7) * 6.4;
        const cy = 18 + Math.floor(d / 7) * 7.6;
        c2.globalAlpha = (d + mi * 3) % 9 === 0 ? 0.7 : 0.22;
        c2.fillRect(cx, cy, 4.2, 4.2);
      }
      c2.globalAlpha = 1;
      c2.restore();
    };
    page(m, 1, 0);
    // The page that just went: it lifts away from its top edge.
    if (lift < 1) page(m - 1, 1 - lift, lift * 0.3);
    c2.fillStyle = '#3b3733';
    c2.beginPath();
    c2.arc(0, -h / 2 + 1, 3.4, 0, 7);
    c2.fill();
    c2.restore();
  }

  /** How far line `i` is back in ink: its approved sheet has gone into its box. */
  function inkBack(i: number, t: number) {
    const j = approvedSheet[i] ?? -1;
    if (j < 0) return 0;
    const h = homeAt(j);
    return ramp(t, h + 0.12, h + 0.24);
  }

  /** The list itself. Everything on it is drawn in its own frame, origin at its center. */
  function drawList(t: number, day: number, lit: number, reduced: boolean) {
    const age = ramp(t, YEAR[0] + 0.03, YEAR[1]);
    const { w, h } = LIST;
    const paper = mix('#e7dcc4', [
      ['#c7b081', age],
      ['#2a241c', (1 - lit) * 0.6],
      ['#ead9a9', day * (0.55 + 0.45 * age)],
    ]);
    const ink = mix('#2b2722', [['#1c1a17', 1 - lit]]);
    const blue = `rgb(${BLUE})`;
    c2.save();
    c2.translate(LIST.x, LIST.y);
    c2.rotate(LIST.rot);
    c2.fillStyle = 'rgba(0,0,0,.28)';
    c2.fillRect(-w / 2 + 1.5, -h / 2 + 2.2, w, h);
    // The paper, its bottom-left corner curling as the year goes by.
    const curl = 10 * age;
    c2.fillStyle = paper;
    c2.beginPath();
    c2.moveTo(-w / 2, -h / 2);
    c2.lineTo(w / 2, -h / 2);
    c2.lineTo(w / 2, h / 2);
    c2.lineTo(-w / 2 + curl, h / 2);
    c2.lineTo(-w / 2, h / 2 - curl);
    c2.closePath();
    c2.fill();
    if (curl > 0.5) {
      c2.fillStyle = mix(hex(paper), [['#000000', 0.16]]);
      c2.beginPath();
      c2.moveTo(-w / 2 + curl, h / 2);
      c2.lineTo(-w / 2 + curl * 0.95, h / 2 - curl * 0.95);
      c2.lineTo(-w / 2, h / 2 - curl);
      c2.closePath();
      c2.fill();
    }
    // A coffee ring from one of the late nights.
    const ring = ramp(t, 1.35, 1.5);
    if (ring > 0) {
      c2.strokeStyle = `rgba(110,72,38,${(0.3 * ring).toFixed(3)})`;
      c2.lineWidth = 1.4;
      c2.beginPath();
      c2.ellipse(22, 34, 13, 12, 0.2, 0.3, 5.9);
      c2.stroke();
      c2.lineWidth = 0.6;
      c2.beginPath();
      c2.ellipse(22, 34, 11.4, 10.5, 0.2, 2.2, 7.4);
      c2.stroke();
    }

    hand(list.title, -36, -34, 10, -0.02, ink);
    c2.strokeStyle = ink;
    c2.lineWidth = 0.8;
    c2.lineCap = 'round';
    c2.beginPath();
    c2.moveTo(-36, -30);
    c2.quadraticCurveTo(-18, -28.4, 2, -30.6);
    c2.stroke();

    list.items.forEach((item, i) => {
      const y = LINE_Y(i);
      const ang = angles[i] ?? 0;
      const f = flyOut(i);
      handBox(i, BOX_X, y - 4.2, 4.4, ink);
      // The words stay behind as a pencil ghost while their agent is out, and come back in ink when the work lands.
      const away = ramp(t, f.lift, f.lift + 0.08) * (1 - inkBack(i, t));
      c2.globalAlpha = 1 - 0.62 * away;
      hand(item, TEXT_X, y, 4.3, ang, ink, 1, MAX_W);
      c2.globalAlpha = 1;
      // Night: the line glows Kortix blue, lifts off the paper and condenses into its light.
      const tint = reduced ? 0 : ramp(t, f.glow, f.lift);
      const q0 = ramp(t, f.lift, f.free);
      if (tint > 0.01 && q0 < 1) {
        const wi = Math.min(width(item, 4.3), MAX_W);
        const rise = RISE * ease(ramp(q0, 0, 0.45));
        const q = ease(ramp(q0, 0.3, 1));
        c2.globalCompositeOperation = 'lighter';
        c2.globalAlpha = 0.55 * tint * (1 - q);
        c2.drawImage(haze, TEXT_X - 8, y - 9 - rise, wi + 16, 14);
        c2.globalCompositeOperation = 'source-over';
        c2.globalAlpha = tint * (1 - ramp(q, 0.45, 0.9));
        c2.save();
        c2.translate(TEXT_X + wi / 2, y - 1.6 - rise);
        c2.scale(lerp(1, 0.05, q), lerp(1, 0.45, q));
        hand(item, -wi / 2, 1.6, 4.3, ang, blue, 1, MAX_W);
        c2.restore();
        c2.globalAlpha = 1;
      }
    });

    // Morning: the work you approved comes back as a blue check in its box.
    sheets.forEach((s, j) => {
      if (s.note) return;
      const a = homeAt(j) + 0.18;
      const p = reduced ? ramp(t, a, a + 0.01) : ease(ramp(t, a, a + 0.12));
      check(BOX_X + 2.4, LINE_Y(s.item) - 2.2, 6.2, p, blue, 1.1);
    });
    // And one more line at the bottom.
    const yN = LINE_Y(list.items.length);
    const boxIn = reduced ? ramp(t, 9.99, 10) : ramp(t, 9.96, 10.02);
    if (boxIn > 0) handBox(list.items.length, BOX_X, yN - 4.2, 4.4, ink, boxIn);
    const write = reduced ? ramp(t, 10.04, 10.05) : ramp(t, 10.02, 10.24);
    hand(list.added, TEXT_X, yN, 4.3, 0.012, ink, write);
    c2.restore();
    // The magnet that has held it all year.
    c2.fillStyle = mix('#8e3b2b', [
      ['#1a1310', (1 - lit) * 0.5],
      ['#b5503a', day],
    ]);
    const mg = onList(0, -h / 2 + 4);
    c2.beginPath();
    c2.arc(mg.x, mg.y, 5, 0, 7);
    c2.fill();
    c2.fillStyle = 'rgba(255,255,255,.18)';
    c2.beginPath();
    c2.arc(mg.x - 1.5, mg.y - 1.6, 1.6, 0, 7);
    c2.fill();

    // The pencil, while the new line is written.
    if (!reduced) {
      const ww = width(list.added, 4.3);
      const head = onList(TEXT_X + ww * write, yN - 1.5);
      pencil(head.x, head.y, ramp(t, 9.94, 10) * (1 - ramp(t, 10.24, 10.3)), day);
    }
  }

  /** Everything on the fridge door below the freezer: the clutter, the calendar, the list. */
  function doorItems(t: number, reduced: boolean) {
    const paper = col('#aca492', '#f6f3ec');
    const ink = col('#2b2722', '#3a3631');
    const vis = (p: Piece) => (reduced ? (t >= p.at ? 1 : 0) : ease(ramp(t, p.at, p.at + 0.08)));
    for (const p of PIECES) if (p.kind !== 'sticky') piece(p, vis(p), paper, ink, tone.day);
    calendar(t, col('#bdb4a1', '#f4f1ea'), ink, col('#6e3a2b', '#c4684d'));
    drawList(t, tone.day, 1 - tone.off, reduced);
    for (const p of PIECES) if (p.kind === 'sticky') piece(p, vis(p), paper, ink, tone.day);
  }

  /** Where a separate agent leaves its mark on a sheet, in the sheet's own frame: the stamp's box. */
  function stampBox() {
    const bw = width(reviewed, 3.4) + 8.4;
    return { bx: SHEET.w / 2 - 5 - bw, by: -SHEET.h / 2 + 5, bw };
  }

  /** A finished sheet on the freezer door: what one agent brings back. It hangs from its magnet and drops open. */
  function drawSheet(j: number, t: number, day: number, reduced: boolean) {
    const s = sheets[j]!;
    const [sx, sy, rot] = SHEET_AT[j]!;
    const { w, h } = SHEET;
    const land = 7.98 + j * 0.06;
    const inK = reduced ? ramp(t, land, land + 0.01) : ease(ramp(t, land, land + 0.12));
    if (inK <= 0.001) return;
    const goneBack = s.note ? ramp(t, 9.38, 9.48) : 0;
    const home = homeAt(j);
    const intoBox = s.note ? 0 : ease(ramp(t, home, home + 0.2));
    if (goneBack >= 1 || intoBox >= 1) return;
    const box = boxAt(s.item);
    const mx = lerp(sx, box.x, intoBox);
    const my = lerp(sy - h / 2 + 3, box.y, intoBox) - Math.sin(intoBox * Math.PI) * 30;
    const sc = lerp(1, 0.06, intoBox) * (1 - goneBack * 0.7);
    const open = lerp(0.1, 1, inK);
    const fade = clamp(inK * 3) * (1 - goneBack);
    const ink = '#2b2722';
    const muted = '#8d877e';
    c2.save();
    c2.globalAlpha = fade;
    c2.translate(mx, my);
    c2.rotate(rot * (1 - intoBox));
    c2.scale(sc * lerp(0.7, 1, inK), sc * open);
    c2.translate(0, h / 2 - 3);
    c2.fillStyle = 'rgba(30,40,50,.16)';
    c2.fillRect(-w / 2 + 1.5, -h / 2 + 2, w, h);
    c2.fillStyle = mix('#cfd3d6', [['#fbfaf7', day]]);
    c2.fillRect(-w / 2, -h / 2, w, h);
    const L = -w / 2 + 7;
    c2.font = `430 4.4px ${family}`;
    c2.fillStyle = muted;
    c2.fillText(s.label, L, -h / 2 + 13);
    c2.font = `550 8.4px ${family}`;
    c2.fillStyle = ink;
    c2.fillText(s.title, L, -h / 2 + 24);
    const bar = (bx: number, by: number, bw: number, bh = 1.6) => c2.fillRect(bx, by, bw, bh);
    if (j === 0) {
      c2.fillStyle = '#d9d4c8';
      c2.fillRect(L, -12, w - 14, 18);
      c2.fillStyle = '#cfc9bb';
      for (let r = 0; r < 5; r++) bar(L, 11 + r * 5, r === 4 ? 30 : w - 14 - (r % 2) * 8);
    } else if (j === 1) {
      for (let r = 0; r < 4; r++) {
        const ry = -12 + r * 12;
        c2.fillStyle = '#c9c1ae';
        for (let st = 0; st < 5; st++) c2.fillRect(L + st * 4.2, ry, 3, 3);
        c2.fillStyle = '#d8d4cc';
        bar(L, ry + 5, w - 18 - (r % 2) * 10);
      }
    } else {
      c2.strokeStyle = '#d0ccc4';
      c2.lineWidth = 0.8;
      c2.strokeRect(L, -14, w - 14, 40);
      c2.fillStyle = '#d0ccc4';
      c2.fillRect(L, -14, w - 14, 4);
      c2.fillStyle = '#bdb7ab';
      bar(L + 5, -2, 30, 3);
      c2.fillStyle = '#d8d4cc';
      bar(L + 5, 5, 40);
      bar(L + 5, 9, 34);
      c2.fillStyle = '#2b2722';
      c2.beginPath();
      c2.roundRect(L + 5, 15, 16, 5, 2.5);
      c2.fill();
    }
    // Checked by a separate agent: a quiet stamp with one blue dot, left where the second light stopped.
    const rv = reviewAt(j);
    const stamped = reduced ? ramp(t, rv + 0.18, rv + 0.19) : ease(ramp(t, rv + 0.16, rv + 0.24));
    if (stamped > 0.01) {
      const { bx, by, bw } = stampBox();
      c2.save();
      c2.globalAlpha = fade * stamped;
      c2.translate(bx + bw / 2, by + 3.2);
      const z = lerp(1.25, 1, stamped);
      c2.scale(z, z);
      c2.strokeStyle = '#aab2bb';
      c2.lineWidth = 0.45;
      c2.beginPath();
      c2.roundRect(-bw / 2, -3.2, bw, 6.4, 3.2);
      c2.stroke();
      c2.fillStyle = `rgb(${BLUE})`;
      c2.beginPath();
      c2.arc(-bw / 2 + 3.1, 0, 1, 0, 7);
      c2.fill();
      c2.font = `430 3.4px ${family}`;
      c2.fillStyle = '#86909b';
      c2.fillText(reviewed, -bw / 2 + 5.4, 1.25);
      c2.restore();
    }

    // Your marks, in pencil. The pencil is drawn last, over the sheet, at its tip.
    const graphite = '#4a4641';
    const cx = mx,
      cy = my + (h / 2 - 3) * sc * open;
    let tip: Pt | null = null;
    if (!s.note) {
      const a = 8.78 + j * 0.2;
      const p = reduced ? ramp(t, a, a + 0.01) : ease(ramp(t, a, a + 0.1));
      check(w / 2 - 16, h / 2 - 15, 14, p, graphite, 1.8);
      if (!reduced && p > 0 && p < 1)
        tip = {
          x: cx + (w / 2 - 16 + lerp(-7, 8.4, p)) * sc,
          y: cy + (h / 2 - 15 + lerp(0, -8.7, p)) * sc,
        };
    } else {
      const write = reduced ? ramp(t, 9.2, 9.21) : ramp(t, 9.18, 9.34);
      hand(s.note, L, h / 2 - 9, 8.2, -0.05, graphite, write);
      if (!reduced && write > 0 && write < 1)
        tip = {
          x: cx + (L + width(s.note, 8.2) * write) * sc,
          y: cy + (h / 2 - 11 - write * 1.5) * sc,
        };
    }
    c2.restore();
    // The magnet it hangs from: plain, like the others on the door.
    c2.globalAlpha = fade;
    c2.fillStyle = mix('#3b3733', [['#4a4540', day]]);
    c2.beginPath();
    c2.arc(mx, my, 3.6 * sc, 0, 7);
    c2.fill();
    c2.globalAlpha = 1;
    if (tip) pencil(tip.x, tip.y, 1, day);
  }

  function drawTown(c: Cam, sky: { pre: number; dawn: number }, t: number) {
    // Clip to the window opening.
    room(c);
    c2.save();
    c2.beginPath();
    c2.rect(WIN.x0, WIN.y0, WIN.x1 - WIN.x0, WIN.y1 - WIN.y0);
    c2.clip();
    const top = mix('#06080d', [
      ['#1b2333', sky.pre],
      ['#9db1c7', sky.dawn],
    ]);
    const bot = mix('#111722', [
      ['#45506a', sky.pre],
      ['#e9e3d6', sky.dawn],
    ]);
    const g = c2.createLinearGradient(0, WIN.y0, 0, WIN.y1);
    g.addColorStop(0, top);
    g.addColorStop(1, bot);
    c2.fillStyle = g;
    c2.fillRect(WIN.x0, WIN.y0, WIN.x1 - WIN.x0, WIN.y1 - WIN.y0);

    const o = townCam(c);
    const k = o.z * S;
    c2.setTransform(DPR * k, 0, 0, DPR * k, DPR * (W / 2 - o.x * k), DPR * (H * AY - o.y * k));
    const dark = 1 - sky.dawn;
    if (dark > 0.02) {
      c2.fillStyle = '#ffffff';
      for (const s of stars) {
        c2.globalAlpha = s.a * dark * (1 - sky.pre * 0.6);
        c2.fillRect(s.x, s.y, s.r, s.r);
      }
      // The moon crosses the window and sets behind the town as the night goes.
      const mk = ramp(t, 3, 7.3);
      const mx = lerp(WX + 30, WX + 210, mk);
      const my = lerp(176, 430, mk * mk);
      c2.globalAlpha = dark;
      c2.save();
      c2.beginPath();
      c2.arc(mx, my, 13, 0, 7);
      c2.clip();
      c2.beginPath();
      c2.rect(mx - 20, my - 20, 40, 40);
      c2.arc(mx + 6, my - 5, 12, 0, 7);
      c2.fill('evenodd');
      c2.restore();
      c2.globalAlpha = 1;
    }
    const wall = mix('#0b0e14', [
      ['#232b3a', sky.pre],
      ['#8d98a6', sky.dawn],
    ]);
    const winDark = mix('#141a24', [
      ['#2b3444', sky.pre],
      ['#a3adb9', sky.dawn],
    ]);
    const x0 = o.x - W / 2 / k,
      x1 = o.x + W / 2 / k;
    c2.fillStyle = wall;
    c2.beginPath();
    for (const b of town) {
      if (b.x + b.w < x0 || b.x > x1) continue;
      c2.rect(b.x, b.top, b.w, 520 - b.top);
      if (b.roof) {
        c2.moveTo(b.x - 3, b.top);
        c2.lineTo(b.x + b.w / 2, b.top - b.w * 0.32);
        c2.lineTo(b.x + b.w + 3, b.top);
        c2.closePath();
      }
    }
    c2.fill();
    const warmA = (1 - sky.dawn) * 0.75;
    c2.beginPath();
    for (const b of town) {
      if (b.x + b.w < x0 || b.x > x1) continue;
      for (const w of b.wins)
        if (!targets.includes(w) && !(warm.has(w) && warmA > 0.02)) c2.rect(w.x, w.y, 5, 7);
    }
    c2.fillStyle = winDark;
    c2.fill();
    if (warmA > 0.02) {
      c2.beginPath();
      for (const w of warm) if (!targets.includes(w)) c2.rect(w.x, w.y, 5, 7);
      c2.fillStyle = `rgba(${WARM},${warmA.toFixed(3)})`;
      c2.fill();
    }
    // The agents' windows: lit while an agent works there.
    targets.forEach((w, i) => {
      const on = townOn(i, t);
      c2.fillStyle = on > 0.02 ? mix(hex(winDark), [['#0099ff', on]]) : winDark;
      c2.fillRect(w.x, w.y, 5, 7);
      if (on > 0.02) {
        c2.globalAlpha = on * 0.55 * (1 - sky.dawn * 0.5);
        c2.drawImage(light, w.x - 12, w.y - 11, 29, 29);
        c2.globalAlpha = 1;
      }
    });
    c2.restore();
  }

  /** How lit agent window `i` is: on when its light arrives, off when its sheet goes home. */
  function townOn(i: number, t: number) {
    const arrive = flyOut(i).end;
    const j = sheets.findIndex((s) => s.item === i);
    const off = j >= 0 ? 7.24 + j * 0.06 : 99;
    return ramp(t, arrive - 0.03, arrive + 0.03) * (1 - ramp(t, off, off + 0.06));
  }

  /** Every light in flight at time `t`, in screen space for camera `c`: out in the town, or in the room. */
  function lightsAt(
    c: Cam,
    t: number,
    out: Glow[],
    fade: number,
    shrink: number,
    reduced: boolean,
  ) {
    const k = c.z * S;
    const o = townCam(c);
    const ok = o.z * S;
    const inTown = (p: Pt): Pt => ({ x: W / 2 + (p.x - o.x) * ok, y: H * AY + (p.y - o.y) * ok });
    const size = (base: number) => clamp(base * k, 14, 44) * shrink;
    const far = 6 * shrink;

    // Out: each line condenses into its light, waits beside the list, then crosses the kitchen and goes out the window into the town.
    for (let i = 0; i < list.items.length; i++) {
      const f = flyOut(i);
      if (t < f.lift || t > f.end) continue;
      const y = LINE_Y(i);
      const bob = reduced ? 0 : Math.sin(t * 26 + i * 1.9) * 0.7;
      const hov = onList(HOVER_X[i] ?? 56, y - 3 + bob);
      const e = { x: WX - 60 + i * 22, y: 306 + (i % 3) * 22 };
      if (t < f.go) {
        const q0 = ramp(t, f.lift, f.free);
        const q = ease(ramp(q0, 0.3, 1));
        const wi = Math.min(width(list.items[i]!, 4.3), MAX_W);
        const from = onList(TEXT_X + wi / 2, y - 1.6 - RISE * ease(ramp(q0, 0, 0.45)));
        const hq = ease(ramp(t, f.free, f.hover));
        out.push({
          p: toScreen(c, {
            x: lerp(from.x, hov.x, hq),
            y: lerp(from.y, hov.y, hq) - Math.sin(hq * Math.PI) * 4,
          }),
          r: size(5.2) * lerp(0.15, 1, ramp(q, 0.2, 1)),
          a: fade * ramp(q, 0.15, 0.6),
          outside: false,
        });
      } else if (t < f.win) {
        const q = ease(ramp(t, f.go, f.win));
        const cx = 560 + i * 90,
          cy = 90 + (i % 3) * 70;
        out.push({
          p: toScreen(c, { x: bez(hov.x, cx, e.x, q), y: bez(hov.y, cy, e.y, q) }),
          r: size(lerp(5.2, 7, q)),
          a: fade,
          outside: false,
        });
      } else {
        const q = ease(ramp(t, f.win, f.end));
        const a = toScreen(c, e);
        const tw = targets[i]!;
        const b2 = inTown({ x: tw.x + 2.5, y: tw.y + 3.5 });
        out.push({
          p: { x: lerp(a.x, b2.x, q), y: lerp(a.y, b2.y, q) - Math.sin(q * Math.PI) * 18 },
          r: lerp(size(7), far, q),
          a: fade * (1 - ramp(q, 0.85, 1)),
          outside: true,
        });
      }
    }
    // Home: three lights leave the town at dawn and land on the freezer door as the magnets their sheets hang from.
    sheets.forEach((s, j) => {
      const leave = 7.24 + j * 0.06;
      const win = leave + 0.24;
      const land = 7.98 + j * 0.06;
      if (t < leave || t > land + 0.12) return;
      const tw = targets[s.item]!;
      const e = { x: WX - 40 + j * 40, y: 346 };
      const [sx, sy] = SHEET_AT[j]!;
      const m = { x: sx, y: sy - SHEET.h / 2 + 3 };
      if (t < win) {
        const q = ease(ramp(t, leave, win));
        const a = inTown({ x: tw.x + 2.5, y: tw.y + 3.5 });
        const b = toScreen(c, e);
        out.push({
          p: { x: lerp(a.x, b.x, q), y: lerp(a.y, b.y, q) },
          r: lerp(far, size(7), q),
          a: fade,
          outside: true,
        });
      } else {
        const q = ease(ramp(t, win, land));
        const cx = 820 - j * 60,
          cy = 140 + j * 30;
        out.push({
          p: toScreen(c, { x: bez(e.x, cx, m.x, q), y: bez(e.y, cy, m.y - 30, q) + q * q * 30 }),
          r: size(lerp(7, 4, ramp(t, land - 0.1, land))),
          a: fade * (1 - ramp(t, land, land + 0.12)),
          outside: false,
        });
      }
    });
    // Checked: a second, smaller light comes in, looks the sheet over top to bottom, and stops where it leaves its mark.
    const { bx, by } = stampBox();
    sheets.forEach((_, j) => {
      const rv = reviewAt(j);
      if (t < rv || t > rv + 0.24) return;
      const [sx, sy] = SHEET_AT[j]!;
      const q = ease(ramp(t, rv, rv + 0.2));
      const from = { x: sx + SHEET.w / 2 + 18, y: sy - SHEET.h / 2 - 16 };
      const via = { x: sx - SHEET.w / 2 - 10, y: sy + SHEET.h * 0.62 };
      const to = { x: sx + bx + 3.1, y: sy + by + 3.2 };
      out.push({
        p: toScreen(c, { x: bez(from.x, via.x, to.x, q), y: bez(from.y, via.y, to.y, q) }),
        r: size(3.2),
        a: fade * ramp(t, rv, rv + 0.03) * (1 - ramp(t, rv + 0.17, rv + 0.24)),
        outside: false,
      });
    });
    // Sent back: the sheet with your note turns into a light again and heads out.
    sheets.forEach((s, j) => {
      if (!s.note) return;
      const go = 9.38,
        end = 9.62;
      if (t < go || t > end) return;
      const [sx, sy] = SHEET_AT[j]!;
      const q = ease(ramp(t, go, end));
      const from = toScreen(c, { x: sx, y: sy });
      out.push({
        p: { x: lerp(from.x, W + 80, q), y: from.y - Math.sin(q * Math.PI) * H * 0.18 },
        r: size(7),
        a: fade * ramp(t, go, go + 0.05),
        outside: false,
      });
    });
  }

  /** The lights now, and a short fading trail behind each one. */
  function lights(c: Cam, t: number, reduced: boolean): Glow[] {
    const out: Glow[] = [];
    // With reduced motion the lights still show where they are, without trails.
    if (!reduced)
      for (let n = 3; n >= 1; n--)
        lightsAt(c, t - n * 0.012, out, 0.42 ** n, 1 - n * 0.14, reduced);
    lightsAt(c, t, out, 1, 1, reduced);
    return out;
  }

  /** At night the lights add to the dark; by day they sit on the light room. The two blend across dawn, never switch. */
  function drawLights(ls: Glow[], day: number) {
    if (!ls.length) return;
    c2.setTransform(DPR, 0, 0, DPR, 0, 0);
    for (const [mode, k] of [
      ['lighter', 1 - day],
      ['source-over', day],
    ] as const) {
      if (k <= 0.002) continue;
      c2.globalCompositeOperation = mode;
      for (const l of ls) {
        c2.globalAlpha = l.a * k;
        c2.drawImage(light, l.p.x - l.r * 2, l.p.y - l.r * 2, l.r * 4, l.r * 4);
      }
    }
    c2.globalAlpha = 1;
    c2.globalCompositeOperation = 'source-over';
  }

  /** The founder: a warm silhouette at the end of the table. Night, bent over the laptop; morning, upright with a cup. */
  function founder(t: number, color: string, rim: string, morning: boolean, look: number) {
    const up = morning ? 1 : 0;
    const head = { x: lerp(1044, 1060, up) + look * 4, y: lerp(452, 438, up) - look * 9 };
    // Chair.
    c2.fillStyle = mix(hex(color), [['#3a2c20', 0.5]]);
    c2.fillRect(1104, 474, 6, 132);
    c2.fillRect(1050, 604, 62, 7);
    c2.fillRect(1056, 611, 5, 169);
    c2.fillRect(1104, 611, 5, 169);
    // Legs.
    c2.strokeStyle = color;
    c2.lineCap = 'round';
    c2.lineWidth = 22;
    c2.beginPath();
    c2.moveTo(1080, 600);
    c2.lineTo(1024, 604);
    c2.stroke();
    c2.lineWidth = 18;
    c2.beginPath();
    c2.moveTo(1022, 606);
    c2.lineTo(1027, 766);
    c2.stroke();
    c2.fillStyle = color;
    c2.fillRect(1004, 766, 32, 11);
    // Body.
    const sb = { x: lerp(1086, 1094, up), y: lerp(486, 476, up) };
    const ch = { x: lerp(1040, 1054, up), y: lerp(496, 486, up) };
    c2.beginPath();
    c2.moveTo(1104, 610);
    c2.quadraticCurveTo(1104, 540, sb.x, sb.y);
    c2.quadraticCurveTo(sb.x - 10, sb.y - 14, head.x + 12, head.y + 22);
    c2.lineTo(head.x + 2, head.y + 22);
    c2.quadraticCurveTo(ch.x - 4, ch.y - 4, ch.x, ch.y + 6);
    c2.quadraticCurveTo(lerp(1048, 1056, up), 560, 1060, 610);
    c2.closePath();
    c2.fill();
    // Neck and head: the head sits on the shoulders.
    c2.fillRect(head.x - 2, head.y + 6, 13, 20);
    c2.beginPath();
    c2.arc(head.x, head.y, 17, 0, 7);
    c2.fill();
    // Arm.
    const sh = { x: lerp(1070, 1080, up), y: lerp(494, 486, up) };
    const el = morning ? { x: 1060, y: 546 } : { x: 1040, y: 544 };
    const hd = morning ? { x: 1014, y: 532 } : { x: 986 + Math.sin(t * 90) * 1.2, y: 542 };
    c2.lineWidth = 12;
    c2.lineJoin = 'round';
    c2.beginPath();
    c2.moveTo(sh.x, sh.y);
    c2.lineTo(el.x, el.y);
    c2.lineTo(hd.x, hd.y);
    c2.stroke();
    // The lamp's rim along the top of the head.
    c2.strokeStyle = rim;
    c2.lineWidth = 1.6;
    c2.beginPath();
    c2.arc(head.x, head.y, 16.4, -2.9 + look * 0.3, -1.75 + look * 0.3);
    c2.stroke();
  }

  function drawRoom(
    t: number,
    c: Cam,
    L: { lamp: number; pre: number; dawn: number },
    reduced: boolean,
  ) {
    const { lamp } = L;
    const day = tone.day;
    room(c);
    const k = c.z * S;
    const x0 = c.x - W / 2 / k,
      x1 = c.x + W / 2 / k,
      y0 = c.y - (H * AY) / k,
      y1 = c.y + (H * (1 - AY)) / k;
    // Wall and floor: together they cover the whole stage. The fridge paints its own body, so the wall leaves a hole there.
    c2.fillStyle = col('#1e1711', '#e9e6df');
    c2.beginPath();
    c2.rect(x0 - 5, y0 - 5, x1 - x0 + 10, FLOOR - y0 + 5);
    const fx0 = Math.max(x0 - 5, FR.x0 + 12),
      fx1 = Math.min(x1 + 5, FR.x1 - 12),
      fy0 = Math.max(y0 - 5, FR.y0 + 12);
    if (fx1 > fx0 && FLOOR - 8 > fy0) c2.rect(fx0, fy0, fx1 - fx0, FLOOR - 8 - fy0);
    c2.fill('evenodd');
    c2.fillStyle = col('#0e0b08', '#d6cfc3');
    c2.fillRect(x0 - 5, FLOOR, x1 - x0 + 10, y1 - FLOOR + 5);
    c2.fillStyle = col('#16110c', '#ddd7cd');
    c2.fillRect(x0 - 5, FLOOR - 8, x1 - x0 + 10, 8);
    // The lamp's warm light on the wall, painted only where the fridge does not cover it.
    if (lamp > 0.01) {
      const gx0 = Math.max(x0, LAMP - 700),
        gx1 = Math.min(x1, LAMP + 700),
        gy0 = Math.max(y0, -320),
        gy1 = Math.min(y1, FLOOR);
      if (gx1 > gx0 && gy1 > gy0) {
        const g = c2.createRadialGradient(LAMP, 380, 0, LAMP, 380, 700);
        g.addColorStop(0, `rgba(${WARM},${(0.24 * lamp).toFixed(3)})`);
        g.addColorStop(0.45, `rgba(${WARM},${(0.07 * lamp).toFixed(3)})`);
        g.addColorStop(1, `rgba(${WARM},0)`);
        c2.fillStyle = g;
        c2.beginPath();
        c2.rect(gx0, gy0, gx1 - gx0, gy1 - gy0);
        const hx0 = Math.max(gx0, FR.x0 + 12),
          hx1 = Math.min(gx1, FR.x1 - 12),
          hy0 = Math.max(gy0, FR.y0 + 12);
        if (hx1 > hx0 && gy1 > hy0) c2.rect(hx0, hy0, hx1 - hx0, gy1 - hy0);
        c2.fill('evenodd');
      }
    }
    // Morning: daylight through the window, on the wall and on the floor in front of the counter.
    if (day > 0.01) {
      const g = c2.createRadialGradient(WX, 340, 0, WX, 340, 820);
      g.addColorStop(0, `rgba(255,250,238,${(0.55 * day).toFixed(3)})`);
      g.addColorStop(1, 'rgba(255,250,238,0)');
      c2.fillStyle = g;
      const dx0 = Math.max(x0, WX - 820),
        dx1 = Math.min(x1, WX + 820);
      if (dx1 > dx0) c2.fillRect(dx0, -480, dx1 - dx0, 1300);
      c2.fillStyle = `rgba(255,249,235,${(0.4 * day).toFixed(3)})`;
      c2.beginPath();
      c2.moveTo(WIN.x0 - 60, FLOOR);
      c2.lineTo(WIN.x1 + 20, FLOOR);
      c2.lineTo(WIN.x1 + 140, FLOOR + 160);
      c2.lineTo(WIN.x0 - 10, FLOOR + 160);
      c2.closePath();
      c2.fill();
    }

    // The window and the town beyond it.
    if (x1 > WIN.x0 - 20 && x0 < WIN.x1 + 20) {
      drawTown(c, L, t);
      room(c);
      const frame = col('#2d2720', '#efefeb');
      c2.fillStyle = frame;
      c2.beginPath();
      c2.rect(WIN.x0 - 10, WIN.y0 - 9, WIN.x1 - WIN.x0 + 20, WIN.y1 - WIN.y0 + 18);
      c2.rect(WIN.x0, WIN.y0, WIN.x1 - WIN.x0, WIN.y1 - WIN.y0);
      c2.fill('evenodd');
      c2.fillRect(WX - 3, WIN.y0, 6, WIN.y1 - WIN.y0);
      c2.fillRect(WIN.x0, 334, WIN.x1 - WIN.x0, 5);
      c2.fillStyle = col('#3a332a', '#f6f6f3');
      c2.fillRect(WIN.x0 - 16, WIN.y1 + 6, WIN.x1 - WIN.x0 + 32, 7);
      // A plant on the sill.
      c2.fillStyle = col('#3d3026', '#b98c6a');
      c2.beginPath();
      c2.moveTo(1424, 448);
      c2.lineTo(1452, 448);
      c2.lineTo(1448, 474);
      c2.lineTo(1428, 474);
      c2.closePath();
      c2.fill();
      c2.fillStyle = col('#1f261e', '#7f9477');
      for (const [lx, ly, rx, ry, a] of [
        [1438, 432, 7, 17, -0.4],
        [1430, 438, 6, 13, -1],
        [1446, 436, 6, 15, 0.5],
        [1452, 444, 5, 11, 1.1],
      ] as const) {
        c2.beginPath();
        c2.ellipse(lx, ly, rx, ry, a, 0, 7);
        c2.fill();
      }
    }
    // The counter under the window, the tap.
    if (x1 > 1140) {
      c2.fillStyle = col('#211c17', '#d2cdc4');
      c2.fillRect(1150, 518, 620, FLOOR - 518);
      c2.fillStyle = col('#2c261f', '#e4e0d8');
      c2.fillRect(1142, 508, 636, 11);
      c2.fillStyle = col('#17130f', '#bdb8af');
      for (const dx of [1290, 1430, 1570]) c2.fillRect(dx, 524, 2, FLOOR - 534);
      c2.fillRect(1150, FLOOR - 10, 620, 10);
      c2.strokeStyle = col('#3a332b', '#a9a49b');
      c2.lineWidth = 5;
      c2.lineCap = 'round';
      c2.beginPath();
      c2.moveTo(WX - 20, 508);
      c2.lineTo(WX - 20, 486);
      c2.quadraticCurveTo(WX - 20, 478, WX - 8, 478);
      c2.lineTo(WX - 4, 482);
      c2.stroke();
    }

    // Shipping boxes waiting by the wall.
    if (x0 < 640 && x1 > 500) {
      const kraft = col('#4a3826', '#c7a77e');
      const kraftD = col('#3b2c1d', '#b4946c');
      const tape = col('#5c4733', '#d8bf98');
      for (const [bx, by, bw, bh, shade] of [
        [512, 698, 104, 80, 0],
        [520, 632, 88, 66, 1],
        [534, 588, 62, 44, 0],
      ] as const) {
        c2.fillStyle = shade ? kraftD : kraft;
        c2.fillRect(bx, by, bw, bh);
        c2.fillStyle = tape;
        c2.fillRect(bx + bw / 2 - 5, by, 10, bh * 0.45);
      }
      c2.fillStyle = col('#bfb7a6', '#f6f4ee');
      c2.fillRect(530, 716, 28, 18);
    }

    // The fridge: one fill, its left side a little in shadow and its right side in the lamp's light.
    if (x0 < FR.x1 + 20 && x1 > FR.x0 - 20) {
      const body = col('#3d352c', '#f4f2ed');
      if (lamp > 0.01) {
        const g = c2.createLinearGradient(FR.x0, 0, FR.x1, 0);
        g.addColorStop(0, mix(hex(body), [['#000000', 0.18 * lamp]]));
        g.addColorStop(1, mix(hex(body), [['#f6eedc', 0.05 * lamp]]));
        c2.fillStyle = g;
      } else c2.fillStyle = body;
      c2.beginPath();
      c2.roundRect(FR.x0, FR.y0, FR.x1 - FR.x0, FLOOR - FR.y0, [12, 12, 4, 4]);
      c2.fill();
      c2.fillStyle = col('#211e1a', '#d2cec6');
      c2.fillRect(FR.x0 + 2, 377, FR.x1 - FR.x0 - 4, 4);
      c2.fillRect(FR.x0 + 2, 764, FR.x1 - FR.x0 - 4, 16);
      c2.fillStyle = col('#47413a', '#d9d5cd');
      c2.beginPath();
      c2.roundRect(450, 296, 6, 72, 3);
      c2.roundRect(450, 392, 6, 130, 3);
      c2.fill();

      doorItems(t, reduced);
      for (let j = 0; j < sheets.length; j++) drawSheet(j, t, day, reduced);
    }

    // The table, the lamp's pool of light on it, the laptop, the founder.
    if (x0 < 1120 && x1 > 620) {
      // The founder leaves when the lamp goes out and is back, cup in hand, in the dark before dawn.
      const morning = t > 6.8;
      const who = morning ? ramp(t, 6.86, 6.98) : 1 - ramp(t, 6.5, 6.56);
      const look = morning
        ? 0
        : Math.max(ramp(t, 3.4, 3.58) * (1 - ramp(t, 4.6, 5.3)), ramp(t, 5.6, 5.85) * 1.3);
      if (who > 0.01) {
        c2.globalAlpha = who;
        founder(
          t,
          col('#1c140e', '#4a4038'),
          `rgba(${WARM},${(0.32 * lamp).toFixed(3)})`,
          morning,
          look,
        );
        c2.globalAlpha = 1;
      }
      const wood = col('#3a2c20', '#b39a7b');
      c2.fillStyle = wood;
      c2.fillRect(640, 548, 400, 12);
      c2.fillStyle = col('#4b3929', '#c7af90');
      c2.fillRect(640, 544, 400, 4);
      c2.fillStyle = col('#2d2219', '#a48b6c');
      c2.fillRect(652, 560, 376, 10);
      c2.fillRect(662, 560, 10, FLOOR - 560);
      c2.fillRect(1004, 560, 10, FLOOR - 560);
      if (lamp > 0.01) {
        c2.fillStyle = `rgba(${WARM},${(0.32 * lamp).toFixed(3)})`;
        c2.beginPath();
        c2.ellipse(LAMP, 546, 190, 2.4, 0, 0, 7);
        c2.fill();
      }
      // The laptop: open at night, its screen lighting your face; shut in the morning.
      if (!morning) {
        c2.fillStyle = col('#2d2d2f', '#9a9a9c');
        c2.fillRect(936, 540, 60, 4);
        c2.strokeStyle = col('#2d2d2f', '#9a9a9c');
        c2.lineWidth = 3;
        c2.lineCap = 'round';
        c2.beginPath();
        c2.moveTo(937, 541);
        c2.lineTo(926, 494);
        c2.stroke();
        if (lamp > 0.01) {
          c2.strokeStyle = `rgba(223,230,239,${(0.9 * lamp).toFixed(3)})`;
          c2.lineWidth = 1.2;
          c2.beginPath();
          c2.moveTo(939.5, 538);
          c2.lineTo(929.5, 496);
          c2.stroke();
          const g = c2.createRadialGradient(944, 512, 0, 944, 512, 96);
          g.addColorStop(0, `rgba(223,230,239,${(0.2 * lamp).toFixed(3)})`);
          g.addColorStop(1, 'rgba(223,230,239,0)');
          c2.fillStyle = g;
          c2.beginPath();
          c2.arc(944, 512, 96, 0, 7);
          c2.fill();
        }
      } else {
        c2.fillStyle = col('#2d2d2f', '#a3a3a6');
        c2.fillRect(880, 538, 62, 6);
        // A cup, and its steam.
        c2.globalAlpha = who;
        c2.fillStyle = col('#d9d4c9', '#f7f5f0');
        c2.beginPath();
        c2.roundRect(994, 524, 16, 20, [1, 1, 4, 4]);
        c2.fill();
        c2.strokeStyle = col('#d9d4c9', '#f7f5f0');
        c2.lineWidth = 2.4;
        c2.beginPath();
        c2.arc(992, 532, 4.5, 1.6, 4.7);
        c2.stroke();
        c2.strokeStyle = 'rgba(120,120,120,.35)';
        c2.lineWidth = 1.4;
        const s = reduced ? 0 : Math.sin(t * 9) * 1.5;
        c2.beginPath();
        c2.moveTo(999, 518);
        c2.quadraticCurveTo(996 + s, 510, 1000, 502);
        c2.moveTo(1005, 518);
        c2.quadraticCurveTo(1008 - s, 508, 1004, 498);
        c2.stroke();
        c2.globalAlpha = 1;
      }
    }

    // The pendant lamp. On the last frame its cord fades out above the shade, so no line crosses the words.
    if (x0 < LAMP + 60 && x1 > LAMP - 60) {
      const cord = col('#2a241e', '#8b847a');
      const fin = ramp(t, 10.45, 10.65);
      if (fin > 0.001) {
        const g = c2.createLinearGradient(0, 170, 0, 262);
        g.addColorStop(0, alpha(cord, 1 - fin));
        g.addColorStop(1, alpha(cord, 1));
        c2.strokeStyle = g;
      } else c2.strokeStyle = cord;
      c2.lineWidth = 1.5;
      c2.beginPath();
      c2.moveTo(LAMP, y0 - 10);
      c2.lineTo(LAMP, 300);
      c2.stroke();
      // The cone of light under the shade: soft at its edges, fading toward the table.
      if (lamp > 0.01) {
        const g = c2.createLinearGradient(0, 334, 0, 546);
        g.addColorStop(0, `rgba(${WARM},${(0.04 * lamp).toFixed(3)})`);
        g.addColorStop(1, `rgba(${WARM},${(0.01 * lamp).toFixed(3)})`);
        c2.fillStyle = g;
        for (let n = 0; n < 6; n++) {
          const spread = 0.62 + n * 0.11;
          c2.beginPath();
          c2.moveTo(LAMP - 40, 334);
          c2.lineTo(LAMP + 40, 334);
          c2.lineTo(LAMP + 196 * spread, 546);
          c2.lineTo(LAMP - 196 * spread, 546);
          c2.closePath();
          c2.fill();
        }
      }
      c2.fillStyle = col('#2f2922', '#6a6259');
      c2.beginPath();
      c2.moveTo(LAMP - 44, 334);
      c2.quadraticCurveTo(LAMP - 40, 298, LAMP, 298);
      c2.quadraticCurveTo(LAMP + 40, 298, LAMP + 44, 334);
      c2.closePath();
      c2.fill();
      c2.fillStyle =
        lamp > 0.01 ? `rgba(${WARM},${(0.95 * lamp).toFixed(3)})` : col('#2f2922', '#6a6259');
      c2.beginPath();
      c2.ellipse(LAMP, 334, 40, 3.5, 0, 0, 7);
      c2.fill();
    }
  }

  /** The handover: the flash turns into a photo of the list, it develops, and one line is written under it in pencil. Then it goes. */
  function drawCard(t: number, c: Cam, reduced: boolean) {
    // It appears under the flash and leaves by sliding out of frame, so it never fades.
    const on = reduced ? t >= 4.36 && t < 5 : t >= 4.345 && t < 5.08;
    if (!on) return;
    const im = narrow ? Math.min(W * 0.5, 210) : clamp(H * 0.27, 150, 240);
    const pad = im * 0.07,
      foot = im * 0.38;
    const cw = im + pad * 2;
    const fly = reduced ? 1 : ease(ramp(t, 4.36, 4.54));
    const dev = reduced ? 1 : ramp(t, 4.42, 4.64);
    const go = reduced ? 0 : ease(ramp(t, 4.94, 5.08));
    const rcv = reduced ? 0 : ramp(t, 4.88, 4.93);
    // It starts as the frame of the shot, at the scene's own scale, and settles where you can read it.
    const from = toScreen(c, LIST);
    const s0 = (c.z * S * CROP) / im;
    const rx = narrow ? W / 2 : W * 0.66,
      ry = narrow ? H * 0.5 : H * 0.4;
    const x = lerp(from.x, rx, fly) + go * W * 0.05;
    const y = lerp(from.y, ry, fly) + go * H * 0.95;
    const s = lerp(s0, 1, fly) * lerp(1, 0.94, go);
    const rot = lerp(0, narrow ? -0.035 : 0.045, fly) + go * 0.12;

    c2.setTransform(DPR, 0, 0, DPR, 0, 0);
    // A dim over the room keeps the eye on the photo.
    c2.fillStyle = `rgba(0,0,0,${(0.32 * fly * (1 - go)).toFixed(3)})`;
    c2.fillRect(0, 0, W, H);
    c2.translate(x, y);
    c2.rotate(rot);
    c2.scale(s, s);
    const top = -im / 2 - pad;
    const hgt = pad + im + foot;
    c2.fillStyle = 'rgba(0,0,0,.3)';
    c2.fillRect(-cw / 2 + 3, top + 6, cw, hgt);
    c2.fillStyle = '#ebe5d9';
    c2.fillRect(-cw / 2, top, cw, hgt);
    // The photo: the same door, drawn small.
    c2.save();
    c2.beginPath();
    c2.rect(-im / 2, -im / 2, im, im);
    c2.clip();
    c2.fillStyle = col('#3d352c', '#f4f2ed');
    c2.fillRect(-im / 2, -im / 2, im, im);
    c2.save();
    c2.scale(im / CROP, im / CROP);
    c2.translate(-LIST.x, -LIST.y);
    doorItems(t, reduced);
    c2.restore();
    // The flash lit it a little, and it develops out of white.
    c2.fillStyle = `rgba(255,246,230,${(0.08 + 0.92 * (1 - dev)).toFixed(3)})`;
    c2.fillRect(-im / 2, -im / 2, im, im);
    c2.restore();
    // One line under the photo, in the founder's hand. It turns blue as it is handed over.
    const fs = im * 0.074;
    const lx = -im / 2 + 1;
    const ink = '#2b2722';
    let tip: Pt | null = null;
    for (let n = 0; n < outcome.length; n++) {
      const line = outcome[n]!;
      const w = reduced ? 1 : n === 0 ? ramp(t, 4.6, 4.73) : ramp(t, 4.75, 4.86);
      const ly = im / 2 + foot * (n === 0 ? 0.4 : 0.78);
      hand(line, lx, ly, fs, -0.012, ink, w, im);
      if (rcv > 0) {
        c2.globalAlpha = rcv;
        hand(line, lx, ly, fs, -0.012, `rgb(${BLUE})`, w, im);
        c2.globalAlpha = 1;
      }
      if (!reduced && w > 0 && w < 1)
        tip = { x: lx + Math.min(width(line, fs), im) * w, y: ly - fs * 0.35 };
    }
    if (tip) {
      c2.save();
      c2.translate(tip.x, tip.y);
      c2.scale(fs / 5.5, fs / 5.5);
      pencil(0, 0, 1, 0);
      c2.restore();
    }
  }

  const clock = (minutes: number) => {
    const total = (18 * 60 + Math.round(minutes)) % 1440;
    const h = Math.floor(total / 60);
    return `${((h + 11) % 12) + 1}:${String(total % 60).padStart(2, '0')} ${h < 12 ? 'a.m.' : 'p.m.'}`;
  };

  function draw({ t, reduced }: { t: number; reduced: boolean }) {
    last = { t, reduced };
    const c = cam(t);
    const lamp = 1 - ramp(t, 6.5, 6.58);
    const pre = ramp(t, 6.75, 7.05);
    const dawn = ramp(t, 6.98, 7.36);
    // Morning comes quickly, while the camera moves, so the room never sits in a flat gray.
    const day = ease(ramp(t, 7.34, 7.52));
    tone.day = day;
    tone.off = (1 - lamp) * (1 - day);
    tone.cool = dawn * (1 - day) * 0.55;

    const theme: StoryTheme = day > 0.5 ? 'light' : 'dark';
    if (theme !== lastTheme) {
      lastTheme = theme;
      opts.onTheme(theme);
    }
    scrimNight.style.opacity = (1 - day).toFixed(3);
    scrimDay.style.opacity = (day * (1 - 0.75 * ramp(t, 10.4, 10.7))).toFixed(3);

    drawRoom(t, c, { lamp, pre, dawn }, reduced);
    // A soft vignette keeps the night close around the light. It is a DOM layer, so the compositor paints it, not the canvas.
    // With the lamp off the room is dark already: a lighter vignette, so its gradient never bands.
    vignette.style.opacity = ((1 - day) * (0.45 + 0.55 * lamp)).toFixed(3);
    const ls = lights(c, t, reduced);
    // Lights out in the town show only through the window.
    const outside = ls.filter((l) => l.outside);
    if (outside.length) {
      room(c);
      c2.save();
      c2.beginPath();
      c2.rect(WIN.x0, WIN.y0, WIN.x1 - WIN.x0, WIN.y1 - WIN.y0);
      c2.clip();
      drawLights(outside, day);
      c2.restore();
    }
    drawLights(
      ls.filter((l) => !l.outside),
      day,
    );

    // The photo: a viewfinder closes on the list, then the flash.
    const vf = ramp(t, 4.26, 4.32) * (1 - ramp(t, 4.38, 4.44));
    if (vf > 0.01) {
      const a = toScreen(c, { x: LIST.x - LIST.w / 2, y: LIST.y - LIST.h / 2 });
      const b = toScreen(c, { x: LIST.x + LIST.w / 2, y: LIST.y + LIST.h / 2 });
      const grow = lerp(1.22, 1.06, ease(ramp(t, 4.26, 4.34)));
      const cx = (a.x + b.x) / 2,
        cy = (a.y + b.y) / 2;
      const hw = ((b.x - a.x) / 2) * grow,
        hh = ((b.y - a.y) / 2) * grow;
      const arm = Math.min(hw, hh) * 0.22;
      c2.setTransform(DPR, 0, 0, DPR, 0, 0);
      c2.strokeStyle = `rgba(255,255,255,${(0.9 * vf).toFixed(3)})`;
      c2.lineWidth = 2.5;
      c2.lineCap = 'round';
      c2.beginPath();
      for (const [sx, sy] of [
        [-1, -1],
        [1, -1],
        [1, 1],
        [-1, 1],
      ] as const) {
        const px = cx + sx * hw,
          py = cy + sy * hh;
        c2.moveTo(px - sx * arm, py);
        c2.lineTo(px, py);
        c2.lineTo(px, py - sy * arm);
      }
      c2.stroke();
    }
    flash.style.opacity = reduced
      ? '0'
      : (0.7 * ramp(t, 4.33, 4.36) * (1 - ramp(t, 4.36, 4.5))).toFixed(3);
    drawCard(t, c, reduced);

    status.textContent = t < 2.7 ? (months[monthAt(t).shown] ?? '') : clock(piecewise(MINUTES, t));
    status.style.opacity = (1 - ramp(t, 10.55, 10.69)).toFixed(3);
  }

  // The list is drawn in the site font: draw again once it has loaded.
  document.fonts?.ready.then(() => {
    widths.clear();
    if (last) draw(last);
  });

  return { resize, draw };
}
