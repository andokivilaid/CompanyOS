/**
 * Art module for the "under your own roof" story (/stories/own-roof): a
 * five-floor brick house on a canal at dusk, opened like a dollhouse, drawn on
 * one canvas, and the timeline that drives it from the scroll position. Raw
 * colors live here by design (graphic-elements.md, art modules); the brand
 * audit skips `stories/art/`.
 *
 * The story runs on one number, `t`, from 0 to 11: one unit per screen of
 * scroll. Every part reads `t` and nothing else, so the page is the same
 * picture at the same scroll position, forwards or backwards. Act two (the
 * company's papers fly to the far tower) runs on its own clock, `act2(t)`, so
 * the rewind replays it exactly backwards.
 */
import { clamp, ease, lerp, mix, piecewise, ramp, seeded } from '../engine/motion';
import type { Part, Parts, Scene, Timeline } from '../engine/scroll-story';

type Pt = readonly [number, number];
/** A camera key: when, and the world box to fit on a wide and on a narrow screen (center x, center y, width, height). */
type Box = readonly [number, number, number, number];
type Key = readonly [number, Box, Box];
type Cam = { x: number; y: number; z: number };
type Room = {
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  wall: string;
  lamp: Pt;
  out: number;
  off: number;
};
type Paper = { x: number; y: number; w: number; h: number; room: number; at: number; cell: number };
type Person = { x: number; floor: number; sit: boolean; face: 1 | -1; room: number };
type Agent = { path: Pt[]; lens: number[]; len: number; enter: number; room: number };
type Facade = {
  x: number;
  w: number;
  top: number;
  gable: 0 | 1 | 2;
  tone: number;
  warm: { x: number; y: number; off: number }[];
};
type Layer = {
  d: number;
  k: number;
  px: number;
  py: number;
  x0: number;
  x1: number;
  y0: number;
  y1: number;
};

const TAU = Math.PI * 2;
const WARM = '246,238,220';
const BLUE = '0,153,255';
const PAPER = '#f2e8d2';
const INK = '#3a3027';
const PERSON = '#261c16';
const GY = 760;
const WY = 778;
const HX0 = 480;
const HX1 = 920;

/** Eleven screens: one caption each, the last frame on the eleventh; with reduced motion, the still each caption describes. */
export const OWN_ROOF_TIMELINE: Timeline = {
  screens: 11,
  captions: [
    [-1, 1.3],
    [1.45, 2.4],
    [2.55, 3.4],
    [3.55, 5.15],
    [5.42, 6.02],
    [6.2, 6.8],
    [6.98, 7.56],
    [7.72, 8.32],
    [9.25, 10.15],
  ],
  rest: [0.95, 2.1, 3.1, 4.92, 5.86, 6.68, 7.42, 8.18, 9.42, 10.02, 10.7],
  final: 10.25,
};

/* Beat times, in story units. */
/** Act two plays backwards: the papers fly home. */
const REWIND: Pt = [3.5, 4.3];
/** The front door lets the agents in, then shuts. */
const DOOR_IN: Pt = [4.46, 4.98];
const SPEED = 1600;
/** The attic: the plan unrolls, a copy goes to the second board, a glass passes over it. */
const ATTIC = 5.4;
const LEDGER_AT = 6.24;
const LEDGER_STEP = 0.045;
const SIGN: Pt = [6.5, 6.62];
const CUPBOARD_AT = 7.0;
/** The hall: two shade swaps, then a glint on the keys. */
const SWAPS = [7.82, 7.98];
const SWAP_LEN = 0.13;
const GLINT: Pt = [8.1, 8.26];

/* The clock, in minutes after 5:00 p.m. It runs backwards while the story rewinds. */
const MINUTES: Pt[] = [
  [0, 12],
  [1.45, 14],
  [2.6, 41],
  [REWIND[0], 44],
  [REWIND[1], 12],
  [5.15, 22],
  [6.02, 48],
  [6.8, 77],
  [7.56, 106],
  [8.32, 131],
  [8.8, 204],
  [9.7, 228],
  [11, 236],
];

/** Act two's own clock: the story time until the rewind, then the same span played backwards, then held before the papers leave. */
const act2 = (t: number) =>
  t < REWIND[0] ? t : t < REWIND[1] ? lerp(2.62, 1.4, ease(ramp(t, REWIND[0], REWIND[1]))) : 1.4;

/* The house: rooms ground to attic. `out` orders the papers' departure (top floor first), `off` is when the lamp goes out. */
const ROOMS: Room[] = [
  { x0: 494, x1: 640, y0: 648, y1: 760, wall: '#55624f', lamp: [590, 668], out: 5, off: 9.505 }, // hall
  { x0: 640, x1: 906, y0: 648, y1: 760, wall: '#c8b28d', lamp: [700, 666], out: 4, off: 9.3 }, // kitchen
  { x0: 494, x1: 906, y0: 546, y1: 640, wall: '#bfa47f', lamp: [646, 564], out: 3, off: 9.12 }, // office
  { x0: 494, x1: 906, y0: 444, y1: 538, wall: '#8a684a', lamp: [628, 462], out: 2, off: 8.92 }, // archive
  { x0: 494, x1: 906, y0: 342, y1: 436, wall: '#b3856a', lamp: [674, 368], out: 1, off: 8.83 }, // meeting room
  { x0: 494, x1: 906, y0: 256, y1: 334, wall: '#cbb592', lamp: [774, 272], out: 0, off: 8.74 }, // attic
];
/** The steep stair: one flight per floor, foot to head. */
const FLIGHTS: [Pt, Pt][] = [
  [
    [836, 760],
    [898, 640],
  ],
  [
    [898, 640],
    [838, 538],
  ],
  [
    [838, 538],
    [898, 436],
  ],
  [
    [898, 436],
    [838, 334],
  ],
];
const HOOK: Pt = [582, 710];
const DOOR = { x: 516, y: 684, w: 40, h: 76 };
const SHEET = { x: 588, y: 266, w: 68, h: 48 };
/** The second board in the attic, on the wall, where the copy of the plan is pinned. */
const BOARD = { x: 666, y: 261, w: 80, h: 58 };
const FORK_DX = 84;
const BOOK = { x: 700, y: 572, w: 66, h: 32 };
const CUPBOARD = { x: 868, y: 716, w: 28, h: 44 };
/** The hall socket, and the two places on the bench where the spare shades wait. */
const SOCKET: Pt = [590, 668];
const SLOTS: Pt[] = [
  [607, 738],
  [626, 738],
];
/** The far tower, in its own layer: its top (above any frame), its half width, and the first row of its windows. */
const TOWER_TOP = -160;
const TW = 50;
const COLS = 10;
const CELL0 = -120;
const ROW = 6.8;
/** One column of the tower's windows. */
const CW = (2 * TW) / COLS;
const OCULUS: Pt = [834, 292];

/* Where the camera looks. Zoom fits each box to the screen, so a phone and a desktop each get a composed frame. */
const HOUSE: Box = [700, 505, 760, 770];
const N_HOUSE: Box = [700, 512, 470, 760];
const N_WIDE: Box = [700, 520, 470, 940];
const ATTIC_BOX: [Box, Box] = [
  [690, 268, 340, 212],
  [668, 300, 258, 340],
];
const OFFICE_BOX: [Box, Box] = [
  [735, 622, 270, 168],
  [726, 604, 128, 230],
];
const CUPBOARD_BOX: [Box, Box] = [
  [872, 738, 176, 114],
  [874, 736, 100, 200],
];
const HALL_BOX: [Box, Box] = [
  [592, 712, 236, 148],
  [575, 774, 126, 260],
];
const KEYS: Key[] = [
  [0, [588, 712, 124, 80], [584, 708, 66, 140]],
  [0.22, [588, 712, 124, 80], [584, 708, 66, 140]],
  [0.85, [800, 540, 1240, 900], N_WIDE],
  [1.5, [800, 540, 1240, 900], N_WIDE],
  [2.5, [930, 480, 1260, 840], [900, 470, 470, 940]],
  [3.45, [1010, 470, 1220, 800], [1010, 440, 460, 940]],
  [3.55, [1010, 470, 1220, 800], [1010, 440, 460, 940]],
  [REWIND[1], HOUSE, N_HOUSE],
  [5.15, HOUSE, N_HOUSE],
  [5.42, ...ATTIC_BOX],
  [6.02, ...ATTIC_BOX],
  [6.12, [700, 450, 460, 330], [700, 460, 240, 460]],
  [6.22, ...OFFICE_BOX],
  [6.8, ...OFFICE_BOX],
  [7.0, ...CUPBOARD_BOX],
  [7.56, ...CUPBOARD_BOX],
  [7.74, ...HALL_BOX],
  [8.32, ...HALL_BOX],
  [8.75, HOUSE, N_HOUSE],
  [9.0, HOUSE, N_HOUSE],
  [9.36, [660, 690, 380, 236], [640, 690, 230, 420]],
  [9.68, [660, 690, 380, 236], [640, 690, 230, 420]],
  [9.98, [740, 520, 900, 720], N_WIDE],
  [10.1, [740, 520, 900, 720], N_WIDE],
  [10.5, [740, 222, 900, 720], [700, 256, 470, 940]],
  [11, [740, 222, 900, 720], [700, 256, 470, 940]],
];

/* The last person's walk at lock-up: feet x and floor y, keyed by t. */
const WALK_X: Pt[] = [
  [9.1, 770],
  [9.17, 896],
  [9.25, 836],
  [9.35, 592],
  [9.47, 592],
  [9.49, 572],
  [9.53, 572],
  [9.6, 538],
  [9.66, 530],
];
const WALK_Y: Pt[] = [
  [9.1, 640],
  [9.17, 640],
  [9.25, 760],
];
/** The hand goes up to the hook and comes back with the keys. */
const REACH: Pt = [9.36, 9.47];
/** The last one steps through the open door: from here the closing leaf covers them. */
const OUT_AT = 9.56;

function buildTown() {
  const rnd = seeded(29);
  // The street: neighbours left and right, hand placed so the house sits in a row.
  const spots: [number, number, number, 0 | 1 | 2][] = [
    [304, 176, 318, 0],
    [160, 144, 372, 1],
    [-20, 180, 322, 2],
    [-210, 190, 352, 0],
    [-400, 190, 330, 1],
    [-590, 190, 316, 2],
    [-790, 200, 346, 0],
    [920, 168, 384, 1],
    [1088, 150, 350, 0],
    [1238, 196, 404, 2],
    [1434, 170, 362, 1],
    [1604, 190, 340, 0],
    [1794, 200, 318, 2],
    [1994, 190, 344, 1],
  ];
  const facades: Facade[] = spots.map(([x, w, top, gable], i) => {
    const warm: Facade['warm'] = [];
    const bays = Math.max(2, Math.floor((w - 24) / 46));
    const step = (w - 24) / bays;
    const lim = top + (gable === 1 ? 20 : 64);
    for (let y = GY - 72; y > lim; y -= 96) {
      for (let b = 0; b < bays; b++) {
        const lit = rnd() < 0.2;
        const off = rnd() < 0.3 ? 99 : 8.7 + rnd() * 1.1;
        if (lit && !(y === GY - 72 && b === Math.floor(bays / 2) && bays > 2))
          warm.push({ x: x + 12 + step * b + step / 2 - 9, y, off });
      }
    }
    return { x, w, top, gable, tone: i % 3, warm };
  });
  // The company's knowledge: small warm papers in every room.
  const spots2: [number, number, number, number, number][] = [
    [601, 688, 7, 9, 0],
    [612, 690, 8, 10, 0],
    [711, 682, 7, 9, 1],
    [721, 680, 7, 10, 1],
    [731, 684, 6, 8, 1],
    [556, 568, 8, 11, 2],
    [604, 564, 4, 12, 2],
    [609, 563, 4, 13, 2],
    [614, 564, 4, 12, 2],
    [606, 586, 5, 12, 2],
    [621, 585, 5, 13, 2],
    [516, 461, 4, 13, 3],
    [521, 460, 5, 14, 3],
    [540, 483, 4, 13, 3],
    [559, 505, 5, 13, 3],
    [596, 461, 4, 13, 3],
    [601, 462, 4, 12, 3],
    [626, 505, 5, 13, 3],
    [632, 504, 4, 14, 3],
    [676, 483, 5, 13, 3],
    [681, 484, 4, 12, 3],
    [700, 461, 4, 13, 3],
    [722, 505, 5, 13, 3],
    [565, 357, 9, 11, 4],
    [578, 362, 8, 10, 4],
    [592, 356, 9, 12, 4],
    [606, 364, 8, 9, 4],
    [620, 358, 9, 11, 4],
    [526, 296, 8, 11, 5],
    [538, 300, 8, 10, 5],
    [548, 292, 7, 10, 5],
  ];
  const perRoom = [0, 0, 0, 0, 0, 0];
  const papers: Paper[] = spots2.map(([x, y, w, h, room], i) => ({
    x,
    y,
    w,
    h,
    room,
    cell: i,
    at: 1.45 + ROOMS[room]!.out * 0.09 + perRoom[room]!++ * 0.026,
  }));
  // The far tower's windows: a few lit for other tenants, and one cell for each of your papers.
  const cells: { c: number; r: number; a: number }[] = [];
  for (let r = 0; r < 130; r++)
    for (let c = 0; c < COLS; c++) if (rnd() < 0.12) cells.push({ c, r, a: 0.1 + rnd() * 0.2 });
  const mine: { c: number; r: number }[] = [];
  while (mine.length < papers.length) {
    const cell = { c: Math.floor(rnd() * COLS), r: 34 + Math.floor(rnd() * 16) };
    if (!mine.some((m) => m.c === cell.c && m.r === cell.r)) mine.push(cell);
  }
  // Agents: in through the front door, up the stair, each to a seat beside the work.
  const door: Pt = [536, 734];
  const up: Pt[] = [
    [836, 734],
    [898, 614],
    [838, 512],
    [898, 410],
    [838, 308],
  ];
  const route = (floors: number, ...end: Pt[]): Pt[] => [
    door,
    ...up.slice(0, floors ? floors + 1 : 0),
    ...end,
  ];
  const agents: Agent[] = [
    { path: route(4, [758, 308], [758, 298]), enter: 4.52, room: 5 },
    { path: route(3, [726, 410], [726, 396]), enter: 4.57, room: 4 },
    { path: route(2, [712, 512], [712, 506]), enter: 4.62, room: 3 },
    { path: route(1, [682, 614], [682, 592]), enter: 4.67, room: 2 },
    { path: route(1, [540, 614], [540, 596]), enter: 4.72, room: 2 },
    { path: route(0, [686, 734], [686, 722]), enter: 4.78, room: 1 },
  ].map((a) => {
    const lens = [0];
    for (let i = 1; i < a.path.length; i++) {
      const [ax, ay] = a.path[i - 1]!;
      const [bx, by] = a.path[i]!;
      lens.push(lens[i - 1]! + Math.hypot(bx - ax, by - ay));
    }
    return { ...a, lens, len: lens[lens.length - 1]! };
  });
  const people: Person[] = [
    { x: 768, floor: 760, sit: false, face: -1, room: 1 },
    { x: 588, floor: 640, sit: true, face: -1, room: 2 },
    { x: 760, floor: 538, sit: false, face: -1, room: 3 },
    { x: 618, floor: 436, sit: true, face: 1, room: 4 },
    { x: 570, floor: 334, sit: false, face: 1, room: 5 },
  ];
  const stars = Array.from({ length: 110 }, () => ({
    x: rnd() * 2600 - 500,
    y: rnd() * 380,
    r: 0.5 + rnd() * 1.1,
    a: 0.25 + rnd() * 0.6,
  }));
  return { facades, papers, cells, mine, agents, people, stars };
}

/** A soft round light, drawn once and stamped wherever a lamp or an agent glows. */
function glowSprite(rgb: string, falloff: number) {
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const g = c.getContext('2d')!;
  const rg = g.createRadialGradient(64, 64, 0, 64, 64, 64);
  rg.addColorStop(0, `rgba(${rgb},1)`);
  rg.addColorStop(falloff, `rgba(${rgb},0.35)`);
  rg.addColorStop(1, `rgba(${rgb},0)`);
  g.fillStyle = rg;
  g.fillRect(0, 0, 128, 128);
  return c;
}

/** Static shapes, built once: each becomes one fill per frame. */
function buildPaths(facades: Facade[]) {
  const P = () => new Path2D();
  const bodies = [P(), P(), P()];
  const roofs = P();
  const trims = P();
  const frames = P();
  const glass = P();
  const bars = P();
  const doors = P();
  for (const f of facades) {
    const body = bodies[f.tone]!;
    const { x, w, top } = f;
    if (f.gable === 0) {
      // A stepped gable.
      const s = w * 0.1;
      body.moveTo(x, GY);
      body.lineTo(x, top + 64);
      for (let i = 0; i < 3; i++) {
        body.lineTo(x + s * i, top + 64 - i * 16);
        body.lineTo(x + s * (i + 1), top + 64 - i * 16);
      }
      body.lineTo(x + s * 3, top + 16);
      body.lineTo(x + w - s * 3, top + 16);
      for (let i = 2; i >= 0; i--) {
        body.lineTo(x + w - s * (i + 1), top + 64 - i * 16);
        body.lineTo(x + w - s * i, top + 64 - i * 16);
      }
      body.lineTo(x + w, GY);
      body.closePath();
      trims.rect(x + s * 3 - 2, top + 12, w - s * 6 + 4, 5);
    } else if (f.gable === 1) {
      // A flat top with a stone cornice.
      body.rect(x, top + 10, w, GY - top - 10);
      trims.rect(x - 3, top + 2, w + 6, 9);
    } else {
      // A pitched roof.
      body.rect(x, top + 52, w, GY - top - 52);
      roofs.moveTo(x - 3, top + 54);
      roofs.lineTo(x + w / 2, top);
      roofs.lineTo(x + w + 3, top + 54);
      roofs.closePath();
    }
    const bays = Math.max(2, Math.floor((w - 24) / 46));
    const step = (w - 24) / bays;
    const lim = top + (f.gable === 1 ? 20 : 64);
    for (let y = GY - 72; y > lim; y -= 96) {
      for (let b = 0; b < bays; b++) {
        const wx = x + 12 + step * b + step / 2 - 9;
        if (y === GY - 72 && b === Math.floor(bays / 2) && bays > 2) {
          // A front door on the ground floor, under a small fanlight.
          frames.rect(wx - 2.5, GY - 52, 23, 52);
          doors.rect(wx, GY - 48, 18, 48);
          glass.rect(wx, GY - 60, 18, 7);
          continue;
        }
        frames.rect(wx - 2, y - 2, 22, 34);
        glass.rect(wx, y, 18, 30);
        bars.rect(wx + 8.4, y, 1.2, 30);
        bars.rect(wx, y + 11, 18, 1.2);
      }
    }
  }
  // The house itself: brick side walls, floors, the mansard roof, the chimney.
  const brick = P();
  brick.rect(HX0, 334, 14, GY - 334);
  brick.rect(HX1 - 14, 334, 14, GY - 334);
  brick.rect(812, 196, 24, 44);
  const slabs = P();
  slabs.rect(494, 640, 340, 8);
  slabs.rect(880, 640, 26, 8);
  slabs.rect(494, 538, 358, 8);
  slabs.rect(494, 436, 340, 8);
  slabs.rect(880, 436, 26, 8);
  slabs.rect(494, 334, 358, 8);
  slabs.rect(HX0 - 4, GY, HX1 - HX0 + 8, 5);
  const stone = P();
  stone.rect(HX0 - 10, 326, 24, 10);
  stone.rect(HX1 - 14, 326, 24, 10);
  stone.rect(808, 192, 32, 5);
  const roof = P();
  roof.moveTo(HX0 - 6, 328);
  roof.lineTo(530, 236);
  roof.lineTo(870, 236);
  roof.lineTo(HX1 + 6, 328);
  roof.closePath();
  roof.moveTo(494, 334);
  roof.lineTo(546, 256);
  roof.lineTo(854, 256);
  roof.lineTo(906, 334);
  roof.closePath();
  const stair = P();
  for (const [[ax, ay], [bx, by]] of FLIGHTS) {
    const n = 12;
    stair.moveTo(ax, ay);
    for (let i = 0; i < n; i++) {
      const x0 = lerp(ax, bx, i / n);
      const y1 = lerp(ay, by, (i + 1) / n);
      stair.lineTo(x0, y1);
      stair.lineTo(lerp(ax, bx, (i + 1) / n), y1);
    }
    stair.lineTo(bx, by + 9);
    stair.lineTo(ax + Math.sign(bx - ax) * 6, ay);
    stair.closePath();
  }
  // Furniture: dark silhouettes and mid-tone wood, by room.
  const dark = ROOMS.map(() => P());
  const wood = ROOMS.map(() => P());
  const d = (r: number, x: number, y: number, w: number, h: number) => dark[r]!.rect(x, y, w, h);
  const wd = (r: number, x: number, y: number, w: number, h: number) => wood[r]!.rect(x, y, w, h);
  // Hall: a cork board, a small bench.
  wd(0, 597, 683, 30, 26);
  wd(0, 600, 738, 34, 3);
  d(0, 603, 741, 2.5, 19);
  d(0, 629, 741, 2.5, 19);
  // Kitchen: table and chairs, the counter, a kettle, jars, and the closet under the stair.
  d(1, 662, 732, 46, 3);
  d(1, 665, 735, 2.5, 25);
  d(1, 703, 735, 2.5, 25);
  d(1, 650, 712, 2.5, 48);
  d(1, 650, 740, 12, 2.5);
  d(1, 717.5, 712, 2.5, 48);
  d(1, 708, 740, 12, 2.5);
  wd(1, 732, 730, 76, 30);
  d(1, 730, 727, 80, 3.5);
  d(1, 751, 733, 1, 24);
  d(1, 770, 733, 1, 24);
  d(1, 789, 733, 1, 24);
  d(1, 741, 719, 10, 8);
  d(1, 760, 694, 44, 2);
  wd(1, 764, 685, 6, 9);
  wd(1, 774, 687, 5, 7);
  wd(1, 786, 684, 7, 10);
  wood[1]!.moveTo(841, GY);
  wood[1]!.lineTo(906, GY);
  wood[1]!.lineTo(906, 641);
  wood[1]!.lineTo(897, 648);
  wood[1]!.closePath();
  // Office: a desk, a bookcase, the lectern that holds the ledger.
  d(2, 510, 610, 64, 3);
  d(2, 513, 613, 2.5, 27);
  d(2, 569, 613, 2.5, 27);
  wd(2, 600, 556, 2.5, 84);
  wd(2, 649.5, 556, 2.5, 84);
  wd(2, 598, 553, 56, 3);
  wd(2, 600, 576, 52, 2);
  wd(2, 600, 598, 52, 2);
  wd(2, 600, 620, 52, 2);
  d(2, 730, 606, 6, 30);
  d(2, 718, 636, 30, 4);
  d(2, 696, 603, 74, 3);
  // Archive: three tall bookcases, a few boxes.
  for (const x of [510, 590, 670]) {
    wd(3, x, 452, 2.5, 86);
    wd(3, x + 67.5, 452, 2.5, 86);
    wd(3, x - 2, 449, 74, 3);
    for (const y of [474, 496, 518]) wd(3, x, y, 70, 2);
  }
  d(3, 548, 460, 14, 14);
  d(3, 640, 482, 16, 14);
  d(3, 700, 504, 14, 14);
  d(3, 562, 504, 14, 14);
  // Meeting room: a cork board, a long table, chairs.
  wd(4, 560, 352, 80, 38);
  d(4, 604, 406, 140, 3);
  d(4, 610, 409, 3, 27);
  d(4, 735, 409, 3, 27);
  d(4, 742, 384, 2.5, 52);
  d(4, 730, 412, 14, 2.5);
  d(4, 676, 392, 2.5, 14);
  // Attic: a beam and the drawing board's legs and frame.
  d(5, 546, 256, 308, 3);
  wd(5, 584, 262, 76, 56);
  d(5, 598, 318, 2.5, 16);
  d(5, 644, 318, 2.5, 16);
  return {
    bodies,
    roofs,
    trims,
    frames,
    glass,
    bars,
    doors,
    brick,
    slabs,
    stone,
    roof,
    stair,
    dark,
    wood,
  };
}

export function createOwnRoofScene(
  part: Part,
  _parts: Parts,
  opts: { art: { ledger: readonly string[]; label: string } },
): Scene {
  const canvas = part<HTMLCanvasElement>('house');
  const ctx = canvas.getContext('2d');
  if (!ctx) return { draw() {} };
  const c2 = ctx;
  const status = part('status');
  const scrim = part('scrim');
  const deep = part('scrim-deep');
  const FONT = getComputedStyle(canvas).fontFamily || 'sans-serif';

  const { facades, papers, cells, mine, agents, people, stars } = buildTown();
  const paths = buildPaths(facades);
  /** Each paper's progress on its flight to the tower, computed once per frame. */
  const flightU = new Float32Array(papers.length);
  const warmGlow = glowSprite(WARM, 0.25);
  const blueGlow = glowSprite(BLUE, 0.2);
  const lampGlows = [
    glowSprite('246,226,190', 0.3),
    glowSprite('246,238,220', 0.3),
    glowSprite('250,244,232', 0.3),
  ];

  let W = 0,
    H = 0,
    DPR = 1,
    S = 1,
    narrow = false,
    TX = 1270;
  let cams: [number, number, number, number][] = [];
  let towerBars = new Path2D();

  function resize(w: number, h: number, dpr: number) {
    W = w;
    H = h;
    DPR = dpr;
    canvas.width = Math.round(W * DPR);
    canvas.height = Math.round(H * DPR);
    S = Math.max(W / 1600, H / 900);
    narrow = W / S < 1000;
    const vw = W / S,
      vh = H / S;
    cams = KEYS.map(([t, wide, nar]) => {
      const [x, y, bw, bh] = narrow ? nar : wide;
      return [t, x, y, Math.min(vw / bw, vh / bh)];
    });
    // The tower stands on the horizon to the right: farther right on a wide screen, just past the roof on a phone.
    TX = narrow ? 905 : 1262;
    towerBars = new Path2D();
    for (let i = 1; i < COLS; i++)
      towerBars.rect(TX - TW + i * CW, TOWER_TOP + 40, 0.6, GY - TOWER_TOP - 40);
  }

  /** The camera between two keys. Zoom moves on a log scale and keeps the zoom target gliding to the center. */
  function cam(t: number): Cam {
    let i = 1;
    while (i < cams.length - 1 && t > cams[i]![0]) i++;
    const A = cams[i - 1]!,
      B = cams[i]!;
    const k = ease(clamp((t - A[0]) / (B[0] - A[0])));
    const z = Math.exp(lerp(Math.log(A[3]), Math.log(B[3]), k));
    const an = B[3] >= A[3] ? B : A;
    const ox = lerp((an[1] - A[1]) * A[3], (an[1] - B[1]) * B[3], k);
    const oy = lerp((an[2] - A[2]) * A[3], (an[2] - B[2]) * B[3], k);
    return { x: an[1] - ox / z, y: an[2] - oy / z, z };
  }

  /** Set the transform for a depth layer (1 = the street, smaller = farther) and return what it sees. */
  function layer(c: Cam, d: number): Layer {
    const z = 1 + (c.z - 1) * d;
    const px = 800 + (c.x - 800) * d;
    const py = 450 + (c.y - 450) * d;
    const k = z * S;
    c2.setTransform(DPR * k, 0, 0, DPR * k, DPR * (W / 2 - px * k), DPR * (H / 2 - py * k));
    return {
      d,
      k,
      px,
      py,
      x0: px - W / 2 / k,
      x1: px + W / 2 / k,
      y0: py - H / 2 / k,
      y1: py + H / 2 / k,
    };
  }
  const sx = (L: Layer, x: number) => W / 2 + (x - L.px) * L.k;
  const sy = (L: Layer, y: number) => H / 2 + (y - L.py) * L.k;

  function roomLight(i: number, t: number, a: number) {
    const r = ROOMS[i]!;
    const at = 1.45 + r.out * 0.09;
    const away = ramp(a, at + 0.12, at + 0.42);
    return (1 - 0.86 * away) * (1 - ramp(t, r.off, r.off + 0.05));
  }

  function paperFlight(p: Paper, a: number) {
    return ease(ramp(a, p.at, p.at + 0.46));
  }

  function agentAt(ag: Agent, t: number): [number, number, number] {
    const u = ease(ramp(t, ag.enter, ag.enter + ag.len / SPEED)) * ag.len;
    let i = 1;
    while (i < ag.lens.length - 1 && u > ag.lens[i]!) i++;
    const [ax, ay] = ag.path[i - 1]!;
    const [bx, by] = ag.path[i]!;
    const k = clamp((u - ag.lens[i - 1]!) / Math.max(1, ag.lens[i]! - ag.lens[i - 1]!));
    return [lerp(ax, bx, k), lerp(ay, by, k), ramp(t, ag.enter, ag.enter + 0.05)];
  }

  // Small drawing helpers, in world units on the current transform.
  const rect = (x: number, y: number, w: number, h: number, fill: string) => {
    c2.fillStyle = fill;
    c2.fillRect(x, y, w, h);
  };
  const stamp = (img: HTMLCanvasElement, x: number, y: number, r: number, a: number) => {
    if (a <= 0.01) return;
    c2.globalAlpha = Math.min(1, a);
    c2.drawImage(img, x - r, y - r, 2 * r, 2 * r);
    c2.globalAlpha = 1;
  };

  /** An arm from the shoulder to the hand, bent a little at the elbow. */
  function arm(x0: number, y0: number, x1: number, y1: number, face: number) {
    const mx = (x0 + x1) / 2 - face * 1.2,
      my = (y0 + y1) / 2 + 2.2;
    c2.lineWidth = 2.3;
    c2.beginPath();
    c2.moveTo(x0, y0);
    c2.quadraticCurveTo(mx, my, x1, y1);
    c2.stroke();
  }

  /** A person: a simple warm silhouette, standing, walking or seated on a chair. `face` is 1 to the right, -1 to the left. */
  function figure(
    x: number,
    floor: number,
    sit: boolean,
    face: number,
    walk: number,
    reach?: Pt,
    col = PERSON,
  ) {
    c2.fillStyle = c2.strokeStyle = col;
    c2.lineCap = 'round';
    c2.lineJoin = 'round';
    const torso = (top: number, bottom: number) => {
      c2.beginPath();
      c2.moveTo(x - 4.6, top + 4);
      c2.quadraticCurveTo(x - 4.6, top, x - 1, top);
      c2.lineTo(x + 1, top);
      c2.quadraticCurveTo(x + 4.6, top, x + 4.6, top + 4);
      c2.lineTo(x + 3.8, bottom);
      c2.lineTo(x - 3.8, bottom);
      c2.closePath();
      c2.fill();
      c2.fillRect(x - 1.1, top - 3, 2.2, 3.5);
      c2.beginPath();
      c2.arc(x + face * 0.5, top - 6.3, 4, 0, TAU);
      c2.fill();
    };
    if (sit) {
      // The chair: a back post behind the person, a seat, a front leg.
      c2.fillRect(x - face * 6.5 - 1, floor - 30, 2.2, 30);
      c2.fillRect(x - 7.5, floor - 15, 15, 2.2);
      c2.fillRect(x + face * 5.5 - 0.9, floor - 13, 1.8, 13);
      torso(floor - 33, floor - 14.5);
      c2.lineWidth = 3.6;
      c2.beginPath();
      c2.moveTo(x, floor - 15.5);
      c2.lineTo(x + face * 9, floor - 15.5);
      c2.lineTo(x + face * 9.6, floor - 1.5);
      c2.stroke();
      if (reach) arm(x + face * 1.5, floor - 30, reach[0], reach[1], face);
      else arm(x + face * 1.5, floor - 30, x + face * 11, floor - 21, face);
      return;
    }
    const sw = Math.sin(x * 0.3) * 4.2 * walk;
    c2.lineWidth = 3.3;
    c2.beginPath();
    c2.moveTo(x - 1.3, floor - 18);
    c2.lineTo(x - 1.3 + sw, floor - 1.6);
    c2.moveTo(x + 1.3, floor - 18);
    c2.lineTo(x + 1.3 - sw, floor - 1.6);
    c2.stroke();
    torso(floor - 37, floor - 17);
    const sx0 = x + face * 1.6,
      sy0 = floor - 34;
    if (reach) arm(sx0, sy0, reach[0], reach[1], face);
    else arm(sx0, sy0, x + face * 2.4 - sw * 0.7, floor - 20, face);
  }

  /** The ring of keys: an old brass bit key, a steel cylinder key, a small brass key and a leather tag. (x, y) is the ring's center. */
  function keys(x: number, y: number, alpha: number, glint: number) {
    if (alpha <= 0.01) return;
    c2.globalAlpha = alpha;
    const bunch = (dx: number, dy: number, shadow: boolean) => {
      const col = (hex: string) => (shadow ? 'rgba(0,0,0,0.26)' : hex);
      const hang = (ang: number, fn: () => void) => {
        c2.save();
        c2.translate(x + dx, y + 3.2 + dy);
        c2.rotate(ang);
        fn();
        c2.restore();
      };
      hang(-0.55, () => {
        c2.fillStyle = col('#6a3e26');
        c2.beginPath();
        c2.roundRect(-1.7, 1.4, 3.4, 7.2, 1.3);
        c2.arc(0, 2.6, 0.5, 0, TAU, true);
        c2.fill('evenodd');
      });
      hang(-0.2, () => {
        c2.fillStyle = col('#c39a52');
        c2.beginPath();
        c2.arc(0, 3, 2.1, 0, TAU);
        c2.arc(0, 3, 1.15, 0, TAU, true);
        c2.fill('evenodd');
        c2.fillRect(-0.45, 5, 0.9, 9.6);
        c2.fillRect(0.45, 11.7, 2.3, 0.9);
        c2.fillRect(0.45, 13.3, 2.3, 1.3);
        if (!shadow) {
          c2.fillStyle = '#e4c88c';
          c2.fillRect(-0.45, 5.2, 0.28, 9.2);
        }
      });
      hang(0.08, () => {
        c2.fillStyle = col('#aab1b9');
        c2.beginPath();
        c2.roundRect(-2.1, 0.6, 4.2, 4.6, 1.5);
        c2.arc(0, 1.9, 0.7, 0, TAU, true);
        c2.fill('evenodd');
        c2.fillRect(-1.3, 5.1, 2.6, 0.8);
        c2.beginPath();
        c2.moveTo(-0.9, 5.9);
        c2.lineTo(0.9, 5.9);
        c2.lineTo(0.9, 7.2);
        c2.lineTo(1.6, 7.6);
        c2.lineTo(0.9, 8.4);
        c2.lineTo(1.6, 9.2);
        c2.lineTo(0.9, 10.1);
        c2.lineTo(1.5, 11.2);
        c2.lineTo(0.9, 12.2);
        c2.lineTo(0.9, 13.6);
        c2.lineTo(0, 14.6);
        c2.lineTo(-0.9, 13.6);
        c2.closePath();
        c2.fill();
        if (!shadow) {
          c2.fillStyle = '#dde2e7';
          c2.fillRect(-0.9, 6.1, 0.3, 7.4);
        }
      });
      hang(0.34, () => {
        c2.fillStyle = col('#b38a45');
        c2.beginPath();
        c2.arc(0, 2.3, 1.6, 0, TAU);
        c2.arc(0, 2.3, 0.8, 0, TAU, true);
        c2.fill('evenodd');
        c2.fillRect(-0.35, 3.9, 0.7, 5.6);
        c2.fillRect(0.35, 8, 1.3, 1.2);
      });
      c2.strokeStyle = col('#c3c8cd');
      c2.lineWidth = 0.42;
      c2.beginPath();
      c2.arc(x + dx, y + dy, 3.2, 0, TAU);
      c2.stroke();
    };
    bunch(0.7, 0.9, true);
    bunch(0, 0, false);
    if (glint > 0.01) {
      // A glint on the old key's bow.
      const gx = x - 3 * Math.sin(-0.2) - 0.8,
        gy = y + 3.2 + 3 * Math.cos(-0.2) - 1.2;
      const g = 3.4 * glint;
      c2.fillStyle = `rgba(255,248,230,${Math.min(1, glint).toFixed(3)})`;
      c2.beginPath();
      c2.moveTo(gx, gy - g);
      c2.lineTo(gx + 0.3, gy);
      c2.lineTo(gx, gy + g);
      c2.lineTo(gx - 0.3, gy);
      c2.moveTo(gx - g, gy);
      c2.lineTo(gx, gy + 0.3);
      c2.lineTo(gx + g, gy);
      c2.lineTo(gx, gy - 0.3);
      c2.fill();
    }
    c2.globalAlpha = 1;
  }

  /** The house's own plan, drawn small on a sheet: walls, floors, the roof, the stair. */
  function plan(cx: number, cy: number, s: number) {
    const X = (x: number) => cx + (x - 700) * s;
    const Y = (y: number) => cy + (y - 500) * s;
    c2.strokeStyle = INK;
    c2.lineWidth = 0.32;
    c2.beginPath();
    c2.rect(X(HX0), Y(334), (HX1 - HX0) * s, (GY - 334) * s);
    c2.moveTo(X(HX0 - 6), Y(328));
    c2.lineTo(X(530), Y(236));
    c2.lineTo(X(870), Y(236));
    c2.lineTo(X(HX1 + 6), Y(328));
    c2.rect(X(812), Y(196), 24 * s, 40 * s);
    for (const y of [640, 538, 436]) {
      c2.moveTo(X(494), Y(y));
      c2.lineTo(X(906), Y(y));
    }
    for (const [[ax, ay], [bx, by]] of FLIGHTS) {
      c2.moveTo(X(ax), Y(ay));
      c2.lineTo(X(bx), Y(by));
    }
    c2.rect(X(DOOR.x), Y(DOOR.y), DOOR.w * s, DOOR.h * s);
    c2.moveTo(X(640), Y(648));
    c2.lineTo(X(640), Y(GY));
    c2.stroke();
    c2.lineWidth = 0.16;
    c2.beginPath();
    c2.moveTo(X(HX0), Y(GY + 30));
    c2.lineTo(X(HX1), Y(GY + 30));
    c2.moveTo(X(HX0), Y(GY + 24));
    c2.lineTo(X(HX0), Y(GY + 36));
    c2.moveTo(X(HX1), Y(GY + 24));
    c2.lineTo(X(HX1), Y(GY + 36));
    c2.stroke();
  }

  /** One of the three lamp shades with its anchor at (x, y), hung or resting. `lit` is the room's light; `bulb` lights the globe from inside. */
  function shade(kind: number, x: number, y: number, lit: number, bulb: number) {
    const l = 0.25 + 0.75 * lit;
    if (kind === 0) {
      c2.fillStyle = mix('#241f1a', [['#b58d4c', l]]);
      c2.beginPath();
      c2.ellipse(x, y + 0.5, 9, 7, 0, Math.PI, 0);
      c2.fill();
    } else if (kind === 1) {
      c2.fillStyle = mix('#1a201b', [['#3d5a45', l]]);
      c2.beginPath();
      c2.moveTo(x - 1.8, y - 7);
      c2.lineTo(x + 1.8, y - 7);
      c2.lineTo(x + 6.5, y + 1.5);
      c2.lineTo(x - 6.5, y + 1.5);
      c2.fill();
    } else {
      c2.fillStyle = '#1c1916';
      c2.fillRect(x - 1, y - 7, 2, 2);
      c2.fillStyle = mix('#3a3631', [
        ['#a39a88', 0.15 + 0.6 * lit],
        ['#fbf4e4', bulb],
      ]);
      c2.beginPath();
      c2.arc(x, y - 0.5, 5.4, 0, TAU);
      c2.fill();
    }
  }

  /** A pendant lamp: a cord from the ceiling, a bulb and the brass shade, lit by `on`. */
  function pendant(top: number, x: number, y: number, on: number) {
    c2.strokeStyle = '#1c1916';
    c2.lineWidth = 0.7;
    c2.beginPath();
    c2.moveTo(x, top);
    c2.lineTo(x, y - 6);
    c2.stroke();
    c2.fillStyle = mix('#4a453d', [['#fff6e2', on]]);
    c2.beginPath();
    c2.arc(x, y + 1.2, 2, 0, TAU);
    c2.fill();
    shade(0, x, y, on, 0);
  }

  function sky(dusk: number) {
    c2.setTransform(DPR, 0, 0, DPR, 0, 0);
    const g = c2.createLinearGradient(0, 0, 0, H);
    g.addColorStop(0, mix('#1f2c42', [['#05070b', dusk]]));
    g.addColorStop(0.5, mix('#495467', [['#0a0e15', dusk]]));
    g.addColorStop(0.8, mix('#8a776d', [['#121822', dusk]]));
    g.addColorStop(1, mix('#9a8070', [['#141a23', dusk]]));
    c2.fillStyle = g;
    c2.fillRect(0, 0, W, H);
  }

  function drawFar(c: Cam, dusk: number) {
    // Stars, once night falls.
    const night = ramp(dusk, 0.45, 0.9);
    if (night > 0.02) {
      const L = layer(c, 0.04);
      c2.fillStyle = '#ffffff';
      for (const s of stars) {
        if (s.x < L.x0 || s.x > L.x1 || s.y > L.y1) continue;
        c2.globalAlpha = s.a * night;
        c2.fillRect(s.x, s.y, s.r, s.r);
      }
      c2.globalAlpha = 1;
    }

    // The tower: far away, enormous, not yours. It holds your papers as warm windows once they arrive.
    const T = layer(c, 0.12);
    if (TX + TW + 10 > T.x0 && TX - TW - 10 < T.x1) {
      c2.fillStyle = mix('#3a4352', [['#141a23', dusk]]);
      c2.beginPath();
      c2.moveTo(TX - TW, TOWER_TOP + 40);
      c2.lineTo(TX + TW, TOWER_TOP);
      c2.lineTo(TX + TW, GY);
      c2.lineTo(TX - TW, GY);
      c2.fill();
      // The edge that still catches the last light.
      c2.fillStyle = mix('#7b8697', [['#1d2430', dusk]]);
      c2.fillRect(TX + TW - 7, TOWER_TOP + 3, 7, GY - TOWER_TOP);
      c2.fillStyle = `rgba(255,255,255,${(0.05 * (1 - dusk)).toFixed(3)})`;
      c2.fill(towerBars);
      c2.fillStyle = 'rgb(206,218,232)';
      const ty0 = T.y0 - 4,
        ty1 = T.y1;
      for (const cell of cells) {
        const y = CELL0 + cell.r * ROW;
        if (y < ty0 || y > ty1) continue;
        c2.globalAlpha = cell.a * lerp(0.6, 1, dusk);
        c2.fillRect(TX - TW + cell.c * CW + 1.4, y, CW - 2.8, 3.6);
      }
      c2.globalAlpha = 1;
      let lit = 0;
      for (let i = 0; i < papers.length; i++) lit += ramp(flightU[i]!, 0.97, 1);
      if (lit > 0) stamp(warmGlow, TX, CELL0 + 42 * ROW, 120, (0.45 * lit) / papers.length);
      for (let i = 0; i < papers.length; i++) {
        const on = ramp(flightU[i]!, 0.97, 1);
        if (on <= 0) continue;
        const m = mine[i]!;
        stamp(warmGlow, TX - TW + (m.c + 0.5) * CW, CELL0 + m.r * ROW + 1.8, 9, 0.3 * on);
        c2.fillStyle = 'rgb(255,214,150)';
        c2.globalAlpha = on;
        c2.fillRect(TX - TW + m.c * CW + 1.4, CELL0 + m.r * ROW, CW - 2.8, 3.6);
      }
      c2.globalAlpha = 1;
    }

    // The old town behind the street: roofs, a church spire, a dome.
    layer(c, 0.3);
    c2.fillStyle = mix('#3c4556', [['#0f131a', dusk]]);
    c2.beginPath();
    for (let x = -900; x < 2600; x += 70) {
      const h = 250 + ((x * 37) % 90);
      c2.rect(x, GY - h, 64, h);
      c2.moveTo(x - 2, GY - h);
      c2.lineTo(x + 32, GY - h - 30);
      c2.lineTo(x + 66, GY - h);
    }
    c2.rect(250, 230, 36, GY - 230);
    c2.moveTo(246, 232);
    c2.lineTo(268, 120);
    c2.lineTo(290, 232);
    c2.rect(1660, 330, 80, GY - 330);
    c2.moveTo(1660, 332);
    c2.ellipse(1700, 332, 40, 46, 0, Math.PI, 0);
    c2.rect(1698, 270, 4, 18);
    c2.fill();

    layer(c, 0.55);
    c2.fillStyle = mix('#2b3240', [['#0b0e13', dusk]]);
    c2.beginPath();
    for (let x = -1000; x < 2800; x += 96) {
      const h = 330 + ((x * 53) % 80);
      c2.rect(x, GY - h, 92, h);
      c2.moveTo(x - 3, GY - h);
      c2.lineTo(x + 46, GY - h - 44);
      c2.lineTo(x + 95, GY - h);
    }
    c2.fill();
  }

  function drawStreet(c: Cam, t: number, dusk: number, lights: number[], agentsOn: number) {
    const L = layer(c, 1);
    const shade = (hex: string) => mix(hex, [['#08090c', dusk * 0.8]]);
    // Neighbours: darker than the house, so its lit rooms lead.
    const tones = ['#4a2920', '#544739', '#32251f'];
    paths.bodies.forEach((p, i) => {
      c2.fillStyle = shade(tones[i]!);
      c2.fill(p);
    });
    c2.fillStyle = shade('#2c3039');
    c2.fill(paths.roofs);
    c2.fillStyle = shade('#7d705f');
    c2.fill(paths.trims);
    c2.fillStyle = shade('#8c8476');
    c2.fill(paths.frames);
    c2.fillStyle = mix('#1e2430', [['#0a0c11', dusk]]);
    c2.fill(paths.glass);
    c2.fillStyle = shade('#2a1a14');
    c2.fill(paths.doors);
    for (const f of facades) {
      if (f.x > L.x1 || f.x + f.w < L.x0) continue;
      for (const w of f.warm) {
        const on = 1 - ramp(t, w.off, w.off + 0.06);
        if (on <= 0.02) continue;
        c2.fillStyle = `rgba(${WARM},${(0.78 * on).toFixed(3)})`;
        c2.fillRect(w.x, w.y, 18, 30);
      }
    }
    c2.fillStyle = shade('#8c8476');
    c2.fill(paths.bars);

    // The quay, a street lamp, a bicycle, and the canal.
    rect(L.x0 - 10, GY, L.x1 - L.x0 + 20, WY - GY, shade('#4a443d'));
    rect(L.x0 - 10, GY, L.x1 - L.x0 + 20, 1.5, shade('#8a7f70'));
    c2.fillStyle = shade('#1e1c1b');
    c2.fillRect(1006, 690, 2.6, 70);
    c2.fillRect(1001, 680, 12.6, 11);
    c2.strokeStyle = shade('#1e1c1b');
    c2.lineWidth = 1.6;
    c2.beginPath();
    c2.arc(408, 750, 9, 0, TAU);
    c2.moveTo(445, 750);
    c2.arc(436, 750, 9, 0, TAU);
    c2.moveTo(408, 750);
    c2.lineTo(420, 736);
    c2.lineTo(436, 750);
    c2.moveTo(418, 736);
    c2.lineTo(434, 736);
    c2.lineTo(420, 750);
    c2.moveTo(434, 736);
    c2.lineTo(432, 730);
    c2.moveTo(420, 736);
    c2.lineTo(418, 732);
    c2.stroke();
    c2.fillStyle = `rgba(${WARM},0.92)`;
    c2.fillRect(1003, 682, 8.6, 7);
    stamp(warmGlow, 1007, 690, 70, 0.32);

    const wg = c2.createLinearGradient(0, WY, 0, WY + 260);
    wg.addColorStop(0, mix('#2b313b', [['#0a0d12', dusk]]));
    wg.addColorStop(1, mix('#12161c', [['#05070a', dusk]]));
    c2.fillStyle = wg;
    c2.fillRect(L.x0 - 10, WY, L.x1 - L.x0 + 20, Math.max(0, L.y1 - WY + 10));
    // Reflections: each lit room and window as broken bars in the water.
    const bar = (
      x0: number,
      x1: number,
      y0: number,
      y1: number,
      col: string,
      a: number,
      seed: number,
    ) => {
      if (a < 0.01) return;
      c2.fillStyle = col;
      const m0 = 2 * WY - y1,
        m1 = 2 * WY - y0;
      for (let i = 0; i < 6; i++) {
        const y = lerp(m0, m1, i / 6) + 2;
        const j = Math.sin(seed * 7.1 + i * 3.3) * 6;
        c2.globalAlpha = a * (1 - i / 7);
        c2.fillRect(x0 + 6 + j, y, x1 - x0 - 12 - Math.abs(j), 2.4);
      }
      c2.globalAlpha = 1;
    };
    ROOMS.forEach((r, i) => {
      if (i > 2) return;
      bar(r.x0, r.x1, r.y0, r.y1, `rgb(${WARM})`, 0.16 * lights[i]!, i);
      bar(r.x0, r.x1, r.y0, r.y1, `rgb(${BLUE})`, 0.2 * agentsOn * (1 - lights[i]!), i + 9);
    });
    bar(1000, 1014, 680, 700, `rgb(${WARM})`, 0.35, 3);
    for (const f of facades) {
      if (f.x > L.x1 || f.x + f.w < L.x0) continue;
      for (const w of f.warm) {
        if (w.y < 560) continue;
        const on = 1 - ramp(t, w.off, w.off + 0.06);
        bar(w.x, w.x + 18, w.y, w.y + 30, `rgb(${WARM})`, 0.2 * on, w.x);
      }
    }
    return L;
  }

  function drawHouse(
    L: Layer,
    t: number,
    a: number,
    dusk: number,
    lights: number[],
    reduced: boolean,
  ) {
    const skyCol = mix('#56627a', [['#0b0f16', dusk]]);
    const outside = (x: number, y: number, w: number, h: number) => rect(x, y, w, h, skyCol);
    const darkCol = '#16130f';
    const frame = (Lr: number) => mix(darkCol, [['#e2dacb', 0.15 + 0.85 * Lr]]);
    const seated = ROOMS.map(() => 0);
    const agentPos = agents.map((ag) => {
      const p = agentAt(ag, t);
      if (t > ag.enter + ag.len / SPEED) seated[ag.room] = p[2];
      return p;
    });

    // Rooms: back walls, lamplight, windows to the sky.
    rect(494, 256, 412, GY - 256, darkCol);
    ROOMS.forEach((r, i) => {
      if (r.x1 < L.x0 || r.x0 > L.x1 || r.y1 < L.y0 || r.y0 > L.y1) return;
      const Lr = lights[i]!;
      c2.fillStyle = mix(darkCol, [
        [r.wall, Lr * 0.92 + 0.08],
        ['#0f2234', seated[i]! * (1 - Lr) * 0.55],
      ]);
      if (i === 5) {
        c2.beginPath();
        c2.moveTo(494, 334);
        c2.lineTo(546, 256);
        c2.lineTo(854, 256);
        c2.lineTo(906, 334);
        c2.fill();
      } else c2.fillRect(r.x0, r.y0, r.x1 - r.x0, r.y1 - r.y0);
      if (i === 0) rect(494, 728, 146, 32, mix(darkCol, [['#3f4a3d', Lr * 0.92 + 0.08]]));
      if (i === 1) {
        outside(668, 664, 32, 40);
        rect(683, 664, 2, 40, frame(Lr));
        rect(668, 683, 32, 2, frame(Lr));
      }
      if (i === 2) {
        outside(518, 558, 28, 46);
        rect(531, 558, 2, 46, frame(Lr));
      }
      if (i === 4) {
        outside(514, 354, 26, 46);
        rect(526, 354, 2, 46, frame(Lr));
      }
      if (i === 5) {
        const [ox, oy] = OCULUS;
        c2.fillStyle = skyCol;
        c2.beginPath();
        c2.arc(ox, oy, 12, 0, TAU);
        c2.fill();
        c2.strokeStyle = frame(Lr);
        c2.lineWidth = 1.6;
        c2.beginPath();
        c2.arc(ox, oy, 12, 0, TAU);
        c2.moveTo(ox - 12, oy);
        c2.lineTo(ox + 12, oy);
        c2.moveTo(ox, oy - 12);
        c2.lineTo(ox, oy + 12);
        c2.stroke();
      }
      // Lamplight, kept inside its room.
      if (Lr > 0.02) {
        c2.save();
        c2.beginPath();
        c2.rect(r.x0, r.y0, r.x1 - r.x0, r.y1 - r.y0);
        c2.clip();
        const [lx, ly] = r.lamp;
        if (i === 0) {
          // The hall's light takes the tint of whichever shade is on the socket.
          const { from, to, p } = hallSwap(t);
          stamp(lampGlows[from]!, lx, ly + 10, 74, 0.42 * Lr * (1 - p));
          if (p > 0) stamp(lampGlows[to]!, lx, ly + 10, 74, 0.42 * Lr * p);
        } else stamp(warmGlow, lx, ly + 10, 100, 0.42 * Lr);
        c2.restore();
      }
      c2.fillStyle = mix('#1a1612', [['#6b4d36', 0.25 + 0.75 * Lr]]);
      c2.fill(paths.wood[i]!);
      c2.fillStyle = mix('#0f0d0b', [['#2a2019', 0.3 + 0.7 * Lr]]);
      c2.fill(paths.dark[i]!);
    });

    // The last one: signs the ledger, and at lock-up walks down, takes the keys, switches off the hall and goes.
    const wx = piecewise(WALK_X, t);
    const wy = piecewise(WALK_Y, t);
    const dx = piecewise(WALK_X, t + 0.004) - wx;
    const face = Math.abs(dx) > 0.05 ? Math.sign(dx) : -1;
    const walking = Math.abs(dx) > 0.05 ? 1 : 0;
    const rest: Pt = [wx + face * 2.4, wy - 20];
    const toHook = Math.sin(Math.PI * ramp(t, REACH[0], REACH[1]));
    const toSwitch = Math.sin(Math.PI * ramp(t, 9.48, 9.53));
    const signing =
      ramp(t, SIGN[0] - 0.04, SIGN[0]) * (1 - ramp(t, SIGN[1] + 0.02, SIGN[1] + 0.06));
    let hand: Pt = rest;
    if (signing > 0.001) {
      const [px, py] = signPoint(t);
      hand = [lerp(rest[0], px, signing), lerp(rest[1], py, signing)];
    } else if (toHook > 0.001)
      hand = [lerp(rest[0], HOOK[0] + 0.4, toHook), lerp(rest[1], HOOK[1] - 1, toHook)];
    else if (toSwitch > 0.001)
      hand = [lerp(rest[0], 565.5, toSwitch), lerp(rest[1], 712, toSwitch)];
    const held = t >= (REACH[0] + REACH[1]) / 2;
    /** Out in the dusk: the figure darkens to the colour outside, and the closing door covers it. */
    const out = ramp(t, OUT_AT, OUT_AT + 0.06);
    const lastOne = () => {
      if (t > 9.1) stamp(warmGlow, wx, wy - 26, 36, 0.3 * (1 - lights[2]!) * (1 - out));
      figure(
        wx,
        wy,
        false,
        face,
        walking,
        hand === rest ? undefined : hand,
        out > 0 ? mix(PERSON, [[skyCol, out * 0.7]]) : PERSON,
      );
      if (held) keys(hand[0], hand[1] + 3.6, 1 - 0.8 * out, 0);
    };

    // Hall: the front door (it opens for the agents, and at lock-up), its fanlight, the switch, the hook.
    const open =
      ramp(t, DOOR_IN[0], DOOR_IN[0] + 0.06) * (1 - ramp(t, DOOR_IN[1], DOOR_IN[1] + 0.06)) +
      ramp(t, 9.52, 9.56) * (1 - ramp(t, 9.62, 9.67));
    const Lh = lights[0]!;
    const trim = mix('#120e0b', [['#3a281d', 0.3 + 0.7 * Lh]]);
    rect(DOOR.x - 4, DOOR.y - 4, DOOR.w + 8, DOOR.h + 4, trim);
    c2.fillStyle = skyCol;
    c2.beginPath();
    c2.arc(536, DOOR.y - 4, 16, Math.PI, 0);
    c2.fill();
    c2.strokeStyle = trim;
    c2.lineWidth = 2;
    c2.beginPath();
    c2.arc(536, DOOR.y - 4, 16, Math.PI, 0);
    c2.moveTo(536, DOOR.y - 4);
    c2.lineTo(536, DOOR.y - 20);
    c2.moveTo(536, DOOR.y - 4);
    c2.lineTo(524.7, DOOR.y - 15.3);
    c2.moveTo(536, DOOR.y - 4);
    c2.lineTo(547.3, DOOR.y - 15.3);
    c2.stroke();
    if (open > 0.01) {
      outside(DOOR.x, DOOR.y, DOOR.w, DOOR.h);
      rect(DOOR.x, GY - 10, DOOR.w, 10, mix('#2a2622', [['#0c0d10', dusk]]));
    }
    if (t >= OUT_AT && t < 9.67) lastOne();
    const leaf = DOOR.w * (1 - open * 0.84);
    rect(
      DOOR.x,
      DOOR.y,
      leaf,
      DOOR.h,
      open > 0.01
        ? mix('#120e0b', [['#3a2519', 0.3 + 0.7 * Lh]])
        : mix('#1d1510', [['#5a3826', 0.3 + 0.7 * Lh]]),
    );
    if (open < 0.3) {
      const pc = mix('#120e0b', [['#4a2e20', 0.3 + 0.7 * Lh]]);
      rect(DOOR.x + 5, DOOR.y + 6, 12, 28, pc);
      rect(DOOR.x + 23, DOOR.y + 6, 12, 28, pc);
      rect(DOOR.x + 5, DOOR.y + 42, 12, 28, pc);
      rect(DOOR.x + 23, DOOR.y + 42, 12, 28, pc);
      rect(DOOR.x + 33, DOOR.y + 38, 2.4, 2.4, '#c39a52');
      rect(DOOR.x + 33.6, DOOR.y + 43, 1.2, 2.2, '#0b0907');
    }
    // The lock catches the light once, from outside.
    const lockGlint = reduced ? 0 : Math.sin(Math.PI * ramp(t, 9.68, 9.76));
    if (lockGlint > 0.01) stamp(warmGlow, DOOR.x + 34.2, DOOR.y + 44, 7, lockGlint * 0.9);
    rect(563, 709, 4.2, 6.4, mix('#4a4640', [['#d9d0bf', 0.3 + 0.7 * Lh]]));
    rect(564.6, t > 9.505 ? 712.6 : 710.4, 1, 1.4, '#6d665c');
    // The hook: a brass rosette and a J.
    c2.fillStyle = 'rgba(0,0,0,0.22)';
    c2.beginPath();
    c2.arc(HOOK[0] + 0.5, HOOK[1] - 7.6, 1.9, 0, TAU);
    c2.fill();
    c2.fillStyle = '#a57f40';
    c2.beginPath();
    c2.arc(HOOK[0], HOOK[1] - 8, 1.9, 0, TAU);
    c2.fill();
    c2.strokeStyle = '#a57f40';
    c2.lineWidth = 0.8;
    c2.lineCap = 'round';
    c2.beginPath();
    c2.moveTo(HOOK[0], HOOK[1] - 7);
    c2.lineTo(HOOK[0], HOOK[1] - 3.6);
    c2.quadraticCurveTo(HOOK[0] + 0.1, HOOK[1] - 2.4, HOOK[0] + 1.5, HOOK[1] - 3.4);
    c2.stroke();

    // The stair, and the cupboard under it, with the server.
    c2.fillStyle = mix('#140f0c', [['#4a3426', 0.35 + 0.65 * Math.max(lights[1]!, lights[2]!)]]);
    c2.fill(paths.stair);
    cupboard(t, lights[1]!, reduced);

    // Papers at home; the attic plan and the office ledger stay.
    for (const p of papers) {
      if (paperFlight(p, a) > 0) continue;
      c2.fillStyle = mix('#3b3630', [[PAPER, 0.35 + 0.65 * lights[p.room]!]]);
      c2.fillRect(p.x, p.y, p.w, p.h);
    }
    sheet(t, lights[5]!);
    ledger(t, lights[2]!, L);

    // Pendants.
    ROOMS.forEach((r, i) => {
      if (i === 0 || r.lamp[1] < L.y0 - 20 || r.lamp[1] > L.y1 + 20) return;
      pendant(r.y0, r.lamp[0], r.lamp[1], lights[i]!);
    });
    hallLamp(t, Lh);

    // People. Each goes home once their lamp is out.
    const reading = glassOn(t) > 0.01;
    people.forEach((p, i) => {
      const off = ROOMS[p.room]!.off;
      const gone = ramp(t, off + 0.04, off + 0.1);
      if (gone >= 1) return;
      c2.globalAlpha = 1 - gone;
      figure(p.x, p.floor, p.sit, p.face, 0, i === 4 && reading ? grip(t) : undefined);
      c2.globalAlpha = 1;
    });
    if (t < OUT_AT) lastOne();
    if (!held) {
      const glint = reduced
        ? 0
        : Math.sin(Math.PI * ramp(t, 0.04, 0.2)) * 0.8 + Math.sin(Math.PI * ramp(t, ...GLINT));
      keys(HOOK[0], HOOK[1], 1, glint);
    }

    // Agents: blue lights at work beside the people. Once the lamps are out, their light fills the rooms.
    // Sized in screen pixels too, so they read at house scale; a short trail while they climb.
    const dotR = Math.max(3.1, 5.4 / L.k);
    const haloR = Math.max(22, 44 / L.k);
    const far = 0.22 * (1 - ramp(L.k, 1.5, 3));
    agentPos.forEach(([x, y, on], i) => {
      if (on <= 0.01) return;
      const ag = agents[i]!;
      const done = ag.enter + ag.len / SPEED;
      if (!reduced && t < done) {
        // A short fading trail: segments behind the light, thinner and fainter with age.
        c2.strokeStyle = `rgb(${BLUE})`;
        c2.lineCap = 'round';
        let [px, py] = [x, y];
        for (let j = 1; j <= 8; j++) {
          const [tx, ty, tOn] = agentAt(ag, t - j * 0.006);
          if (tOn <= 0.01) break;
          c2.globalAlpha = on * tOn * 0.55 * (1 - j / 9);
          c2.lineWidth = dotR * 1.5 * (1 - j / 11);
          c2.beginPath();
          c2.moveTo(px, py);
          c2.lineTo(tx, ty);
          c2.stroke();
          px = tx;
          py = ty;
        }
        c2.globalAlpha = 1;
      }
      const bob = reduced ? 0 : Math.sin(t * 9 + i * 1.9) * 0.8 * ramp(t, done, done + 0.1);
      const pulse = i === 3 ? ledgerPulse(t) : 0;
      const dark = 1 - lights[ag.room]!;
      stamp(
        blueGlow,
        x,
        y + bob,
        haloR + 22 * dark * ramp(t, done, done + 0.1) + 6 * pulse,
        on * (0.5 + far + 0.25 * pulse + 0.15 * dark),
      );
      c2.globalAlpha = on;
      c2.fillStyle = `rgb(${BLUE})`;
      c2.beginPath();
      c2.arc(x, y + bob, dotR, 0, TAU);
      c2.fill();
      c2.fillStyle = '#cdeaff';
      c2.beginPath();
      c2.arc(x - dotR * 0.16, y + bob - dotR * 0.2, dotR * 0.42, 0, TAU);
      c2.fill();
      c2.globalAlpha = 1;
    });

    // The structure over everything: floors, brick walls, the roof.
    c2.fillStyle = mix('#0f0c0a', [['#3a2b22', 1 - dusk * 0.6]]);
    c2.fill(paths.slabs);
    c2.fillStyle = mix('#140c0a', [['#6c3a2b', 1 - dusk * 0.7]]);
    c2.fill(paths.brick);
    c2.fillStyle = mix('#11100f', [['#a39077', 1 - dusk * 0.7]]);
    c2.fill(paths.stone);
    c2.fillStyle = mix('#0d0e11', [['#3b414b', 1 - dusk * 0.6]]);
    c2.fill(paths.roof, 'evenodd');
  }

  /** The hall swap in progress: the shade leaving the socket (`from`), the one arriving (`to`), and how far it has gone. */
  function hallSwap(t: number) {
    for (let i = 0; i < SWAPS.length; i++) {
      const s = SWAPS[i]!;
      if (t < s) return { from: i, to: i, p: 0 };
      if (t < s + SWAP_LEN) return { from: i, to: i + 1, p: ease(ramp(t, s, s + SWAP_LEN)) };
    }
    return { from: SWAPS.length, to: SWAPS.length, p: 0 };
  }

  /** Where a shade's anchor sits when it rests on the bench: its rim on the seat. */
  const benchY = (kind: number) => SLOTS[0]![1] - [0.5, 1.5, 4.9][kind]!;

  /** A point on the curve from a to b that bows out to one side. */
  function arc(a: Pt, b: Pt, side: number, p: number): Pt {
    const cx = side < 0 ? Math.min(a[0], b[0]) - 16 : Math.max(a[0], b[0]) + 16;
    const cy = (a[1] + b[1]) / 2;
    const q = 1 - p;
    return [
      q * q * a[0] + 2 * q * p * cx + p * p * b[0],
      q * q * a[1] + 2 * q * p * cy + p * p * b[1],
    ];
  }

  /**
   * The hall lamp: one socket, three shades (the models). The one on the socket lights the hall; the spares wait on
   * the bench. Each swap trades the hanging shade with one on the bench, so every frame shows all three.
   */
  function hallLamp(t: number, on: number) {
    const [lx, ly] = SOCKET;
    c2.strokeStyle = '#1c1916';
    c2.lineWidth = 0.7;
    c2.beginPath();
    c2.moveTo(lx, ROOMS[0]!.y0);
    c2.lineTo(lx, ly - 7);
    c2.stroke();
    rect(lx - 1.3, ly - 8, 2.6, 4.4, '#1c1916');
    c2.fillStyle = mix('#4a453d', [['#fff6e2', on]]);
    c2.beginPath();
    c2.arc(lx, ly + 0.8, 2, 0, TAU);
    c2.fill();
    const { from, to, p } = hallSwap(t);
    // The spares: after k swaps, the first slot holds kind 0 (once it has come down), the second kind 2 until it goes up.
    const k = from;
    const slot = (i: number) => (i === 0 ? (k === 0 ? 1 : 0) : k === 2 ? 1 : 2);
    for (let i = 0; i < SLOTS.length; i++) {
      if (p > 0 && i === from) continue;
      const kind = slot(i);
      shade(kind, SLOTS[i]![0], benchY(kind), on, 0);
    }
    if (p <= 0) {
      shade(from, lx, ly, on, on);
      return;
    }
    const sx0 = SLOTS[from]![0];
    const down = arc(SOCKET, [sx0, benchY(from)], -1, p);
    const up = arc([sx0, benchY(to)], SOCKET, 1, p);
    shade(from, down[0], down[1], on, on * (1 - p));
    shade(to, up[0], up[1], on, on * p);
  }

  function cupboard(t: number, Lk: number, reduced: boolean) {
    const { x, y, w, h } = CUPBOARD;
    const open = ease(ramp(t, CUPBOARD_AT, CUPBOARD_AT + 0.12));
    rect(x, y, w, h, '#0e0c0a');
    if (open > 0.01) {
      // The server holds the company, not the agents: warm status lights, a tape label in someone's hand.
      for (let u = 0; u < 3; u++) {
        const uy = y + 9 + u * 11.5;
        rect(x + 3, uy, w - 6, 10, '#2a2d32');
        rect(x + 3, uy + 9.2, w - 6, 0.8, '#1b1d21');
        for (let l = 0; l < 3; l++) {
          const a = reduced ? 0.9 : 0.55 + 0.45 * Math.sin(t * 46 + u * 2.1 + l * 1.3);
          stamp(warmGlow, x + 6.5 + l * 2.6, uy + 5, 3.2, 0.45 * a * open);
          rect(x + 6 + l * 2.6, uy + 4.5, 1, 1, `rgba(255,222,170,${(a * open).toFixed(3)})`);
        }
      }
      c2.save();
      c2.translate(x + 17.5, y + 11.2);
      c2.rotate(-0.07);
      rect(-5.5, -1.9, 11, 3.8, '#e7dbbd');
      c2.restore();
      c2.strokeStyle = '#202328';
      c2.lineWidth = 0.9;
      c2.beginPath();
      c2.moveTo(x + w - 3, y + 26);
      c2.quadraticCurveTo(x + w + 1, y + 26, x + w + 1, y + 10);
      c2.lineTo(x + w + 1, y - 4);
      c2.stroke();
    }
    // The door swings open on its right hinge.
    const leaf = w * (1 - open * 0.8);
    rect(x + w - leaf, y, leaf, h, mix('#120d0a', [['#5d4130', 0.3 + 0.7 * Lk]]));
    if (open < 0.4) rect(x + 4, y + 22, 1.6, 1.6, '#b58d4c');
  }

  /** The attic plan: rolled, unrolled (read), copied to the second board (fork), and looked over with a glass (audit). */
  function sheet(t: number, La: number) {
    const { x, y, w, h } = SHEET;
    const paper = mix('#3b3630', [[PAPER, 0.4 + 0.6 * La]]);
    const pins = (px: number) => {
      rect(px + 2, y + 2, 1.2, 1.2, '#b58d4c');
      rect(px + w - 3.2, y + 2, 1.2, 1.2, '#b58d4c');
    };
    // The second board hangs on the wall, its two pins waiting for the copy.
    const B = BOARD;
    rect(B.x, B.y, B.w, B.h, mix('#120d0a', [['#4a2e20', 0.3 + 0.7 * La]]));
    rect(B.x + 2.2, B.y + 2.2, B.w - 4.4, B.h - 4.4, mix('#17110c', [['#8c6a47', 0.3 + 0.7 * La]]));
    const fork = ease(ramp(t, ATTIC + 0.18, ATTIC + 0.3));
    if (fork > 0.01) {
      const fx = x + fork * FORK_DX;
      const lift = Math.sin(Math.PI * fork) * 3;
      rect(fx + 0.8 + lift * 0.3, y + 1 + lift * 0.4, w, h, 'rgba(0,0,0,0.18)');
      rect(fx, y - lift, w, h, paper);
      plan(fx + w / 2, y - lift + h / 2 + 1, 0.085);
    }
    pins(x + FORK_DX);
    const unroll = ease(ramp(t, ATTIC, ATTIC + 0.14));
    const sh = Math.max(4, h * unroll);
    rect(x + 0.8, y + 1, w, sh, 'rgba(0,0,0,0.18)');
    rect(x, y, w, sh, paper);
    c2.save();
    c2.beginPath();
    c2.rect(x, y, w, sh);
    c2.clip();
    plan(x + w / 2, y + h / 2 + 1, 0.085);
    c2.restore();
    if (unroll < 1) {
      rect(x - 1, y + sh - 2.5, w + 2, 5, mix('#3b3630', [['#e6dcc4', 0.4 + 0.6 * La]]));
      rect(x - 1, y + sh + 1.3, w + 2, 1.2, 'rgba(0,0,0,0.2)');
    }
    pins(x);
    const glass = glassOn(t);
    if (glass > 0.01) {
      const [mx, my] = magnifier(t);
      c2.globalAlpha = glass;
      c2.save();
      c2.beginPath();
      c2.arc(mx, my, 8.5, 0, TAU);
      c2.clip();
      rect(mx - 9, my - 9, 18, 18, paper);
      c2.translate(mx, my);
      c2.scale(1.9, 1.9);
      c2.translate(-mx, -my);
      plan(x + w / 2, y + h / 2 + 1, 0.085);
      c2.restore();
      c2.fillStyle = 'rgba(255,255,255,0.12)';
      c2.beginPath();
      c2.arc(mx - 2.5, my - 2.5, 4, 0, TAU);
      c2.fill();
      c2.strokeStyle = '#8f6c36';
      c2.lineWidth = 1.3;
      c2.beginPath();
      c2.arc(mx, my, 8.7, 0, TAU);
      c2.stroke();
      c2.strokeStyle = '#2a1e16';
      c2.lineWidth = 2;
      c2.beginPath();
      c2.moveTo(mx - 6.4, my + 6.4);
      c2.lineTo(mx - 13, my + 13);
      c2.stroke();
      c2.globalAlpha = 1;
    }
  }

  const glassOn = (t: number) =>
    ramp(t, ATTIC + 0.3, ATTIC + 0.35) * (1 - ramp(t, ATTIC + 0.64, ATTIC + 0.72));
  const magnifier = (t: number): Pt => {
    const k = ease(ramp(t, ATTIC + 0.33, ATTIC + 0.56));
    return [lerp(604, 638, k), lerp(282, 300, k)];
  };
  /** Where the attic reader's hand holds the glass: the end of its handle. */
  const grip = (t: number): Pt => {
    const [mx, my] = magnifier(t);
    return [mx - 13, my + 13];
  };

  /** The ledger: one line per action, each with an agent's blue mark, then a person signs the page. */
  function ledger(t: number, Lo: number, L: Layer) {
    const { x, y, w, h } = BOOK;
    const lit = 0.35 + 0.65 * Lo;
    const half = w / 2;
    rect(x + 0.8, y + 1.2, w, h, 'rgba(0,0,0,0.2)');
    rect(x - 1.4, y - 1.4, w + 2.8, h + 2.8, mix('#120d0a', [['#4a2e20', lit]]));
    const page = mix('#3b3630', [['#efe6d2', lit]]);
    rect(x, y, half - 0.4, h, page);
    rect(x + half + 0.4, y, half - 0.4, h, page);
    rect(x + half - 0.5, y, 1, h, 'rgba(0,0,0,0.22)');
    const lines = opts.art.ledger;
    const words = 1.95 * L.k >= 6.5;
    const at = (i: number): Pt =>
      i < 5 ? [x + 2.6, y + 4.2 + i * 5.6] : [x + half + 3, y + 4.2 + (i - 5) * 5.6];
    for (let i = 0; i < lines.length; i++) {
      const on = ramp(t, LEDGER_AT + i * LEDGER_STEP, LEDGER_AT + i * LEDGER_STEP + 0.04);
      if (on <= 0) continue;
      const [lx, ly] = at(i);
      c2.globalAlpha = on;
      rect(lx, ly - 0.6, 1.2, 1.2, `rgb(${BLUE})`);
      if (!words) rect(lx + 2.4, ly - 0.4, 22, 0.8, INK);
      c2.globalAlpha = 1;
    }
    // The signature line, and the signature.
    rect(x + half + 3, y + h - 5, half - 7, 0.35, 'rgba(58,48,39,0.55)');
    const s = ramp(t, SIGN[0], SIGN[1]);
    if (s > 0) {
      c2.strokeStyle = INK;
      c2.lineWidth = 0.5;
      c2.lineCap = 'round';
      c2.lineJoin = 'round';
      c2.beginPath();
      const n = Math.max(2, Math.round(48 * s));
      for (let i = 0; i <= n; i++) {
        const [px, py] = signAt(i / 48);
        if (i === 0) c2.moveTo(px, py);
        else c2.lineTo(px, py);
      }
      c2.stroke();
    }
    if (!words) return;
    // The entries in words, at screen scale so they stay crisp at any zoom.
    c2.setTransform(DPR, 0, 0, DPR, 0, 0);
    c2.font = `500 ${(1.95 * L.k).toFixed(2)}px ${FONT}`;
    c2.textBaseline = 'middle';
    c2.textAlign = 'left';
    for (let i = 0; i < lines.length; i++) {
      const on = ramp(t, LEDGER_AT + i * LEDGER_STEP, LEDGER_AT + i * LEDGER_STEP + 0.04);
      if (on <= 0) continue;
      const [lx, ly] = at(i);
      c2.fillStyle = `rgba(58,48,39,${(on * lit).toFixed(3)})`;
      c2.fillText(lines[i]!, sx(L, lx + 2.6), sy(L, ly + 0.1));
    }
    c2.setTransform(
      DPR * L.k,
      0,
      0,
      DPR * L.k,
      DPR * (W / 2 - L.px * L.k),
      DPR * (H / 2 - L.py * L.k),
    );
  }

  /** A signature: a quick looped line along the right page's signing line. */
  const signAt = (u: number): Pt => {
    const { x, y, w, h } = BOOK;
    return [
      lerp(x + w / 2 + 6, x + w - 6, u) + Math.sin(u * 29) * 0.9,
      y + h - 7 - Math.sin(u * 15) * 1.3 - Math.sin(u * 41) * 0.7,
    ];
  };
  const signPoint = (t: number) => signAt(ramp(t, SIGN[0], SIGN[1]));
  const ledgerPulse = (t: number) => {
    let p = 0;
    for (let i = 0; i < opts.art.ledger.length; i++)
      p = Math.max(
        p,
        Math.sin(
          Math.PI * ramp(t, LEDGER_AT + i * LEDGER_STEP - 0.01, LEDGER_AT + i * LEDGER_STEP + 0.04),
        ),
      );
    return p;
  };

  function label(L: Layer, t: number) {
    const open = ease(ramp(t, CUPBOARD_AT, CUPBOARD_AT + 0.12));
    if (open < 0.3 || L.k < 2.4) return;
    const { x, y } = CUPBOARD;
    c2.setTransform(DPR, 0, 0, DPR, 0, 0);
    c2.save();
    c2.translate(sx(L, x + 17.5), sy(L, y + 11.3));
    c2.rotate(-0.07);
    c2.font = `italic 600 ${(2.9 * L.k).toFixed(2)}px ${FONT}`;
    c2.textAlign = 'center';
    c2.textBaseline = 'middle';
    c2.fillStyle = `rgba(42,34,28,${clamp((open - 0.3) / 0.5).toFixed(3)})`;
    c2.fillText(opts.art.label, 0, 0);
    c2.restore();
  }

  /**
   * Papers in the air, between your rooms and the far tower, drawn in screen space: each one a small sheet that
   * turns as it flies (its back a shade darker), with a faint short trail. Batched: one stroke, two fills.
   */
  function drawFlights(c: Cam, reduced: boolean) {
    const H1 = layer(c, 1);
    const T = layer(c, 0.12);
    c2.setTransform(DPR, 0, 0, DPR, 0, 0);
    const front = new Path2D();
    const back = new Path2D();
    if (!reduced) c2.beginPath();
    for (let i = 0; i < papers.length; i++) {
      const u = flightU[i]!;
      if (u <= 0 || u >= 1) continue;
      const p = papers[i]!;
      const m = mine[i]!;
      const x0 = sx(H1, p.x + p.w / 2),
        y0 = sy(H1, p.y + p.h / 2);
      const x2 = sx(T, TX - TW + (m.c + 0.5) * CW),
        y2 = sy(T, CELL0 + m.r * ROW + 1.8);
      const x1 = (x0 + x2) / 2,
        y1 = Math.min(y0, y2) - Math.abs(x2 - x0) * 0.32 - 40 * S;
      const bez = (v: number, a0: number, a1: number, a2: number) => {
        const q = 1 - v;
        return q * q * a0 + 2 * q * v * a1 + v * v * a2;
      };
      const px = bez(u, x0, x1, x2),
        py = bez(u, y0, y1, y2);
      if (!reduced) {
        const v = Math.max(0, u - 0.025);
        c2.moveTo(bez(v, x0, x1, x2), bez(v, y0, y1, y2));
        c2.lineTo(px, py);
      }
      const size = lerp(Math.max(9, p.h * H1.k), 6, ramp(u, 0.6, 1));
      const turn = Math.cos(u * 11 + i * 1.3);
      const hw = size * 0.38 * (0.25 + 0.75 * Math.abs(turn)),
        hh = size / 2;
      const th = 0.4 * Math.sin(u * 13 + i * 1.7);
      const cs = Math.cos(th),
        sn = Math.sin(th);
      const sheetPath = turn >= 0 ? front : back;
      sheetPath.moveTo(px - hw * cs + hh * sn, py - hw * sn - hh * cs);
      sheetPath.lineTo(px + hw * cs + hh * sn, py + hw * sn - hh * cs);
      sheetPath.lineTo(px + hw * cs - hh * sn, py + hw * sn + hh * cs);
      sheetPath.lineTo(px - hw * cs - hh * sn, py - hw * sn + hh * cs);
      sheetPath.closePath();
      stamp(warmGlow, px, py, size * 1.6, 0.22);
    }
    if (!reduced) {
      c2.strokeStyle = `rgba(${WARM},0.16)`;
      c2.lineWidth = 1;
      c2.stroke();
    }
    c2.fillStyle = PAPER;
    c2.fill(front);
    c2.fillStyle = '#cfc2a6';
    c2.fill(back);
  }

  const clock = (minutes: number) => {
    const total = 17 * 60 + Math.round(minutes);
    const h = Math.floor(total / 60);
    return `${((h + 11) % 12) + 1}:${String(total % 60).padStart(2, '0')} p.m.`;
  };

  let shownClock = '';

  function draw({ t, reduced }: { t: number; reduced: boolean }) {
    const c = cam(t);
    const a = act2(t);
    const minutes = piecewise(MINUTES, t);
    const dusk = ramp(minutes, 10, 230);
    const lights = ROOMS.map((_, i) => roomLight(i, t, a));
    const agentsOn = ramp(t, 4.78, 5.15);
    for (let i = 0; i < papers.length; i++) flightU[i] = paperFlight(papers[i]!, a);

    // Skip the sky and the street while one room fills the screen.
    const k = c.z * S;
    const vx0 = c.x - W / 2 / k,
      vx1 = c.x + W / 2 / k,
      vy0 = c.y - H / 2 / k,
      vy1 = c.y + H / 2 / k;
    const inside = vx0 > 494 && vx1 < 906 && vy0 > 256 && vy1 < GY;
    c2.setTransform(DPR, 0, 0, DPR, 0, 0);
    c2.clearRect(0, 0, W, H);
    if (!inside) {
      sky(dusk);
      drawFar(c, dusk);
    }
    const L = inside ? layer(c, 1) : drawStreet(c, t, dusk, lights, agentsOn);
    layer(c, 1);
    drawHouse(L, t, a, dusk, lights, reduced);
    label(L, t);
    if (a > 1.44 && a < 2.62) drawFlights(c, reduced);

    // Close on one room, the art runs right under the captions: the deep shade comes in with the zoom.
    scrim.style.opacity = (1 - 0.35 * ramp(t, 10.2, 10.5)).toFixed(3);
    deep.style.opacity = (1 - ramp(H / k, 280, 560)).toFixed(3);
    const now = clock(minutes);
    if (now !== shownClock) status.textContent = shownClock = now;
    status.style.opacity = (1 - ramp(t, 10.2, 10.34)).toFixed(3);
  }

  return { resize, draw };
}
