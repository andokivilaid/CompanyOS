/**
 * Art module for the "close the lid" story (/stories/close-the-lid): a night
 * train drawn on one canvas, and the timeline that drives every part of the
 * stage from the scroll position. Raw colors live here by design
 * (graphic-elements.md, art modules); the brand audit skips `stories/art/`.
 *
 * The world is a side view. The train stands still and the land slides under
 * it: each layer moves by the distance the train has run times its depth, so
 * the far mountains crawl and the trackside poles fly. Scroll is the train's
 * motion. The camera starts inside the carriage, cut open like a drawing of a
 * train, and later pulls out to the train on the viaduct.
 *
 * The story runs on one number, `t`, from 0 to 10: one unit per screen of
 * scroll. Every part reads `t` and nothing else, so the page is the same
 * picture at the same scroll position, forwards or backwards.
 */
import { clamp, ease, lerp, mix, piecewise, ramp, seeded, span } from '../engine/motion';
import type { Frame, Part, Parts, Scene, Timeline } from '../engine/scroll-story';
import type { StoryTheme } from '../scroll-story';

type P = readonly [number, number];
type Cam = { x: number; y: number; z: number };
type Key = readonly [t: number, x: number, y: number, z: number];
type View = { k: number; ox: number; oy: number; x0: number; x1: number };
/** A seated pose: how far the body leans from the hip (degrees, forward is positive), where the head settles, and the arm. */
type Pose = { lean: number; head: P; elbow: P; hand: P };
type Car = {
  x0: number;
  x1: number;
  ours: boolean;
  body: Path2D;
  glass: Path2D;
  lit: Path2D;
  people: Path2D;
  gear: Path2D;
};
type Tone = (night: string, dawn: string, day: string) => string;

const WARM = '246,238,220';
const BLUE = '0,153,255';
const COOL = '214,228,244';

/** Ten screens: nine captions and the last frame, and with reduced motion the still each caption describes. */
export const CLOSE_THE_LID_TIMELINE: Timeline = {
  screens: 10,
  captions: [
    [-1, 1.25],
    [1.35, 2.2],
    [2.3, 3.1],
    [3.2, 4.05],
    [4.15, 5],
    [5.1, 6],
    [6.25, 7.1],
    [7.85, 8.5],
    [8.6, 9.2],
  ],
  rest: [1.1, 1.95, 2.95, 3.9, 4.9, 5.8, 6.75, 8.3, 8.95, 9.7],
  final: 9.25,
};

/**
 * How far the train has run at story time `t`, in track units: steady while
 * you are inside, faster once the camera is out on the viaduct, then braking
 * into the station.
 */
function run(t: number) {
  const u = Math.max(0, t);
  if (u <= 6) return 1400 * u;
  if (u <= 6.6) return 8400 + 1400 * (u - 6) + 1000 * (u - 6) ** 2;
  if (u <= 7) return 9600 + 2600 * (u - 6.6);
  const w = Math.min(u - 7, 0.9);
  return 10640 + 2600 * w - (2600 / 1.8) * w * w;
}
const STOP = run(10);

/* Depth of each layer: how much of the run it slides and how much of the camera's zoom it takes. */
const D_RANGE = 0.015;
const D_MTN = 0.03;
const D_HILL = 0.12;
const D_WOOD = 0.35;
/** The layer x that sits mid-screen at time `t`. */
const passes = (t: number, d: number, off = 0) => 800 + run(t) * d + off;

/* The cloud computer: a cabin on the highest peak. It is so far away that it keeps pace with the train. */
const CABIN: P = [passes(4.9, D_MTN, 40), 362];
const VILLAGE_X = passes(5.6, D_HILL, 30);
/** The city the train arrives in, low on the hills behind the station: hidden behind the train on the viaduct, its roofs over the train at the platform. */
const CITY_X = passes(10, D_HILL);
const CITY_Y = 526;
const VIADUCT: P = [10050, 11560];
const PLATFORM: P = [11700, 13700];
const TOWN_X = passes(10, D_WOOD, 160);
const WOOD_END = TOWN_X - 720;
const POLE_GAP = 300;

/* The carriage, in world units (one unit is about 2 cm): rail at 700, floor at 680, the window band 584 to 642. */
const RAIL = 700;
const FLOOR = 680;
const CEIL = 557;
const WIN_Y = 584;
const WIN_H = 58;
const OUR_X0 = 480;
const BAYS = [544, 672, 800, 928];
const HIP: P = [767, 656];
const HINGE: P = [809.5, 642];
const LID = 11.5;

/**
 * The minutes on the clock, counted from midnight before the story, keyed by
 * `t`. The battery falls 12% to 4% in five minutes, and the work leaves the
 * laptop at 11:48 p.m.: the laptop never has to last. The phone reads the same
 * clock at the station.
 */
const MINUTES: P[] = [
  [0, 1418],
  [1.5, 1422],
  [2.2, 1424],
  [3.1, 1426],
  [4, 1427],
  [5, 1428],
  [6, 1432],
  [6.25, 1434],
  [7.1, 1770],
  [7.9, 1848],
  [8.3, 1852],
  [9, 1854],
  [10, 1856],
];
/** The screen's light and the battery's warning, mixed on the face when the charge is low. */
const CORAL = '#ff8a6b';

const WORK: Pose = { lean: 3, head: [0, 0], elbow: [780, 646.6], hand: [797, 641.6] };
const HUNCH: Pose = { lean: 17, head: [1.2, 1.6], elbow: [785, 644.6], hand: [798, 641.8] };
const RELAX: Pose = { lean: -13, head: [-1, 0.6], elbow: [771.5, 648.6], hand: [783.5, 652.2] };
/** The passenger two seats back, asleep since before the story starts. */
const SLEEPER: Pose = { lean: -11, head: [2.6, 3.4], elbow: [771.5, 649], hand: [782, 652.6] };

const lp = (a: P, b: P, k: number): P => [lerp(a[0], b[0], k), lerp(a[1], b[1], k)];
const blend = (a: Pose, b: Pose, k: number): Pose =>
  k <= 0
    ? a
    : {
        lean: lerp(a.lean, b.lean, k),
        head: lp(a.head, b.head, k),
        elbow: lp(a.elbow, b.elbow, k),
        hand: lp(a.hand, b.hand, k),
      };
/** `mix`'s `rgb(...)` at an alpha. */
const alpha = (rgb: string, a: number) => `rgba(${rgb.slice(4, -1)},${a.toFixed(3)})`;

/** Everything outside the train, built once from one seed so every browser draws the same night. */
function buildLand() {
  const rnd = seeded(41);

  const range = new Path2D();
  range.moveTo(-900, 900);
  for (let x = -900; x < 2900; x += lerp(90, 210, rnd())) range.lineTo(x, lerp(388, 446, rnd()));
  range.lineTo(2900, 900);
  range.closePath();

  const [cx, cy] = CABIN;
  const mtn = new Path2D();
  mtn.moveTo(-900, 900);
  for (let x = -900; x < cx - 260; x += lerp(70, 170, rnd())) mtn.lineTo(x, lerp(404, 458, rnd()));
  const peak: P[] = [
    [cx - 210, 450],
    [cx - 128, 408],
    [cx - 66, 388],
    [cx - 20, cy + 1],
    [cx + 20, cy + 1],
    [cx + 74, 386],
    [cx + 152, 414],
    [cx + 236, 450],
  ];
  for (const [x, y] of peak) mtn.lineTo(x, y);
  for (let x = cx + 300; x < 3000; x += lerp(70, 170, rnd())) mtn.lineTo(x, lerp(408, 460, rnd()));
  mtn.lineTo(3000, 900);
  mtn.closePath();

  const hp: P[] = [];
  for (let x = -1000; x < 3800; x += lerp(200, 340, rnd())) {
    const y = Math.abs(x - VILLAGE_X) < 280 ? 490 : lerp(468, 538, rnd());
    hp.push([x, x > CITY_X - 60 ? CITY_Y + 6 : y]);
  }
  const hills = new Path2D();
  hills.moveTo(-1000, 900);
  hills.lineTo(hp[0]![0], hp[0]![1]);
  for (let i = 1; i < hp.length - 1; i++) {
    const [x0, y0] = hp[i]!;
    const [x1, y1] = hp[i + 1]!;
    hills.quadraticCurveTo(x0, y0, (x0 + x1) / 2, (y0 + y1) / 2);
  }
  hills.lineTo(3800, 900);
  hills.closePath();

  // A village on the hill: its people asleep, a few lamps still on.
  const village = new Path2D();
  const villageLit = new Path2D();
  for (let x = VILLAGE_X - 170; x < VILLAGE_X + 170;) {
    const w = lerp(18, 30, rnd());
    const h = lerp(11, 19, rnd());
    const b = 494 + rnd() * 3;
    village.rect(x, b - h, w, h + 6);
    village.moveTo(x - 2, b - h + 0.5);
    village.lineTo(x + w / 2, b - h - w * 0.42);
    village.lineTo(x + w + 2, b - h + 0.5);
    village.closePath();
    if (rnd() < 0.75) villageLit.rect(x + w * 0.3, b - h * 0.62, 4, 5);
    if (w > 25 && rnd() < 0.5) villageLit.rect(x + w * 0.66, b - h * 0.62, 4, 5);
    x += w + lerp(6, 22, rnd());
  }
  village.rect(VILLAGE_X + 8, 452, 7, 40);
  village.moveTo(VILLAGE_X + 7, 453);
  village.lineTo(VILLAGE_X + 11.5, 432);
  village.lineTo(VILLAGE_X + 16, 453);
  village.closePath();

  // The city at the end of the line, on the far hills right of the station: low roofs and two towers.
  // It starts past what the windows show from inside, and its roofs stay behind the train on the viaduct.
  const rc = seeded(97);
  const city = new Path2D();
  const cityLit = new Path2D();
  // The towers stand past the edge of the viaduct shot, so at night nothing of the city shows over the train.
  const towers = [CITY_X + 556, CITY_X + 650];
  for (let x = CITY_X + 120; x < CITY_X + 1000;) {
    const tower = towers.some((tx) => Math.abs(x - tx) < 24);
    const w = tower ? lerp(26, 34, rc()) : lerp(20, 44, rc());
    const h = tower ? lerp(92, 108, rc()) : lerp(22, 62, rc());
    city.rect(x, CITY_Y - h, w, h + 30);
    if (!tower && rc() < 0.4) {
      city.moveTo(x - 2, CITY_Y - h + 0.5);
      city.lineTo(x + w / 2, CITY_Y - h - w * 0.36);
      city.lineTo(x + w + 2, CITY_Y - h + 0.5);
      city.closePath();
    }
    for (let yy = CITY_Y - h + 7; yy < CITY_Y - 6; yy += 11)
      for (let xx = x + 5; xx < x + w - 7; xx += 9) if (rc() < 0.2) cityLit.rect(xx, yy, 3.4, 4.4);
    x += w + lerp(1, 9, rc());
  }

  // The forest along the line, in chunks so a frame fills only what it sees; the town by the station.
  const wood: { x0: number; x1: number; path: Path2D }[] = [];
  let path = new Path2D();
  let from = -700;
  const close = (to: number) => {
    wood.push({ x0: from - 240, x1: to + 240, path });
    path = new Path2D();
    from = to;
  };
  for (let x = -700; x < 6600;) {
    if (x >= WOOD_END && x < TOWN_X + 780) {
      close(x);
      x = TOWN_X + 780;
      from = x;
      continue;
    }
    if (rnd() < 0.045) {
      x += lerp(60, 170, rnd());
      continue;
    }
    // Pines, and here and there a smaller round tree: a big round crown reads as a blob through a window.
    const tall = rnd() < 0.09;
    const h = tall ? lerp(150, 225, rnd()) : lerp(56, 132, rnd());
    if (tall || h > 100 || rnd() < 0.6) {
      const w = h * lerp(0.3, 0.42, rnd());
      path.moveTo(x - w / 2, RAIL + 2);
      path.lineTo(x, RAIL + 2 - h);
      path.lineTo(x + w / 2, RAIL + 2);
      path.closePath();
    } else {
      path.rect(x - 1.6, RAIL - h * 0.42, 3.2, h * 0.42 + 2);
      path.moveTo(x + h * 0.3, RAIL - h * 0.62);
      path.ellipse(x, RAIL - h * 0.62, h * 0.3, h * 0.36, 0, 0, Math.PI * 2);
    }
    x += lerp(9, 22, rnd());
    if (x - from > 520) close(x);
  }
  close(6600);

  const town = new Path2D();
  const townLit = new Path2D();
  for (let x = WOOD_END + 30; x < TOWN_X + 740;) {
    const tall = rnd() < 0.35;
    const w = tall ? lerp(44, 78, rnd()) : lerp(30, 58, rnd());
    const h = tall ? lerp(80, 150, rnd()) : lerp(32, 58, rnd());
    town.rect(x, RAIL - h, w, h + 2);
    if (!tall) {
      town.moveTo(x - 3, RAIL - h + 0.5);
      town.lineTo(x + w / 2, RAIL - h - w * 0.4);
      town.lineTo(x + w + 3, RAIL - h + 0.5);
      town.closePath();
    }
    for (let yy = RAIL - h + 8; yy < RAIL - 60; yy += 14) {
      for (let xx = x + 6; xx < x + w - 9; xx += 12) if (rnd() < 0.28) townLit.rect(xx, yy, 5, 6.5);
    }
    x += w + lerp(4, 26, rnd());
  }
  town.rect(TOWN_X - 160, RAIL - 150, 16, 152);
  town.moveTo(TOWN_X - 162, RAIL - 149);
  town.lineTo(TOWN_X - 152, RAIL - 196);
  town.lineTo(TOWN_X - 142, RAIL - 149);
  town.closePath();

  const stars = [new Path2D(), new Path2D(), new Path2D()];
  for (let i = 0; i < 170; i++) {
    const s = 0.6 + rnd() * 1.1;
    stars[(rnd() * 3) | 0]!.rect(rnd() * 2400 - 400, rnd() * 540, s, s);
  }

  // The viaduct over the river: one deck, and arches between piers (holes, filled even-odd).
  const [v0, v1] = VIADUCT;
  const viaduct = new Path2D();
  viaduct.rect(v0, RAIL, v1 - v0, 260);
  const spans = Math.round((v1 - v0) / 200);
  const pitch = (v1 - v0) / spans;
  for (let i = 0; i < spans; i++) {
    const xl = v0 + i * pitch + 14;
    const xr = v0 + (i + 1) * pitch - 14;
    const r = (xr - xl) / 2;
    viaduct.moveTo(xl, 960);
    viaduct.lineTo(xl, 832);
    viaduct.arc(xl + r, 832, r, Math.PI, 0);
    viaduct.lineTo(xr, 960);
    viaduct.closePath();
  }
  // The land, and the banks that slope down to the river under the viaduct's first and last arches.
  const ground = new Path2D();
  ground.moveTo(-16000, RAIL);
  ground.lineTo(v0 + 20, RAIL);
  ground.bezierCurveTo(v0 + 120, RAIL + 30, v0 + 150, 830, v0 + 250, 872);
  ground.lineTo(v0 + 250, 2400);
  ground.lineTo(-16000, 2400);
  ground.closePath();
  ground.moveTo(v1 - 250, 2400);
  ground.lineTo(v1 - 250, 872);
  ground.bezierCurveTo(v1 - 150, 830, v1 - 120, RAIL + 30, v1 - 20, RAIL);
  ground.lineTo(16000, RAIL);
  ground.lineTo(16000, 2400);
  ground.closePath();
  // The bank's top edge, a step lighter than the ground, so the slope reads.
  const bank = new Path2D();
  bank.moveTo(v0 + 20, RAIL);
  bank.bezierCurveTo(v0 + 120, RAIL + 30, v0 + 150, 830, v0 + 250, 872);
  bank.moveTo(v1 - 250, 872);
  bank.bezierCurveTo(v1 - 150, 830, v1 - 120, RAIL + 30, v1 - 20, RAIL);

  // The platform, in front of the train, with its lamps, a bench and a blank sign.
  const [p0, p1] = PLATFORM;
  const platform = new Path2D();
  platform.rect(p0, 684, p1 - p0, 90);
  const props = new Path2D();
  const lamps: number[] = [];
  for (let x = p0 + 170; x < p1 - 60; x += 300) {
    props.rect(x - 1.6, 560, 3.2, 124);
    props.roundRect(x - 9, 555, 18, 5, 2);
    lamps.push(x);
  }
  props.rect(p0 + 900, 664, 52, 4);
  props.rect(p0 + 902, 655, 48, 3);
  props.rect(p0 + 906, 668, 3, 16);
  props.rect(p0 + 943, 668, 3, 16);
  props.rect(p0 + 1220, 604, 84, 26);
  props.rect(p0 + 1232, 630, 3, 54);
  props.rect(p0 + 1289, 630, 3, 54);

  // Where the sky and the land show past the ground: above the rail, and through the viaduct's arches.
  // The forest and the town stand on the line, so they show only above the rail.
  const open = new Path2D();
  open.rect(-4000, -6000, 28000, 6000 + RAIL);
  open.rect(v0, RAIL - 1, v1 - v0, 863 - RAIL);
  const above = new Path2D();
  above.rect(-4000, -6000, 28000, 6000 + RAIL);

  return {
    range,
    mtn,
    hills,
    village,
    villageLit,
    city,
    cityLit,
    wood,
    town,
    townLit,
    stars,
    viaduct,
    ground,
    bank,
    open,
    above,
    platform,
    props,
    lamps,
  };
}

/** The train: four carriages behind the locomotive, ours the third from the front. */
function buildTrain() {
  const rnd = seeded(7);
  const cars: Car[] = [];
  for (let i = -3; i <= 1; i++) {
    const x0 = OUR_X0 + 660 * i;
    const ours = i === 0;
    const body = new Path2D();
    body.roundRect(x0, 552, 640, 136, [16, 16, 4, 4]);
    const glass = new Path2D();
    const lit = new Path2D();
    const people = new Path2D();
    BAYS.forEach((c, j) => {
      const x = c + 660 * i;
      glass.roundRect(x - 46, WIN_Y, 92, WIN_H, 7);
      const on = ours ? j === 0 : rnd() < 0.62;
      if (!on || (ours && j === 2)) return;
      lit.roundRect(x - 46, WIN_Y, 92, WIN_H, 7);
      // Seat backs and, here and there, a head: the carriage seen through its windows.
      people.roundRect(x - 42, 612, 8, 30, [4, 4, 0, 0]);
      people.roundRect(x + 21, 612, 8, 30, [4, 4, 0, 0]);
      if (rnd() < 0.55) {
        const hx = x + lerp(-30, 12, rnd());
        people.moveTo(hx + 5.2, 623);
        people.arc(hx, 623, 5.2, 0, Math.PI * 2);
        people.roundRect(hx - 6, 630, 13, 12, [5, 5, 0, 0]);
      }
    });
    glass.roundRect(x0 + 538, 590, 20, 36, 4);
    glass.roundRect(x0 + 592, 590, 24, 30, 5);
    const gear = new Path2D();
    for (const b of [x0 + 120, x0 + 520]) {
      gear.rect(b - 52, 686, 104, 8);
      for (const w of [b - 28, b + 28]) {
        gear.moveTo(w + 7.5, 692.5);
        gear.arc(w, 692.5, 7.5, 0, Math.PI * 2);
      }
    }
    gear.rect(x0 + 8, 686, 624, 3);
    cars.push({ x0, x1: x0 + 640, ours, body, glass, lit, people, gear });
  }
  const loco = new Path2D();
  loco.moveTo(1800, 688);
  loco.lineTo(1800, 552);
  loco.lineTo(2150, 552);
  loco.quadraticCurveTo(2262, 560, 2264, 646);
  loco.lineTo(2264, 688);
  loco.closePath();
  const locoGear = new Path2D();
  for (const b of [1910, 2150]) {
    locoGear.rect(b - 56, 686, 112, 8);
    for (const w of [b - 30, b + 30]) {
      locoGear.moveTo(w + 7.5, 692.5);
      locoGear.arc(w, 692.5, 7.5, 0, Math.PI * 2);
    }
  }
  return { cars, loco, locoGear };
}

/** The carriage from inside: the far wall with its windows, the rack, the seats. Static; the scene lights it. */
function buildCarriage() {
  const wall = new Path2D();
  wall.rect(OUR_X0, CEIL, 640, FLOOR - CEIL);
  const panes = new Path2D();
  for (const c of BAYS) panes.roundRect(c - 46, WIN_Y, 92, WIN_H, 7);
  panes.roundRect(OUR_X0 + 538, 590, 20, 36, 4);
  panes.roundRect(OUR_X0 + 592, 590, 24, 30, 5);
  wall.addPath(panes);
  const rack = new Path2D();
  rack.rect(OUR_X0, 576.4, 640, 1.4);
  for (const c of BAYS) {
    rack.rect(c - 52, 574, 1.3, 4);
    rack.rect(c + 52, 574, 1.3, 4);
  }
  const bags = new Path2D();
  bags.roundRect(742, 568.6, 26, 7.8, 2.2);
  bags.roundRect(902, 569.4, 19, 7, 2);
  bags.roundRect(606, 568.8, 30, 7.6, 2.2);
  bags.roundRect(676, 570, 15, 6.4, 2);
  // A seat in profile, facing +x: x = 0 is the front of its back cushion.
  const seat = new Path2D();
  seat.moveTo(0.6, 655);
  seat.lineTo(-3.2, 613);
  seat.quadraticCurveTo(-6.2, 603.6, -10.6, 611);
  seat.lineTo(-7.4, 657);
  seat.closePath();
  seat.roundRect(-2.6, 651.6, 27, 6, 2.6);
  const seatBase = new Path2D();
  seatBase.rect(1, 657.4, 22, 2.2);
  seatBase.rect(10.4, 659.5, 2.6, FLOOR - 659.5);
  seatBase.rect(6.5, FLOOR - 1.6, 11, 1.6);
  const tables = new Path2D();
  for (const c of BAYS) {
    tables.roundRect(c - 10, 643.6, 46, 1.6, 0.8);
    tables.rect(c + 11.2, 645, 2.8, FLOOR - 647);
    tables.rect(c + 5, FLOOR - 2, 15, 2);
  }
  const door = new Path2D();
  door.roundRect(OUR_X0 + 530, 572, 36, FLOOR - 572, [3, 3, 0, 0]);
  // The torso of a seated person, in its own frame: the hip at 0,0, upright, facing +x.
  const torso = new Path2D();
  torso.moveTo(-5.2, 1.6);
  torso.quadraticCurveTo(-6, -9, -4.6, -18);
  torso.quadraticCurveTo(-3.6, -24.6, 1.4, -26.4);
  torso.quadraticCurveTo(5.6, -26.4, 6.6, -22.6);
  torso.quadraticCurveTo(8.2, -15, 7.4, -6);
  torso.lineTo(6.8, 1.6);
  torso.closePath();
  // What the open carriage lets you see of the night: its windows, and the world above the roof and below the floor.
  const holes = new Path2D(panes);
  holes.rect(-6000, -6000, 12000, 6550);
  holes.rect(-6000, 689, 12000, 6000);
  holes.rect(-6000, 0, 6000 + OUR_X0, 900);
  holes.rect(OUR_X0 + 640, 0, 6000, 900);
  return { wall, panes, holes, rack, bags, seat, seatBase, tables, door, torso };
}

export function createCloseTheLidScene(
  part: Part,
  parts: Parts,
  opts: { onTheme: (theme: StoryTheme) => void },
): Scene {
  const canvas = part<HTMLCanvasElement>('night');
  const ctx = canvas.getContext('2d');
  if (!ctx) return { draw() {} };
  const c2 = ctx;
  const dim = part('dim');
  const screen = part('screen');
  const quiet = parts('screen-quiet');
  const progress = part('progress');
  const batteryFill = part('battery-fill');
  const batteryText = part('battery-text');
  const screenClock = part('screen-clock');
  const phone = part('phone');
  const phoneTime = part('phone-time');
  const status = part('status');
  const scrimNight = part('scrim-night');
  const scrimDay = part('scrim-day');

  const land = buildLand();
  const { cars, loco, locoGear } = buildTrain();
  const inside = buildCarriage();
  let W = 0,
    H = 0,
    DPR = 1,
    S = 1,
    narrow = false;
  let keys: Key[] = [];
  /* The laptop's screen: its scale at the start, in the close-up, and the close-up's lift. */
  let k1 = 1,
    kc = 1.45,
    dyc = 0;
  /** The night sky and its stars, drawn once per size: the sky does not move. The morning's, once the train stops. */
  let sky: HTMLCanvasElement | null = null;
  let morning: HTMLCanvasElement | null = null;
  /** The canvas sits under the laptop's close-up, nearly black: draw it once, then leave it. */
  let frozen = false;
  let lastTheme: StoryTheme | '' = '';
  let lastStatus = '';
  let lastCharge = -1;
  let lastQuiet = '';

  /* The lamps' light inside the carriage never moves: build it once. */
  const lampAt: P = [772, 578];
  const radial = (x: number, y: number, r: number, rgb: string, a: number) => {
    const g = c2.createRadialGradient(x, y, 0, x, y, r);
    g.addColorStop(0, `rgba(${rgb},${a.toFixed(3)})`);
    g.addColorStop(1, `rgba(${rgb},0)`);
    return g;
  };
  const lampGlow = radial(lampAt[0], lampAt[1] + 14, 90, WARM, 0.17);
  const farLamp = radial(BAYS[0]! - 28, lampAt[1] + 14, 60, WARM, 0.08);
  const paneGlint = radial(766, 591, 12, WARM, 0.14);
  const cone = c2.createLinearGradient(0, 580, 0, 664);
  cone.addColorStop(0, `rgba(${WARM},0.07)`);
  cone.addColorStop(1, `rgba(${WARM},0)`);

  function keysFor(n: boolean): Key[] {
    const zi = n ? 5 : 5.2;
    const ix = n ? 790 : 797;
    const iy = n ? 616 : 620;
    // Beat 3, the two-shot: your hunched head and the lid.
    const [hx, hy, hz] = n ? [795, 630, zi * 2.1] : [797, 631, zi * 2.15];
    // Beat 5, the window the work leaves through; beat 6, you leaning back beside it.
    const [wx, wz] = n ? [786, zi * 1.22] : [800, zi * 1.22];
    const [rx, rz] = n ? [779, zi * 1.4] : [790, zi * 1.4];
    const ex = n ? 800 : 900;
    const ez = n ? 0.62 : 1;
    // The station: the train low in the frame, the morning above it.
    const sx = n ? 1000 : 880;
    const [sy0, sz0, sy1, sz1] = n ? [452, 0.92, 440, 0.9] : [462, 1.06, 452, 1.03];
    return [
      [0, ix, iy, zi],
      [0.48, ix, iy, zi],
      [0.95, 806, 637, zi * 2],
      [2.2, 806, 637, zi * 2],
      [2.6, hx, hy, hz],
      [3.2, hx, hy - 0.5, hz * 1.04],
      [3.85, ix + 4, iy - 3, zi * 0.9],
      [4.12, ix + 4, iy - 3, zi * 0.9],
      [4.82, wx, 622, wz],
      [5.08, wx, 622, wz],
      [5.75, rx, 622, rz],
      [6.02, rx, 622, rz],
      [6.7, ex, 560, ez],
      [7.05, ex, 560, ez],
      [7.95, sx, sy0, sz0],
      [10, sx, sy1, sz1],
    ];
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

  /** Set a layer's transform: depth `d` takes that share of the camera's zoom and pan; `slide` is how far the land has moved. */
  function view(c: Cam, d: number, slide: number): View {
    const z = 1 + (c.z - 1) * d;
    const px = 800 + (c.x - 800) * d + slide;
    const py = 450 + (c.y - 450) * d;
    const k = z * S;
    const v = { k, ox: W / 2 - px * k, oy: H / 2 - py * k, x0: px - W / 2 / k, x1: px + W / 2 / k };
    c2.setTransform(DPR * k, 0, 0, DPR * k, DPR * v.ox, DPR * v.oy);
    return v;
  }
  const toScreen = (v: View, x: number, y: number): P => [x * v.k + v.ox, y * v.k + v.oy];

  /** The night sky, with its stars fixed in place: a far sky does not move when the camera does. */
  function paintNight(g: CanvasRenderingContext2D, starA: number) {
    const sk = g.createLinearGradient(0, 0, 0, H);
    sk.addColorStop(0, '#04070d');
    sk.addColorStop(0.62, '#1c2a42');
    sk.addColorStop(1, '#1c2a42');
    g.fillStyle = sk;
    g.fillRect(0, 0, W, H);
    paintStars(g, starA);
  }
  function paintStars(g: CanvasRenderingContext2D, starA: number) {
    g.setTransform(DPR * S, 0, 0, DPR * S, DPR * (W / 2 - 800 * S), DPR * (H / 2 - 450 * S));
    g.fillStyle = '#ffffff';
    land.stars.forEach((p, i) => {
      g.globalAlpha = starA * (0.3 + i * 0.25);
      g.fill(p);
    });
    g.globalAlpha = 1;
  }

  function resize(w: number, h: number, dpr: number) {
    W = w;
    H = h;
    DPR = dpr;
    canvas.width = Math.round(W * DPR);
    canvas.height = Math.round(H * DPR);
    S = Math.max(W / 1600, H / 900);
    narrow = W / S < 1000;
    keys = keysFor(narrow);
    frozen = false;
    morning = null;
    // The laptop's screen: smaller on a phone at first, so the close-up has room to come closer.
    // The close-up stays whole: no word cut at the frame, above the caption, below the bar.
    const sw = screen.offsetWidth,
      sh = screen.offsetHeight;
    k1 = narrow ? 0.94 : 1;
    kc = Math.max(k1, Math.min(narrow ? 1.2 : 1.45, (W - 16) / sw, (H * 0.74 - 72) / sh));
    const half = (sh * kc) / 2;
    dyc = Math.max(64 - (0.42 * H - half), Math.min(0, 0.74 * H - (0.42 * H + half)));
    sky = document.createElement('canvas');
    sky.width = canvas.width;
    sky.height = canvas.height;
    const g = sky.getContext('2d');
    if (g) {
      g.setTransform(DPR, 0, 0, DPR, 0, 0);
      paintNight(g, 1);
    } else sky = null;
  }

  /** The sky from dusk to morning, and a low sun on the right that stays into the morning. */
  function paintDawn(g: CanvasRenderingContext2D, pre: number, day: number, tone: Tone) {
    g.setTransform(DPR, 0, 0, DPR, 0, 0);
    const sk = g.createLinearGradient(0, 0, 0, H);
    sk.addColorStop(0, tone('#04070d', '#5d6f8f', '#c2cedb'));
    sk.addColorStop(0.62, tone('#1c2a42', '#eac9a2', '#f5e6d2'));
    sk.addColorStop(1, tone('#1c2a42', '#f2d7b4', '#f7eee2'));
    g.fillStyle = sk;
    g.fillRect(0, 0, W, H);
    const sx = W * 0.82,
      sy = H * 0.56;
    const sun = g.createRadialGradient(sx, sy, 0, sx, sy, Math.max(W, H) * 0.55);
    sun.addColorStop(0, `rgba(255,224,182,${(0.6 * pre * (1 - 0.22 * day)).toFixed(3)})`);
    sun.addColorStop(1, 'rgba(255,224,182,0)');
    g.fillStyle = sun;
    g.fillRect(0, 0, W, H);
    if (pre < 0.98) paintStars(g, 1 - pre);
  }

  function drawSky(pre: number, day: number, tone: Tone) {
    if (pre <= 0 && sky) {
      c2.setTransform(1, 0, 0, 1, 0, 0);
      c2.drawImage(sky, 0, 0);
      return;
    }
    if (day >= 1) {
      if (!morning) {
        morning = document.createElement('canvas');
        morning.width = canvas.width;
        morning.height = canvas.height;
        const g = morning.getContext('2d');
        if (g) paintDawn(g, 1, 1, tone);
        else morning = null;
      }
      if (morning) {
        c2.setTransform(1, 0, 0, 1, 0, 0);
        c2.drawImage(morning, 0, 0);
        return;
      }
    }
    paintDawn(c2, pre, day, tone);
  }

  function drawLand(
    c: Cam,
    D: number,
    pre: number,
    day: number,
    lights: number,
    cabin: { on: number; bloom: number; fade: number },
    tone: Tone,
  ) {
    view(c, D_RANGE, D * D_RANGE);
    c2.fillStyle = tone('#121d31', '#8592ad', '#b8c0cd');
    c2.fill(land.range);

    view(c, D_MTN, D * D_MTN);
    c2.fillStyle = tone('#0c1424', '#6e7b97', '#a3adbd');
    c2.fill(land.mtn);
    const [cx, cy] = CABIN;
    // The cabin: dark until the work arrives, a blue window while the work runs, dark again once it is done.
    const glow = cabin.on;
    if (glow > 0.01) {
      const r = 38 * (1 + 0.7 * cabin.bloom);
      const g = c2.createRadialGradient(cx, cy - 8, 0, cx, cy - 8, r);
      g.addColorStop(0, `rgba(${BLUE},${(0.55 * glow * (1 + 0.45 * cabin.bloom)).toFixed(3)})`);
      g.addColorStop(1, `rgba(${BLUE},0)`);
      c2.fillStyle = g;
      c2.fillRect(cx - r, cy - 8 - r, r * 2, r * 2);
    }
    if (cabin.fade > 0.01) {
      c2.globalAlpha = cabin.fade;
      c2.fillStyle = tone('#070c16', '#5a6782', '#919bad');
      c2.beginPath();
      c2.rect(cx - 10, cy - 12, 20, 13);
      c2.moveTo(cx - 13, cy - 11.5);
      c2.lineTo(cx, cy - 21);
      c2.lineTo(cx + 13, cy - 11.5);
      c2.closePath();
      c2.rect(cx + 4, cy - 21, 3, 6);
      c2.fill();
      c2.fillStyle =
        glow > 0.01
          ? `rgba(${BLUE},${(0.3 + 0.7 * glow).toFixed(3)})`
          : tone('#131b2a', '#75829b', '#a9b2c1');
      c2.fillRect(cx - 3, cy - 8.5, 6, 5.5);
      c2.globalAlpha = 1;
    }

    const vh = view(c, D_HILL, D * D_HILL);
    c2.fillStyle = tone('#0a1220', '#5b6781', '#939cad');
    c2.fill(land.hills);
    const roofs = tone('#070d18', '#4c5871', '#858fa1');
    c2.fillStyle = roofs;
    c2.fill(land.village);
    if (lights > 0.02) {
      c2.fillStyle = `rgba(${WARM},${(0.85 * lights).toFixed(3)})`;
      c2.fill(land.villageLit);
    }
    if (CITY_X + 1000 > vh.x0 && CITY_X + 120 < vh.x1) {
      c2.fillStyle = roofs;
      c2.fill(land.city);
      // Its windows: lamps at night, the low sun in the morning.
      const lit = Math.max(0.8 * lights, 0.5 * day);
      if (lit > 0.02) {
        c2.fillStyle = `rgba(${lights > day ? WARM : '255,230,196'},${lit.toFixed(3)})`;
        c2.fill(land.cityLit);
      }
    }

    if (pre > 0.01) {
      c2.setTransform(DPR, 0, 0, DPR, 0, 0);
      const mist = c2.createLinearGradient(0, H * 0.32, 0, H * 0.72);
      mist.addColorStop(0, 'rgba(250,234,212,0)');
      mist.addColorStop(1, `rgba(250,234,212,${(0.26 * pre).toFixed(3)})`);
      c2.fillStyle = mist;
      c2.fillRect(0, H * 0.32, W, H * 0.4);
    }

    // The forest and the town stand on the line: nothing of them shows below the rail.
    view(c, 1, D);
    c2.clip(land.above);
    const vw = view(c, D_WOOD, D * D_WOOD);
    const woodColor = tone('#060a12', '#414c60', '#77808f');
    c2.fillStyle = woodColor;
    for (const w of land.wood) if (w.x1 > vw.x0 && w.x0 < vw.x1) c2.fill(w.path);
    if (TOWN_X + 820 > vw.x0 && WOOD_END - 40 < vw.x1) {
      c2.fill(land.town);
      if (lights > 0.02) {
        c2.fillStyle = `rgba(${WARM},${(0.7 * lights).toFixed(3)})`;
        c2.fill(land.townLit);
      }
    }
    // Telegraph poles and their wires, along the line until the town.
    const first = Math.max(-2, Math.floor((vw.x0 + 700) / POLE_GAP) - 1);
    const last = Math.min(
      Math.floor((WOOD_END + 700) / POLE_GAP),
      Math.ceil((vw.x1 + 700) / POLE_GAP) + 1,
    );
    if (last >= first) {
      c2.fillStyle = woodColor;
      c2.beginPath();
      for (let i = first; i <= last; i++) {
        const x = i * POLE_GAP - 700;
        c2.rect(x - 1.4, 506, 2.8, RAIL - 506);
        c2.rect(x - 10, 512, 20, 2.2);
      }
      c2.fill();
      c2.strokeStyle = woodColor;
      c2.lineWidth = 0.7;
      c2.beginPath();
      for (let i = first; i < last; i++) {
        const x = i * POLE_GAP - 700;
        for (const o of [-8, 8]) {
          c2.moveTo(x + o, 513);
          c2.quadraticCurveTo(x + POLE_GAP / 2, 527, x + POLE_GAP + o, 513);
        }
      }
      c2.stroke();
    }
  }

  function drawTrack(c: Cam, D: number, lights: number, tone: Tone) {
    const v = view(c, 1, D);
    const [v0, v1] = VIADUCT;
    if (v1 + 200 > v.x0 && v0 - 200 < v.x1) {
      c2.fillStyle = tone('#0e182b', '#b3bccd', '#cfd6e0');
      c2.fillRect(v0, 862, v1 - v0, 400);
      if (lights > 0.02) {
        // The train's lit windows, broken up on the water.
        c2.fillStyle = `rgba(${WARM},${(0.2 * lights).toFixed(3)})`;
        for (let x = Math.max(v0 + 150, v.x0); x < Math.min(v1 - 150, v.x1); x += 23) {
          const ph = Math.sin(x * 0.37) * 0.5 + 0.5;
          c2.fillRect(x, 872 + ph * 30, 9 + ph * 10, 1.4);
        }
      }
    }
    c2.fillStyle = tone('#060a11', '#4a5262', '#a29e96');
    c2.fill(land.ground);
    if (v1 > v.x0 && v0 < v.x1) {
      c2.strokeStyle = tone('#151d2c', '#6a7386', '#b6b1a8');
      c2.lineWidth = 2;
      c2.stroke(land.bank);
      c2.fillStyle = tone('#0b111c', '#55607a', '#8792a3');
      c2.fill(land.viaduct, 'evenodd');
    }
    // Ballast and rail, and the sleepers that tick past (only from outside: inside they would blur).
    c2.fillStyle = tone('#111725', '#59606d', '#99958e');
    c2.fillRect(v.x0, RAIL, v.x1 - v.x0, 5);
    if (c.z < 3) {
      c2.fillStyle = tone('#05080d', '#363c48', '#77736c');
      c2.beginPath();
      for (let x = Math.floor(v.x0 / 17) * 17; x < v.x1; x += 17) c2.rect(x, RAIL + 1, 6, 3);
      c2.fill();
    }
    c2.fillStyle = tone('#3a4458', '#a3abba', '#cfcac0');
    c2.fillRect(v.x0, RAIL - 1.6, v.x1 - v.x0, 1.6);
  }

  function drawPlatform(c: Cam, D: number, lights: number, day: number, tone: Tone) {
    const v = view(c, 1, D);
    const [p0, p1] = PLATFORM;
    if (p1 < v.x0 || p0 > v.x1) return;
    // The near track along the platform's foot: ballast, sleepers, one rail catching the light.
    const n0 = Math.max(v.x0, p0);
    const n1 = Math.min(v.x1, p1);
    c2.fillStyle = tone('#060a11', '#4a5262', '#a29e96');
    c2.fillRect(n0, 772, n1 - n0, 1640);
    c2.fillStyle = tone('#0c111a', '#6e7584', '#bdb8ae');
    c2.fillRect(n0, 776, n1 - n0, 9);
    c2.fillStyle = tone('#04070b', '#4d5463', '#9a958c');
    c2.beginPath();
    for (let x = Math.floor(n0 / 17) * 17; x < n1; x += 17) c2.rect(x, 777, 6, 3);
    c2.fill();
    c2.fillStyle = tone('#2c3445', '#c9ccd2', '#efe9de');
    c2.fillRect(n0, 774.6, n1 - n0, 1.6);
    // The platform: its face, the coping stones along the edge, and a pale line to stand behind.
    c2.fillStyle = tone('#0d131c', '#a4a9b2', '#dcd8d0');
    c2.fill(land.platform);
    const face = c2.createLinearGradient(0, 692, 0, 774);
    face.addColorStop(0, tone('#0a0f17', '#8a909c', '#c9c4ba'));
    face.addColorStop(1, tone('#06090f', '#6b7280', '#aaa59c'));
    c2.fillStyle = face;
    c2.fillRect(p0, 692, p1 - p0, 82);
    c2.fillStyle = tone('#151b26', '#b8bdc5', '#e9e4da');
    c2.fillRect(p0, 684, p1 - p0, 7);
    c2.fillStyle = tone('#090d14', '#9aa0aa', '#cdc8bf');
    c2.beginPath();
    for (let x = p0 + 46; x < p1; x += 46) c2.rect(x, 685, 0.5, 6);
    c2.rect(p0, 691, p1 - p0, 1);
    c2.fill();
    c2.fillStyle = tone('#3c3b33', '#efe3c4', '#f6ecd6');
    c2.fillRect(p0, 684, p1 - p0, 1.4);
    if (day > 0.01) {
      // The low sun along the platform's top.
      c2.fillStyle = `rgba(${WARM},${(0.2 * day).toFixed(3)})`;
      c2.fillRect(p0, 684, p1 - p0, 8);
    }
    c2.fillStyle = tone('#0c1017', '#636b78', '#8f9097');
    c2.fill(land.props);
    if (lights > 0.02) {
      for (const x of land.lamps) {
        if (x < v.x0 - 120 || x > v.x1 + 120) continue;
        const g = c2.createRadialGradient(x, 562, 0, x, 562, 110);
        g.addColorStop(0, `rgba(${WARM},${(0.3 * lights).toFixed(3)})`);
        g.addColorStop(1, `rgba(${WARM},0)`);
        c2.fillStyle = g;
        c2.fillRect(x - 110, 452, 220, 240);
        c2.fillStyle = `rgba(${WARM},${(0.95 * lights).toFixed(3)})`;
        c2.fillRect(x - 7, 559.6, 14, 1.4);
      }
    }
  }

  function seg(a: P, b: P, w: number) {
    c2.lineWidth = w;
    c2.beginPath();
    c2.moveTo(a[0], a[1]);
    c2.lineTo(b[0], b[1]);
    c2.stroke();
  }

  /** A point of the seated body, given in its upright frame (hip at 0,0), turned by the lean. */
  const onBody = (lean: number, x: number, y: number): P => {
    const a = (lean * Math.PI) / 180;
    return [HIP[0] + x * Math.cos(a) - y * Math.sin(a), HIP[1] + x * Math.sin(a) + y * Math.cos(a)];
  };

  /** A seated person in profile, facing +x: legs, torso, head, arm. Returns the head's center for the rim light. */
  function drawSitter(p: Pose, color: string, under?: () => void): P {
    const knee: P = [789.5, 655.6];
    const ankle: P = [791, 678.2];
    c2.lineCap = 'round';
    c2.lineJoin = 'round';
    c2.strokeStyle = c2.fillStyle = color;
    seg(knee, ankle, 4.4);
    seg([ankle[0] - 0.6, 678.6], [ankle[0] + 4, 678.8], 2.8);
    seg([HIP[0] - 1, HIP[1] - 1], knee, 7.2);
    const a = (p.lean * Math.PI) / 180;
    c2.save();
    c2.translate(HIP[0], HIP[1]);
    c2.rotate(a);
    c2.fill(inside.torso);
    c2.restore();
    const neck = onBody(p.lean, 1.6, -25.4);
    const head0 = onBody(p.lean, 4.6, -33.4);
    const head: P = [head0[0] + p.head[0], head0[1] + p.head[1]];
    seg(neck, head, 3.6);
    c2.beginPath();
    c2.arc(head[0], head[1], 5.3, 0, Math.PI * 2);
    c2.fill();
    under?.();
    c2.strokeStyle = c2.fillStyle = color;
    const shoulder = onBody(p.lean, 1.2, -22.4);
    seg(shoulder, p.elbow, 3.5);
    seg(p.elbow, p.hand, 3);
    return head;
  }

  function drawSeat(front: number, s: 1 | -1, fill: string, base: string) {
    c2.save();
    c2.translate(front, 0);
    c2.scale(s, 1);
    c2.fillStyle = base;
    c2.fill(inside.seatBase);
    c2.fillStyle = fill;
    c2.fill(inside.seat);
    c2.restore();
  }

  /**
   * Inside the carriage: our bay lit by a reading lamp and the laptop, the rest
   * of the carriage asleep. `light` is the screen's light (rgb), `lamp` the
   * reading lamp's strength, `rim` how strongly the screen lights your face.
   */
  function drawInside(
    c: Cam,
    pose: Pose,
    phi: number,
    glow: number,
    light: string,
    lamp: number,
    rim: number,
  ) {
    const v = view(c, 1, 0);
    if (OUR_X0 + 640 < v.x0 || OUR_X0 > v.x1) return;
    const dir: P = [-Math.cos(phi), -Math.sin(phi)];
    const lidTop: P = [HINGE[0] + dir[0] * LID, HINGE[1] + dir[1] * LID];
    // The screen's face is the side of the lid toward you.
    const face: P = [dir[1], -dir[0]];
    const scr: P = [
      HINGE[0] + dir[0] * LID * 0.55 + face[0] * 0.8,
      HINGE[1] + dir[1] * LID * 0.55 + face[1] * 0.8,
    ];

    c2.fillStyle = '#141a26';
    c2.fill(inside.wall, 'evenodd');
    c2.save();
    c2.clip(inside.wall, 'evenodd');
    c2.globalAlpha = lamp;
    c2.fillStyle = lampGlow;
    c2.fillRect(lampAt[0] - 90, lampAt[1] - 76, 180, 180);
    c2.globalAlpha = 1;
    c2.fillStyle = farLamp;
    c2.fillRect(BAYS[0]! - 88, lampAt[1] - 46, 120, 120);
    if (glow > 0.01) {
      c2.fillStyle = radial(scr[0], scr[1], 60, light, 0.15 * glow);
      c2.fillRect(scr[0] - 60, scr[1] - 60, 120, 120);
    }
    c2.restore();
    // Glass: a faint sheen (lost in a close shot, where the glass fills the frame), and the lamp caught in our pane.
    if (c.z < 7) {
      c2.fillStyle = 'rgba(150,176,214,0.045)';
      c2.fill(inside.panes);
    }
    c2.globalAlpha = lamp;
    c2.fillStyle = paneGlint;
    c2.fillRect(754, 584, 24, 20);
    c2.globalAlpha = 1;
    c2.strokeStyle = '#283041';
    c2.lineWidth = 1.6;
    c2.stroke(inside.panes);
    c2.fillStyle = '#202835';
    for (const cx of BAYS) c2.fillRect(cx - 48, WIN_Y + WIN_H + 0.6, 96, 1.6);
    c2.fillStyle = '#111620';
    c2.fill(inside.door);
    c2.fillStyle = '#242c3a';
    c2.fill(inside.rack);
    c2.fillStyle = '#1a212d';
    c2.fill(inside.bags);
    // The cut through the roof, the floor and the end walls: the carriage drawn open.
    c2.fillStyle = '#0a0d13';
    c2.beginPath();
    c2.roundRect(OUR_X0, 550, 640, CEIL - 550 + 0.5, [12, 12, 0, 0]);
    c2.rect(OUR_X0, FLOOR, 640, 9);
    c2.rect(OUR_X0, CEIL, 3, FLOOR - CEIL);
    c2.rect(OUR_X0 + 637, CEIL, 3, FLOOR - CEIL);
    c2.fill();
    c2.fillStyle = '#212937';
    c2.fillRect(OUR_X0 + 3, CEIL, 634, 1.2);
    c2.fillRect(OUR_X0 + 3, FLOOR - 0.8, 634, 1.2);
    // Reading lamps under the rack: ours, one more down the carriage, the rest off.
    for (const [x, on] of [
      [lampAt[0], 0.35 + 0.65 * lamp],
      [BAYS[0]! - 28, 0.55],
      [BAYS[1]! - 28, 0],
      [BAYS[3]! - 28, 0],
    ] as const) {
      c2.fillStyle = on ? `rgba(${WARM},${on.toFixed(3)})` : '#2a3242';
      c2.beginPath();
      c2.roundRect(x - 3.5, 578, 7, 1.8, 0.9);
      c2.fill();
    }

    c2.fillStyle = '#1c232f';
    c2.fill(inside.tables);
    for (const c0 of BAYS) {
      drawSeat(c0 - 40, 1, '#20283a', '#131823');
      drawSeat(c0 + 62, -1, '#20283a', '#131823');
    }
    // The sleeper, mirrored into the seat behind ours.
    c2.save();
    c2.translate(747 * 2, 0);
    c2.scale(-1, 1);
    drawSitter(SLEEPER, '#0e121a');
    c2.restore();

    const head = drawSitter(pose, '#0a0c11', () => {
      // The laptop sits between the body and the arm.
      c2.fillStyle = '#2c3341';
      c2.beginPath();
      c2.roundRect(HINGE[0] - 15.5, HINGE[1], 16, 1.6, 0.6);
      c2.fill();
      c2.lineCap = 'round';
      c2.strokeStyle = '#3a4252';
      seg(HINGE, lidTop, 1.2);
      if (glow > 0.01) {
        c2.strokeStyle = `rgba(${light},${Math.min(1, glow).toFixed(3)})`;
        seg(
          [HINGE[0] + face[0] * 0.6 + dir[0] * 0.9, HINGE[1] + face[1] * 0.6 + dir[1] * 0.9],
          [lidTop[0] + face[0] * 0.6 - dir[0] * 0.5, lidTop[1] + face[1] * 0.6 - dir[1] * 0.5],
          0.75,
        );
      }
    });
    // The screen's light along the face, inside the head's edge.
    if (glow > 0.01) {
      c2.save();
      c2.beginPath();
      c2.arc(head[0], head[1], 5.3, 0, Math.PI * 2);
      c2.clip();
      c2.lineCap = 'round';
      c2.lineWidth = 1.4;
      c2.strokeStyle = `rgba(${light},${Math.min(1, 0.32 * glow * rim).toFixed(3)})`;
      c2.beginPath();
      c2.arc(head[0], head[1], 5.3, -Math.PI * 0.22, Math.PI * 0.22);
      c2.stroke();
      c2.restore();
      c2.fillStyle = radial(scr[0], scr[1], 34, light, 0.2 * glow);
      c2.fillRect(scr[0] - 34, scr[1] - 34, 68, 68);
    }
    // The lamp's light over the seat.
    c2.globalAlpha = lamp;
    c2.fillStyle = cone;
    c2.beginPath();
    c2.moveTo(lampAt[0] - 3.5, 580);
    c2.lineTo(lampAt[0] + 3.5, 580);
    c2.lineTo(lampAt[0] + 32, 664);
    c2.lineTo(lampAt[0] - 36, 664);
    c2.closePath();
    c2.fill();
    c2.globalAlpha = 1;
  }

  /**
   * Leaving the carriage: the near wall closes in from the frame's edges onto
   * our window, like a camera backing out through the glass. Clips to the wall
   * around a window-shaped hole: the whole frame at `k` 0, the window at 1.
   */
  function clipIris(c: Cam, k: number) {
    const v = view(c, 1, 0);
    const [x0, y0] = toScreen(v, 800 - 46, WIN_Y);
    const [x1, y1] = toScreen(v, 800 + 46, WIN_Y + WIN_H);
    const cx = (x0 + x1) / 2,
      cy = (y0 + y1) / 2;
    const e = ease(k);
    const hw = Math.exp(lerp(Math.log(Math.max(cx, W - cx) + 40), Math.log((x1 - x0) / 2), e));
    const hh = Math.exp(lerp(Math.log(Math.max(cy, H - cy) + 40), Math.log((y1 - y0) / 2), e));
    const hole = new Path2D();
    hole.rect(-40, -40, W + 80, H + 80);
    hole.roundRect(cx - hw, cy - hh, hw * 2, hh * 2, Math.min(hw, hh, 7 * v.k * e));
    c2.setTransform(DPR, 0, 0, DPR, 0, 0);
    c2.clip(hole, 'evenodd');
    view(c, 1, 0);
  }

  /** The train from outside: lit windows, ours by its own light. While `indoors`, our carriage's near wall closes in by `iris`. */
  function drawTrain(
    c: Cam,
    indoors: boolean,
    iris: number,
    winA: number,
    ourLight: string,
    lights: number,
    day: number,
    door: number,
    tone: Tone,
  ) {
    const v = view(c, 1, 0);
    const body = c2.createLinearGradient(0, 552, 0, 688);
    body.addColorStop(0, tone('#222a37', '#7c8597', '#aaadb5'));
    body.addColorStop(1, tone('#161b25', '#566073', '#838895'));
    const roof = tone('#2b3444', '#c9c2b4', '#efe3cd');
    const trim = tone('#10151d', '#454e5f', '#717784');
    const glass = c2.createLinearGradient(0, WIN_Y, 0, WIN_Y + WIN_H);
    glass.addColorStop(0, tone('#111724', '#d9d4cc', '#e6e3dd'));
    glass.addColorStop(1, tone('#0b0f17', '#8792a6', '#a9afba'));
    const gear = tone('#05070b', '#2e343f', '#4f5662');
    const gangway = tone('#0c1017', '#4a5262', '#80858f');
    const lit = c2.createLinearGradient(0, WIN_Y, 0, WIN_Y + WIN_H);
    lit.addColorStop(0, `rgba(${WARM},${(0.92 * lights).toFixed(3)})`);
    lit.addColorStop(1, `rgba(228,206,170,${(0.7 * lights).toFixed(3)})`);
    // The shadow under the carriages, so nothing behind the train shows between its wheels.
    c2.fillStyle = tone('#080b11', '#3b414c', '#666b75');
    c2.fillRect(cars[0]!.x0 + 6, 687.5, 2250 - cars[0]!.x0, 11);
    for (const car of cars) {
      if (car.x1 + 30 < v.x0 || car.x0 - 30 > v.x1) continue;
      c2.fillStyle = gear;
      c2.fill(car.gear);
      c2.fillStyle = gangway;
      c2.fillRect(car.x1, 562, 20, 126);
      const wipe = car.ours && indoors;
      if (wipe && iris <= 0) continue;
      if (wipe) {
        c2.save();
        clipIris(c, iris);
      }
      c2.fillStyle = body;
      c2.fill(car.body);
      c2.fillStyle = roof;
      c2.fillRect(car.x0 + 12, 552, 616, 1.4);
      if (day > 0.01) {
        // The morning on the roof.
        c2.fillStyle = `rgba(255,232,200,${(0.22 * day).toFixed(3)})`;
        c2.fillRect(car.x0 + 4, 553.4, 632, 10);
      }
      c2.fillStyle = trim;
      c2.fillRect(car.x0, 652, 640, 2.6);
      c2.fillStyle = glass;
      c2.fill(car.glass);
      if (lights > 0.02) {
        c2.fillStyle = lit;
        c2.fill(car.lit);
        c2.fillStyle = `rgba(36,30,24,${(0.6 * lights).toFixed(3)})`;
        c2.fill(car.people);
      }
      c2.strokeStyle = trim;
      c2.lineWidth = 1.2;
      c2.strokeRect(car.x0 + 530, 572, 36, 114);
      if (wipe) c2.restore();
      if (car.ours) {
        if (lights > 0.02 && winA > 0.01) {
          c2.globalAlpha = winA;
          c2.fillStyle = ourLight;
          c2.beginPath();
          c2.roundRect(800 - 46, WIN_Y, 92, WIN_H, 7);
          c2.fill();
          // You, leaning back by the window, and the seat backs of the bay.
          c2.fillStyle = `rgba(36,30,24,${(0.6 * lights).toFixed(3)})`;
          c2.beginPath();
          c2.roundRect(758, 612, 8, 30, [4, 4, 0, 0]);
          c2.roundRect(821, 612, 8, 30, [4, 4, 0, 0]);
          c2.fill();
          c2.beginPath();
          c2.arc(763.5, 622.6, 5.3, 0, Math.PI * 2);
          c2.fill();
          c2.beginPath();
          c2.roundRect(757, 629.5, 14, 12.5, [5, 6, 0, 0]);
          c2.fill();
          c2.globalAlpha = 1;
        }
        if (door > 0.01) {
          c2.fillStyle = `rgba(${WARM},${(0.9 * door).toFixed(3)})`;
          c2.fillRect(car.x0 + 531, 573, 34, 112);
        }
      }
    }
    if (1800 < v.x1 + 40) {
      c2.fillStyle = gear;
      c2.fill(locoGear);
      c2.fillStyle = body;
      c2.fill(loco);
      c2.fillStyle = trim;
      c2.fillRect(1800, 652, 440, 2.6);
      c2.fillStyle = lights > 0.02 ? `rgba(${WARM},${(0.7 * lights).toFixed(3)})` : glass;
      c2.beginPath();
      c2.moveTo(2172, 576);
      c2.lineTo(2226, 578);
      c2.quadraticCurveTo(2246, 590, 2250, 622);
      c2.lineTo(2172, 622);
      c2.closePath();
      c2.fill();
      if (lights > 0.02) {
        const g = c2.createLinearGradient(2262, 0, 2800, 0);
        g.addColorStop(0, `rgba(${WARM},${(0.3 * lights).toFixed(3)})`);
        g.addColorStop(1, `rgba(${WARM},0)`);
        c2.fillStyle = g;
        c2.beginPath();
        c2.moveTo(2262, 660);
        c2.lineTo(2800, 610);
        c2.lineTo(2800, 720);
        c2.closePath();
        c2.fill();
      }
    }
  }

  /** You, on the platform: a warm figure with a phone, then walking out into the morning. */
  function drawWalker(t: number, tone: Tone) {
    const on = ramp(t, 7.98, 8.08);
    if (on < 0.01) return;
    const step = ease(ramp(t, 8, 8.16));
    const away = ease(ramp(t, 9.2, 10));
    const X = OUR_X0 + 548 + 36 * step + 760 * away;
    const Y = 684;
    const walk = clamp(span(t, 8, 8.16, 0.03) + ramp(t, 9.2, 9.26));
    const sw = Math.sin(X * 0.16) * 7 * walk;
    const col = tone('#e9dfca', '#3e372f', '#3a332b');
    const phoneUp = ramp(t, 8.1, 8.2) * (1 - ramp(t, 9.12, 9.22));
    c2.globalAlpha = on;
    c2.lineCap = 'round';
    c2.strokeStyle = c2.fillStyle = col;
    seg([X, Y - 38], [X + sw, Y - 1.5], 5);
    seg([X, Y - 38], [X - sw, Y - 1.5], 5);
    seg([X, Y - 40], [X, Y - 63], 11);
    c2.beginPath();
    c2.arc(X + 0.5, Y - 73.5, 6.2, 0, Math.PI * 2);
    c2.fill();
    seg([X - 1, Y - 62], [X - 2 - sw * 0.6, Y - 40], 3.6);
    const elbow: P = [lerp(X + 2, X + 7, phoneUp), lerp(Y - 50, Y - 47, phoneUp)];
    const hand: P = [lerp(X + 1.5 + sw * 0.6, X + 9, phoneUp), lerp(Y - 40, Y - 55, phoneUp)];
    seg([X + 1, Y - 62], elbow, 3.6);
    seg(elbow, hand, 3.2);
    if (phoneUp > 0.01) {
      c2.fillStyle = `rgba(${COOL},${phoneUp.toFixed(3)})`;
      c2.fillRect(hand[0] - 1.6, hand[1] - 6.5, 4.4, 7.5);
    }
    c2.globalAlpha = 1;
  }

  /**
   * The work leaves the laptop: a light gathers on the screen, rises out
   * through the window in an arc with a trail behind it, and lands in the
   * cabin on the mountain, smaller as it goes far.
   */
  function drawHandoff(c: Cam, t: number, D: number, phi: number) {
    const fly = ramp(t, 4.2, 4.8);
    if (t < 4.06 || fly >= 1) return;
    const vt = view(c, 1, 0);
    const dir: P = [-Math.cos(phi), -Math.sin(phi)];
    const [sx, sy] = toScreen(
      vt,
      HINGE[0] + dir[0] * LID * 0.55 - 1.2,
      HINGE[1] + dir[1] * LID * 0.55,
    );
    const vm = view(c, D_MTN, D * D_MTN);
    const [ex, ey] = toScreen(vm, CABIN[0], CABIN[1] - 6);
    c2.setTransform(DPR, 0, 0, DPR, 0, 0);
    // Out through the window on the side with room, then back to the cabin.
    const side = sx + 0.3 * W < W - 24 ? 1 : -1;
    const mx = sx + side * Math.min(260 * S, 0.3 * W);
    const my = Math.min(sy, ey) - 120 * S;
    const at = (u: number): P => {
      const k = ease(u);
      return [
        (1 - k) ** 2 * sx + 2 * (1 - k) * k * mx + k * k * ex,
        (1 - k) ** 2 * sy + 2 * (1 - k) * k * my + k * k * ey,
      ];
    };
    const born = ease(ramp(t, 4.06, 4.2));
    const R = Math.min(S, 1.4);
    // The trail: one stroke that thins and fades behind the light.
    const tail = Math.max(0, fly - 0.3);
    if (fly - tail > 0.01) {
      c2.lineCap = 'round';
      let [px, py] = at(tail);
      for (let i = 1; i <= 18; i++) {
        const f = i / 18;
        const u = lerp(tail, fly, f);
        const [x, y] = at(u);
        c2.strokeStyle = `rgba(${BLUE},${(0.6 * f * f * born).toFixed(3)})`;
        c2.lineWidth = lerp(0.8, 7, f) * lerp(1, 0.45, ease(u)) * R;
        c2.beginPath();
        c2.moveTo(px, py);
        c2.lineTo(x, y);
        c2.stroke();
        px = x;
        py = y;
      }
    }
    // The light: a pale core in a blue halo.
    const [x, y] = at(fly);
    const r = lerp(7, 2.6, ease(fly)) * R;
    const tint = mix('#eaf4ff', [['#0099ff', 0.5 * ramp(fly, 0, 0.35)]]);
    const g = c2.createRadialGradient(x, y, 0, x, y, r * 9);
    g.addColorStop(0, tint);
    g.addColorStop(0.1, tint);
    g.addColorStop(0.22, `rgba(${BLUE},0.5)`);
    g.addColorStop(1, `rgba(${BLUE},0)`);
    c2.globalAlpha = born;
    c2.fillStyle = g;
    c2.fillRect(x - r * 9, y - r * 9, r * 18, r * 18);
    c2.globalAlpha = 1;
  }

  const clock = (minutes: number) => {
    const total = Math.round(minutes) % 1440;
    const h = Math.floor(total / 60);
    return `${((h + 11) % 12) + 1}:${String(total % 60).padStart(2, '0')} ${h < 12 ? 'a.m.' : 'p.m.'}`;
  };

  /** The black over the canvas while the laptop's screen is close: deep, so the screen carries the frame. */
  const dimAt = (t: number) =>
    lerp(0.86, 0.94, ease(ramp(t, 1.38, 1.72))) * ramp(t, 0.55, 0.9) * (1 - ramp(t, 2.18, 2.42));

  /** The laptop's screen, close up: the run, and the battery running out. */
  function updateScreen(t: number) {
    const shown = ramp(t, 0.72, 0.95) * (1 - ramp(t, 2.05, 2.18));
    dim.style.opacity = dimAt(t).toFixed(3);
    screen.style.opacity = shown.toFixed(3);
    screen.style.visibility = shown > 0.001 ? 'visible' : 'hidden';
    if (shown > 0.001) {
      // Closer to the whole screen, never past its edges: the two bars stay in the frame.
      const zb = ease(ramp(t, 1.38, 1.72));
      const k = lerp(0.94, 1, ease(ramp(t, 0.72, 0.95))) * lerp(k1, kc, zb);
      screen.style.transform = `translate(-50%,-50%) translateY(${(dyc * zb).toFixed(1)}px) scale(${k.toFixed(4)})`;
      progress.style.width = `${piecewise(
        [
          [0.7, 44],
          [1.6, 50],
          [2.2, 52],
        ],
        t,
      ).toFixed(1)}%`;
      // When the battery runs low, the rest of the run steps back: two bars, one half full, one nearly empty.
      const q = (1 - 0.76 * ramp(t, 1.75, 2)).toFixed(2);
      if (q !== lastQuiet) {
        lastQuiet = q;
        for (const el of quiet) el.style.opacity = q;
      }
    }
    const charge = t < 1.5 ? 12 : t < 1.75 ? 7 : 4;
    if (charge !== lastCharge) {
      lastCharge = charge;
      batteryFill.style.width = `${charge}%`;
      batteryText.textContent = `${charge}%`;
      screen.dataset.low = String(charge < 5);
    }
    const now = clock(piecewise(MINUTES, t));
    const line = `${now} · ${charge}%`;
    if (line !== lastStatus) {
      lastStatus = line;
      status.textContent = line;
      screenClock.textContent = now;
      phoneTime.textContent = now.slice(0, -5);
    }
  }

  /** Everything on the canvas at time `t`. */
  function paint(t: number, reduced: boolean, pre: number, day: number) {
    const c = cam(t);
    const D = run(t);
    const lights = 1 - ramp(t, 7.45, 7.9);
    const tone: Tone = (n, d, y) =>
      pre > 0
        ? mix(n, [
            [d, pre],
            [y, day],
          ])
        : n;
    // The cabin lights when the work lands and goes dark before dawn: the work is done, and its
    // computer stops. At the station the change request waits; no machine does.
    const cabin = {
      on: ramp(t, 4.74, 4.86) * (1 - ramp(t, 6.95, 7.25)),
      bloom: ease(ramp(t, 4.74, 4.8)) * (1 - ease(ramp(t, 4.8, 4.98))),
      fade: 1 - ramp(t, 9.1, 9.3),
    };
    const phi = (lerp(108, 0, ease(ramp(t, 5.15, 5.45))) * Math.PI) / 180;
    const lidOpen = clamp((phi * 180) / Math.PI / 55 - 0.15);
    // The screen's light: cool, tinted by the battery's warning once it is low; it flares as the
    // work gathers, and drops to a third once the work has left.
    const leave = ramp(t, 4.2, 4.62);
    const glow =
      lidOpen *
      ((1 - 0.22 * ramp(t, 1.75, 2)) * (1 - 0.7 * leave) + 0.5 * span(t, 4.06, 4.3, 0.08));
    const light = mix('#d6e4f4', [[CORAL, 0.45 * ramp(t, 1.75, 2)]]).slice(4, -1);
    const hunch = ease(ramp(t, 2.35, 2.75) * (1 - ramp(t, 3.25, 3.6)));
    const relax = ease(ramp(t, 5.32, 5.78));
    // Past midnight the reading lamp goes down, and the window is the brightest thing in the carriage.
    const lamp = 1 - 0.5 * ease(ramp(t, 3.3, 3.8));
    let pose = blend(blend(WORK, HUNCH, hunch), RELAX, relax);
    // Closing the lid: the hand goes to its top edge and rides it down.
    const reach = ramp(t, 5.02, 5.15) * (1 - ramp(t, 5.45, 5.6));
    if (reach > 0) {
      const lidTop: P = [HINGE[0] - Math.cos(phi) * LID, HINGE[1] - Math.sin(phi) * LID];
      pose = {
        ...pose,
        hand: lp(pose.hand, lidTop, ease(reach)),
        elbow: lp(pose.elbow, [pose.elbow[0] + 5, pose.elbow[1] - 7], ease(reach)),
      };
    }
    // Backing out through the window: the near wall closes in, then our window takes its lit glass.
    const iris = ramp(t, 6.02, 6.28);
    const winA = ramp(t, 6.27, 6.34);
    const indoors = winA < 1;

    // Fill only the pixels that show: the sky and the land above the ground, and inside, only through the carriage's openings.
    c2.save();
    if (indoors) {
      view(c, 1, 0);
      c2.clip(inside.holes);
    }
    view(c, 1, D);
    c2.clip(land.open);
    drawSky(pre, day, tone);
    drawLand(c, D, pre, day, lights, cabin, tone);
    c2.restore();
    if (!indoors) drawTrack(c, D, lights, tone);
    else {
      // Inside, the track shows only under the carriage's floor: skip it when the floor is below the frame.
      if (view(c, 1, 0).oy + FLOOR * c.z * S < H) {
        c2.save();
        c2.clip(inside.holes);
        drawTrack(c, D, lights, tone);
        c2.restore();
      }
      drawInside(c, pose, phi, glow, light, lamp, 1 + 0.8 * hunch);
    }
    const ourLight = alpha(mix('#f6eedc', [['#d6e4f4', glow]]), 0.86 * lights);
    const door = ramp(t, 7.93, 8) * (1 - ramp(t, 8.12, 8.2));
    drawTrain(c, indoors, iris, winA, ourLight, lights, day, door, tone);
    drawPlatform(c, D, lights, day, tone);
    if (t > 7.9) {
      view(c, 1, 0);
      drawWalker(t, tone);
    }
    if (!reduced) drawHandoff(c, t, D, phi);
  }

  function draw({ t, reduced }: Frame) {
    const pre = ramp(t, 6.85, 7.45);
    const day = ramp(t, 7.35, 7.95);
    const theme: StoryTheme = day > 0.5 ? 'light' : 'dark';
    if (theme !== lastTheme) {
      lastTheme = theme;
      opts.onTheme(theme);
    }

    // Under the laptop's close-up the canvas is nearly black and the camera holds still: draw it once.
    const still = t > 0.8 && t < 2.3 && dimAt(t) > 0.85;
    if (!still || !frozen) paint(t, reduced, pre, day);
    frozen = still;

    updateScreen(t);
    status.style.opacity = (1 - ramp(t, 9.25, 9.39)).toFixed(3);

    // The platform: the change request, and your merge.
    const ph = ramp(t, 7.95, 8.12) * (1 - ramp(t, 9.12, 9.25));
    phone.style.opacity = ph.toFixed(3);
    phone.style.visibility = ph > 0.001 ? 'visible' : 'hidden';
    phone.style.transform = `translate(-50%,calc(-50% + ${(reduced ? 0 : (1 - ramp(t, 7.95, 8.12)) * 40).toFixed(1)}px))`;
    phone.dataset.merged = String(t >= 8.7);

    scrimNight.style.opacity = (1 - day).toFixed(3);
    scrimDay.style.opacity = day.toFixed(3);
  }

  return { resize, draw };
}
