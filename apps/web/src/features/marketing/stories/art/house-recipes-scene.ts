/**
 * Art module for "House recipes" (/stories/house-recipes): one work table
 * seen from straight above in daylight, like a flat-lay photograph, drawn on
 * a canvas, and the timeline that drives every part of the stage from the
 * scroll position. Raw colors live here by design (graphic-elements.md, art
 * modules); the brand audit skips `stories/art/`.
 *
 * The story runs on one number, `t`, from 0 to 13: one unit per screen of
 * scroll. Every part reads `t` and nothing else, so the page is the same
 * picture at the same scroll position, forwards or backwards.
 *
 * The table has its own units: x 0–3200, y 0–2500, the team's edge (north)
 * at the top and the window light from the top left. The recipe box comes
 * down near the table's middle; the last frame pulls back from it as from a
 * hearth. A wide screen and a phone see the same table, but a phone lays a
 * few things out for its own frame (the emails in a grid, the held-up cards
 * above and below the box) and has its own camera keys. No camera key puts
 * art under the progress dots at the right edge.
 *
 * A card in the box stands upright and leans back: from above, each shows a
 * strip above the card in front of it. A card going in slides down behind the
 * card in front; a card coming out slides up the same way. The box's front
 * wall hides the rest.
 */
import { clamp, ease, lerp, mix, ramp, seeded } from '../engine/motion';
import type { Part, Parts, Scene, Timeline } from '../engine/scroll-story';
import type { StoryTheme } from '../scroll-story';

/** The words the scene draws on paper. `house-recipes/content.ts` holds them. */
export type HouseRecipesCopy = {
  sections: readonly string[];
  scraps: {
    napkin: string;
    index: { title: string; lines: readonly string[] };
    triage: readonly string[];
    pdf: readonly string[];
  };
  sources: { dm: { from: string; text: string }; doc: string; note: string; head: string };
  emails: {
    title: string;
    authors: readonly string[];
    greetings: readonly string[];
    oldPrice: string;
    house: readonly string[];
    newHire: string;
    attachment: string;
    ask: string;
  };
  cards: {
    skill: { title: string; lines: readonly string[]; proposed: string };
    prompt: { title: string; lines: readonly string[] };
    memory: { title: string; lines: readonly string[] };
  };
  filed: { skills: readonly string[]; prompts: readonly string[] };
};

type V = { x: number; y: number };
/** A flat thing on the table: its center, size and turn (radians). */
type Sheet = { x: number; y: number; w: number; h: number; r: number };
/** A camera key: at `t`, fit a `w` × `h` rectangle of the table around (cx, cy) into the art's box above the captions; `oy` moves it down the screen, in screen heights. */
type Key = readonly [t: number, cx: number, cy: number, w: number, h: number, oy: number];
type Cam = { x: number; y: number; k: number; sy: number };
/** What lies on the table before the box: the scraps, the four sources of the renewal email, and the four emails. */
type Kind = 'napkin' | 'index' | 'triage' | 'pdf' | 'dm' | 'doc' | 'note' | 'head' | 'email';
/** One thing that flies into the box: what it is, the card it files as, when it leaves, and which way its path bends. */
type Flyer = { kind: Kind; item: number; at: number; n: number; bend: number };
/** A card or divider standing in the box, front to back. */
type Item = { sec: number; divider: boolean; label: string };
/** Where a held-up card lies: one place per divider (beats 5–7), the agents' (8) and the proposal's (9). */
type Spot = 'skill' | 'prompt' | 'memory' | 'agents' | 'propose';
/** A card held up out of the box: which, where to, when it rises and when it goes back. */
type Lift = { item: number; spot: Spot; up: number; top: number; down: number; back: number };
/** A desk on the floor around the table, for the last pull-back: where, which way it faces, who sits at it, and how far it is from the box. */
type Desk = { x: number; y: number; a: number; ox: number; oy: number; agent: boolean; d: number };
type Glow = { x: number; y: number; r: number; a: number };
type Layout = {
  napkin: Sheet;
  index: Sheet;
  triage: Sheet;
  pdf: Sheet;
  pen: Sheet;
  mug: V;
  phone: Sheet;
  laptop: Sheet;
  note: Sheet;
  bubble: V;
  /** Where the phone and laptop go once their recipes are in the box. */
  phoneAway: V;
  laptopAway: V;
  /** The members' four versions (beat 3). */
  emails: readonly V[];
  /** The four house emails the agents write (beat 8). */
  houseEmails: readonly V[];
  /** The new hire's email, and the card their agent lays in front of them (beat 10). */
  newEmail: V;
  newCard: Sheet;
  spots: Record<Spot, Sheet>;
  /** How far everything draws in toward the box as it lifts off the table (beat 4), across and down. */
  gather: V;
  keys: readonly Key[];
};

const BLUE = '0,153,255';
const WARM = '246,238,220';
const SHADE = '20,12,6';
/** The floor around the table. The stage takes it too, so the first paint matches the scene. */
export const HOUSE_RECIPES_STAGE = 'bg-[#1a1511]';
const FLOOR = '#1a1511';
const WALNUT = ['#5a4131', '#553d2e', '#5d4434', '#583f30', '#5b4232'] as const;
const SEAM = 'rgba(30,18,10,.6)';
const GRAIN = 'rgba(30,17,8,.2)';
const PAPER = '#f6efe0';
const NAPKIN = '#f2eee6';
const STICKY = '#e9d58e';
const KRAFT = '#d5bc92';
const KRAFT_EDGE = '#b59b70';
const INK = '#2a231d';
const INK_SOFT = '#8f8371';
const INK_BLUE = '#0a7fd6';
const BAR = '#d3c8b4';
const RULE = '#e6dcc8';
const RED_RULE = '#d29787';
const WOOD = '#c08e5a';
const WOOD_LIGHT = '#d6a771';
const WOOD_DARK = '#93663c';
const WOOD_IN = '#3f2b1c';
const DEVICE = '#1d1916';
const ALU = '#c3bfb8';
const ALU_KEY = '#aeaaa2';
const SCREEN = '#f5f2eb';
const GRAY_BUBBLE = '#e2ddd3';
const MUG = '#ece5d9';
const COFFEE = '#3a2516';
const SHOULDER = 'rgb(206,194,172)';
const CHAIR = '#2e251e';
const DESK = '#3b2c21';
const CLIP = '#8e9196';
const CHIP = '#ebe3d3';

/** Thirteen screens: one caption per beat (beat 4, the filing, takes two), the pull-back, and the last frame. With reduced motion, the still each screen describes. */
export const HOUSE_RECIPES_TIMELINE: Timeline = {
  screens: 13,
  captions: [
    [-1, 0.95],
    [1.1, 2.0],
    [2.15, 3.05],
    [3.2, 4.95],
    [5.1, 5.85],
    [6.0, 6.7],
    [6.85, 7.55],
    [7.7, 8.75],
    [8.9, 9.8],
    [9.95, 10.95],
  ],
  rest: [0.45, 1.65, 2.75, 3.97, 4.85, 5.6, 6.45, 7.3, 8.55, 9.45, 10.82, 11.86, 12.6],
  final: 11.95,
};

const TW = 3200;
const TD = 2500;
/** The box lands here: near the table's middle, the hearth the last frame pulls back from. */
const BOX: V = { x: 1600, y: 1150 };
/** The team's edge: Members 1–4 sit at these x, heads just past the table's north edge. The empty seat in the middle is the new hire's. */
const SEAT_Y = -52;
const MEMBERS = [1030, 1315, 1885, 2170] as const;
const NEW_SEAT = 1600;
const EMAIL_W = 240;
const EMAIL_H = 330;
/** A held-up card's face is drawn at this size and scaled to its sheet, so it reads the same at every size and foreshortens as it tips upright. */
const FACE_W = 400;
const FACE_H = 250;
/** The box in its own frame (origin at its center): outside, wall, the lid standing open at the back, the cards' width and how far each leans back. */
const BW = 440;
const BD = 330;
const WALL = 20;
const LID = 46;
const CW = 372;
const LEAN = 84;
/** How much of a card shows while it stands over its slot, before it slides down behind the card in front. */
const HC = 150;
/** Where the front card stands, and the front wall's inside face: nothing in the box shows past it. */
const FRONT = BD / 2 - WALL - 12;
const INNER = BD / 2 - WALL;

/** The cards and dividers in the box, front to back. Indexes the scene uses by name. */
const I_RENEWAL = 1;
const I_CLOSE = 2;
const I_TRIAGE = 3;
const I_WELCOME = 4;
const I_HOW = 6;
const I_PROMPT = 7;
const I_LEARNED = 9;

/** Beat 4. Everything rises off the table together and draws in toward the box; the box comes down under it. */
const RISE: readonly [number, number] = [3.2, 3.42];
const BOX_IN: readonly [number, number] = [3.24, 3.5];
/** Then one thing at a time flies to the box, tips upright over its slot, and slides down behind the card in front. */
const FLY = 0.22;
const DROP = 0.08;
const flyer = (kind: Kind, item: number, at: number, n: number, bend: number): Flyer => ({
  kind,
  item,
  at,
  n,
  bend,
});
/** The scraps first, then the sources, then the old doc and the four versions into one card. */
const FLYERS: readonly Flyer[] = [
  flyer('index', I_CLOSE, 3.5, 0, 0.16),
  flyer('napkin', I_WELCOME, 3.575, 0, 0.2),
  flyer('triage', I_TRIAGE, 3.65, 0, -0.2),
  flyer('note', I_HOW, 3.725, 0, 0.2),
  flyer('dm', I_PROMPT, 3.8, 0, -0.18),
  flyer('head', I_LEARNED, 3.875, 0, 0.22),
  flyer('pdf', I_LEARNED, 3.95, 0, -0.16),
  flyer('doc', I_RENEWAL, 4.025, 0, -0.16),
  flyer('email', I_RENEWAL, 4.1, 0, 0.16),
  flyer('email', I_RENEWAL, 4.15, 1, 0.08),
  flyer('email', I_RENEWAL, 4.2, 2, -0.08),
  flyer('email', I_RENEWAL, 4.25, 3, -0.16),
];
/** Once the last card is in, the cards settle front to back (the riffle), and the phone and laptop go aside. */
const RIFFLE = 4.52;
const DEVICES_AWAY: readonly [number, number] = [4.5, 4.85];

/** How long a card takes to slide up out of its slot, or back down into it. */
const SLIDE = 0.06;
/** The cards held up: one per divider (beats 5–7), the renewal card for every agent (8), and again with the proposed step (9). */
const LIFTS: readonly Lift[] = [
  { item: I_RENEWAL, spot: 'skill', up: 5.11, top: 5.33, down: 5.83, back: 6.01 },
  { item: I_HOW, spot: 'prompt', up: 5.95, top: 6.17, down: 6.67, back: 6.85 },
  { item: I_LEARNED, spot: 'memory', up: 6.79, top: 7.01, down: 7.55, back: 7.73 },
  { item: I_RENEWAL, spot: 'agents', up: 7.77, top: 7.97, down: 8.59, back: 8.79 },
  { item: I_RENEWAL, spot: 'propose', up: 8.85, top: 9.03, down: 9.75, back: 9.93 },
];
const FOR_AGENTS = LIFTS[3]!;
const PROPOSAL = LIFTS[4]!;

/** Beat 8: the agents arrive, each takes a copy to one member's place, and the house emails write themselves. */
const AGENTS_IN = 7.71;
const COPY_OUT = 8.01;
const EMAILS_IN = 8.21;

/** Beat 9: the slip comes, a hand comes from the team's edge and rests a finger on it (the still), slides it in, and goes. */
const SLIP_IN: readonly [number, number] = [9.03, 9.15];
const HAND_IN: readonly [number, number] = [9.15, 9.31];
const TOUCH: readonly [number, number] = [9.27, 9.37];
const PRESS: readonly [number, number] = [9.51, 9.63];
const INKED: readonly [number, number] = [9.59, 9.69];
const HAND_OUT: readonly [number, number] = [9.67, 9.81];

/** Beat 10, after the camera settles on the team's edge: the empty chair pulls out, the new hire sits, their place warms, their agent brings the card and writes their email. */
const NH_CHAIR: readonly [number, number] = [10.15, 10.3];
const NH_SIT: readonly [number, number] = [10.2, 10.45];
const NH_GLOW: readonly [number, number] = [10.25, 10.5];
const NH_CARD: readonly [number, number] = [10.3, 10.55];
const NH_LIGHT: readonly [number, number] = [10.55, 10.64];
const NH_WRITE: readonly [number, number] = [10.62, 10.8];

/** The pull-back starts here: the round of seats fills, the floor comes up, the lines reach out ring by ring. */
const PULL = 10.95;

const WIDE: Layout = {
  napkin: { x: 1250, y: 1100, w: 270, h: 270, r: -0.14 },
  index: { x: 1660, y: 1230, w: 360, h: 216, r: 0.05 },
  triage: { x: 2060, y: 1060, w: 160, h: 160, r: 0.1 },
  pdf: { x: 2150, y: 1330, w: 160, h: 160, r: -0.08 },
  pen: { x: 1440, y: 1350, w: 290, h: 14, r: -0.42 },
  mug: { x: 970, y: 1300 },
  phone: { x: 790, y: 300, w: 190, h: 380, r: -0.16 },
  laptop: { x: 2420, y: 290, w: 360, h: 470, r: 0.05 },
  note: { x: 2030, y: 170, w: 150, h: 150, r: 0.12 },
  bubble: { x: 1475, y: 165 },
  phoneAway: { x: 360, y: 330 },
  laptopAway: { x: 2920, y: 330 },
  emails: MEMBERS.map((x) => ({ x, y: 470 })),
  houseEmails: MEMBERS.map((x) => ({ x, y: 470 })),
  newEmail: { x: NEW_SEAT, y: 470 },
  newCard: { x: NEW_SEAT, y: 160, w: 320, h: 200, r: -0.04 },
  spots: {
    skill: { x: 1060, y: 1060, w: 400, h: 250, r: -0.03 },
    prompt: { x: 1600, y: 720, w: 400, h: 250, r: 0.02 },
    memory: { x: 2140, y: 1130, w: 400, h: 250, r: 0.03 },
    agents: { x: 1600, y: 500, w: 300, h: 188, r: 0 },
    propose: { x: 1060, y: 1060, w: 400, h: 250, r: -0.02 },
  },
  gather: { x: 0.18, y: 0.3 },
  keys: [
    [0, 1640, 1210, 1420, 560, 0],
    [0.95, 1640, 1200, 1330, 530, 0],
    [1.3, 1670, 240, 2150, 780, 0],
    [2.0, 1720, 250, 2100, 760, 0],
    [2.3, 1700, 270, 1500, 780, 0],
    [3.05, 1700, 275, 1480, 770, 0],
    [3.42, 1700, 850, 1800, 1040, 0],
    [4.5, 1690, 870, 1760, 1010, 0],
    [4.85, 1600, 1130, 1100, 520, 0],
    [5.2, 1340, 1105, 1150, 540, 0],
    [5.85, 1340, 1105, 1120, 525, 0],
    [6.05, 1600, 955, 1000, 730, 0],
    [6.7, 1600, 955, 980, 715, 0],
    [6.9, 1860, 1130, 1150, 520, 0],
    [7.55, 1860, 1130, 1120, 505, 0],
    [8.05, 1600, 440, 1540, 575, 0],
    [8.75, 1600, 440, 1520, 565, 0],
    [9.05, 1330, 1050, 1150, 660, 0],
    [9.8, 1330, 1050, 1130, 650, 0],
    [10.15, 1600, 255, 1300, 860, 0],
    [10.95, 1600, 258, 1280, 850, 0],
    [11.85, 1600, 1150, 11000, 4200, 0.35],
    [13, 1600, 1150, 11000, 4200, 0.35],
  ],
};

const NARROW: Layout = {
  napkin: { x: 1470, y: 1265, w: 250, h: 250, r: -0.12 },
  index: { x: 1670, y: 1495, w: 340, h: 204, r: 0.04 },
  triage: { x: 1780, y: 1205, w: 150, h: 150, r: 0.12 },
  pdf: { x: 1450, y: 1490, w: 150, h: 150, r: -0.1 },
  pen: { x: 1420, y: 1560, w: 250, h: 14, r: -0.3 },
  mug: { x: 1205, y: 1180 },
  phone: { x: 1295, y: 560, w: 190, h: 380, r: -0.1 },
  laptop: { x: 1590, y: 672, w: 330, h: 430, r: 0.04 },
  note: { x: 1690, y: 300, w: 150, h: 150, r: 0.1 },
  bubble: { x: 1440, y: 170 },
  phoneAway: { x: 860, y: 520 },
  laptopAway: { x: 2400, y: 640 },
  emails: [
    { x: 1470, y: 1960 },
    { x: 1730, y: 1960 },
    { x: 1470, y: 2310 },
    { x: 1730, y: 2310 },
  ],
  // The four house emails around the card they come from.
  houseEmails: [
    { x: 1470, y: 1696 },
    { x: 1730, y: 1696 },
    { x: 1470, y: 2304 },
    { x: 1730, y: 2304 },
  ],
  newEmail: { x: NEW_SEAT, y: 525 },
  newCard: { x: NEW_SEAT, y: 190, w: 380, h: 238, r: -0.03 },
  spots: {
    skill: { x: 1600, y: 1560, w: 380, h: 238, r: 0.02 },
    prompt: { x: 1575, y: 760, w: 380, h: 238, r: -0.03 },
    memory: { x: 1625, y: 770, w: 380, h: 238, r: 0.04 },
    agents: { x: 1600, y: 2000, w: 380, h: 238, r: 0 },
    propose: { x: 1600, y: 760, w: 380, h: 238, r: 0 },
  },
  gather: { x: 0.1, y: 0.45 },
  keys: [
    [0, 1622, 1412, 600, 800, 0],
    [0.95, 1620, 1400, 580, 770, 0],
    [1.3, 1530, 230, 560, 860, 0],
    [2.0, 1540, 400, 560, 860, 0],
    [2.3, 1625, 2090, 630, 770, 0],
    [3.05, 1625, 2090, 620, 760, 0],
    [3.42, 1600, 1250, 600, 1400, 0],
    [4.5, 1600, 1250, 600, 1380, 0],
    [4.85, 1622, 1150, 560, 640, 0],
    [5.2, 1600, 1300, 480, 790, 0],
    [5.85, 1600, 1300, 470, 775, 0],
    [6.05, 1622, 975, 480, 720, 0],
    [6.7, 1621, 975, 470, 705, 0],
    [6.9, 1620, 965, 470, 712, 0],
    [7.55, 1620, 965, 460, 705, 0],
    [8.1, 1600, 2000, 560, 970, 0],
    [8.75, 1600, 2000, 560, 960, 0],
    [9.05, 1622, 880, 520, 715, 0],
    [9.8, 1622, 880, 510, 708, 0],
    [10.15, 1600, 250, 560, 900, 0],
    [10.95, 1600, 252, 550, 885, 0],
    [11.85, 1600, 1150, 5200, 6900, 0.35],
    [13, 1600, 1150, 5200, 6900, 0.35],
  ],
};

/** The table's planks and their grain, drawn once: long boards along x, a few soft wavy lines each. */
function buildTable() {
  const rnd = seeded(7);
  const planks: { y: number; h: number; color: string; grain: Path2D }[] = [];
  for (let y = 0, i = 0; y < TD; i++) {
    const h = Math.min(TD - y, 236 + Math.round(rnd() * 30));
    const grain = new Path2D();
    planks.push({ y, h, color: WALNUT[i % WALNUT.length]!, grain });
    const lines = 4 + Math.floor(rnd() * 3);
    for (let l = 0; l < lines; l++) {
      let gy = y + 18 + rnd() * (h - 36);
      let x = -10 + rnd() * 60;
      grain.moveTo(x, gy);
      while (x < TW) {
        const step = 260 + rnd() * 320;
        const ny = gy + (rnd() - 0.5) * 14;
        grain.bezierCurveTo(x + step * 0.35, gy, x + step * 0.65, ny, x + step, ny);
        x += step;
        gy = ny;
      }
    }
    y += h;
  }
  return planks;
}

/**
 * The floor around the table, for the last pull-back: rings of desks, each
 * facing the box, some with a person and some with an agent. `d` is a desk's
 * distance from the box, so the lines reach the rings in order.
 */
function buildDesks() {
  const rnd = seeded(29);
  const desks: Desk[] = [];
  [2650, 3650, 4650, 5650, 6650, 7650].forEach((R, ri) => {
    const n = Math.round((2 * Math.PI * R) / 1080);
    const off = rnd() * Math.PI;
    for (let i = 0; i < n; i++) {
      const a = off + (i / n) * Math.PI * 2 + (rnd() - 0.5) * 0.03;
      const r = R + (rnd() - 0.5) * 50;
      desks.push({
        x: BOX.x + Math.cos(a) * r,
        y: BOX.y + Math.sin(a) * r,
        a,
        ox: BOX.x + Math.cos(a) * (r + 130),
        oy: BOX.y + Math.sin(a) * (r + 130),
        agent: rnd() < (ri < 2 ? 0.34 : 0.42),
        d: r,
      });
    }
  });
  return desks;
}

/** The seats around the table that fill for the pull-back: the far edge and both ends. `a` is the way each person faces. */
const ROUND_SEATS: readonly { x: number; y: number; a: number }[] = [
  ...[1030, 1315, 1600, 1885, 2170].map((x) => ({ x, y: TD - SEAT_Y, a: -Math.PI / 2 })),
  ...[820, 1680].map((y) => ({ x: SEAT_Y, y, a: 0 })),
  ...[820, 1680].map((y) => ({ x: TW - SEAT_Y, y, a: Math.PI })),
];

/** A radial sprite, drawn once: the light every agent is, or a soft glow with no core. */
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

const bez = (a: number, b: number, c: number, q: number) =>
  (1 - q) * (1 - q) * a + 2 * (1 - q) * q * b + q * q * c;

/** A point in a sheet's own frame, on the table. */
const onSheet = (s: Sheet, x: number, y: number): V => ({
  x: s.x + x * Math.cos(s.r) - y * Math.sin(s.r),
  y: s.y + x * Math.sin(s.r) + y * Math.cos(s.r),
});

/** A person seen from above, facing +y: forearms resting forward on the table, rounded shoulders, a round head. No face. */
function personShape(g: CanvasRenderingContext2D) {
  // Elbows at the shoulders' front corners, forearms in to the hands, which rest together on the table.
  g.lineCap = 'round';
  g.strokeStyle = SHOULDER;
  g.lineWidth = 28;
  g.beginPath();
  g.moveTo(-76, 24);
  g.lineTo(-30, 92);
  g.moveTo(76, 24);
  g.lineTo(30, 92);
  g.stroke();
  g.fillStyle = `rgb(${WARM})`;
  g.beginPath();
  g.ellipse(-18, 102, 18, 14, -0.5, 0, Math.PI * 2);
  g.moveTo(36, 102);
  g.ellipse(18, 102, 18, 14, 0.5, 0, Math.PI * 2);
  g.fill();
  g.fillStyle = SHOULDER;
  g.beginPath();
  g.roundRect(-102, -42, 204, 84, 42);
  g.fill();
  // The head, leaning a little forward of the shoulders, with a soft edge where it meets them.
  g.fillStyle = 'rgba(90,72,52,.32)';
  g.beginPath();
  g.arc(0, 26, 48, 0, Math.PI * 2);
  g.fill();
  g.fillStyle = `rgb(${WARM})`;
  g.beginPath();
  g.arc(0, 24, 42, 0, Math.PI * 2);
  g.fill();
}

export function createHouseRecipesScene(
  part: Part,
  _parts: Parts,
  opts: { copy: HouseRecipesCopy; onTheme: (theme: StoryTheme) => void },
): Scene {
  const canvas = part<HTMLCanvasElement>('table');
  const ctx = canvas.getContext('2d');
  if (!ctx) return { draw() {} };
  const c2 = ctx;
  const { copy } = opts;
  const family = getComputedStyle(canvas).fontFamily || 'sans-serif';

  const planks = buildTable();
  /** The planks and the window's daylight, painted once at a quarter unit per pixel: one image per frame instead of a dozen full-screen fills. */
  const WOOD_S = 0.25;
  const WOOD_PAD = 16;
  let wood: HTMLCanvasElement | null = null;
  function woodImage() {
    const c = document.createElement('canvas');
    c.width = Math.ceil((TW + 2 * WOOD_PAD) * WOOD_S);
    c.height = Math.ceil((TD + 2 * WOOD_PAD) * WOOD_S);
    const g = c.getContext('2d');
    if (!g) return null;
    g.scale(WOOD_S, WOOD_S);
    g.translate(WOOD_PAD, WOOD_PAD);
    // Each plank runs on past the table's edge, so the image's edge never blends with nothing.
    planks.forEach((p, i) => {
      const top = i === 0 ? -WOOD_PAD : p.y;
      const bottom = i === planks.length - 1 ? TD + WOOD_PAD : p.y + p.h;
      g.fillStyle = p.color;
      g.fillRect(-WOOD_PAD, top, TW + 2 * WOOD_PAD, bottom - top);
    });
    const light = g.createRadialGradient(200, -300, 0, 200, -300, 3400);
    light.addColorStop(0, 'rgba(255,236,206,.16)');
    light.addColorStop(0.55, 'rgba(255,236,206,.05)');
    light.addColorStop(1, 'rgba(255,236,206,0)');
    g.fillStyle = light;
    g.fillRect(-WOOD_PAD, -WOOD_PAD, TW + 2 * WOOD_PAD, TD + 2 * WOOD_PAD);
    // The near edge, away from the window, falls into shade: no hard cut where the table ends.
    const near = g.createLinearGradient(0, TD - 520, 0, TD + WOOD_PAD);
    near.addColorStop(0, 'rgba(14,10,7,0)');
    near.addColorStop(0.6, 'rgba(14,10,7,.4)');
    near.addColorStop(1, 'rgba(14,10,7,.8)');
    g.fillStyle = near;
    g.fillRect(-WOOD_PAD, TD - 520, TW + 2 * WOOD_PAD, 520 + WOOD_PAD);
    return c;
  }
  /** The table fills the whole view: nothing around it needs painting. */
  const insideTable = () => vx0 > 0 && vy0 > 0 && vx1 < TW && vy1 < TD;
  const desks = buildDesks();
  const items: Item[] = [
    { sec: 0, divider: true, label: copy.sections[0] ?? '' },
    { sec: 0, divider: false, label: copy.cards.skill.title },
    ...copy.filed.skills.map((label) => ({ sec: 0, divider: false, label })),
    { sec: 1, divider: true, label: copy.sections[1] ?? '' },
    { sec: 1, divider: false, label: copy.cards.prompt.title },
    ...copy.filed.prompts.map((label) => ({ sec: 1, divider: false, label })),
    { sec: 2, divider: true, label: copy.sections[2] ?? '' },
    { sec: 2, divider: false, label: copy.cards.memory.title },
  ];
  /** When each card's first flyer reaches its slot: the card starts down into the box and its slot opens. */
  const landAt = items.map((it, i) =>
    it.divider ? -1 : Math.min(...FLYERS.filter((f) => f.item === i).map((f) => f.at + FLY)),
  );

  // The light every agent is: a white core in a Kortix-blue halo. The ember is the warm light of the box and the people at the end.
  const light = sprite([
    [0, 'rgba(255,255,255,1)'],
    [0.1, `rgba(${BLUE},1)`],
    [0.34, `rgba(${BLUE},.36)`],
    [1, `rgba(${BLUE},0)`],
  ]);
  const haze = sprite([
    [0, `rgba(${BLUE},.85)`],
    [0.5, `rgba(${BLUE},.26)`],
    [1, `rgba(${BLUE},0)`],
  ]);
  const ember = sprite([
    [0, `rgba(${WARM},.9)`],
    [0.45, `rgba(${WARM},.24)`],
    [1, `rgba(${WARM},0)`],
  ]);

  let W = 0,
    H = 0,
    DPR = 1,
    narrow = false,
    L: Layout = WIDE,
    zoom = 1;
  let vx0 = 0,
    vx1 = 0,
    vy0 = 0,
    vy1 = 0;
  let themeSent = false;
  let last: { t: number; reduced: boolean } | null = null;
  const widths = new Map<string, number>();
  const glows: Glow[] = [];

  function resize(w: number, h: number, dpr: number) {
    W = w;
    H = h;
    DPR = dpr;
    canvas.width = Math.round(W * DPR);
    canvas.height = Math.round(H * DPR);
    narrow = W / Math.max(1, H) < 0.9;
    L = narrow ? NARROW : WIDE;
  }

  /** How close a key frames: fit its rectangle into the art's box, above the captions. */
  const fit = (key: Key) => Math.min(W / key[3], (H * 0.62) / key[4]);

  /** The camera between two keys. Zoom moves on a log scale and the closer key's center glides on screen in a straight line. */
  function cam(t: number): Cam {
    const keys = L.keys;
    let i = 1;
    while (i < keys.length - 1 && t > keys[i]![0]) i++;
    const A = keys[i - 1]!,
      B = keys[i]!;
    const e = ease(clamp((t - A[0]) / (B[0] - A[0])));
    const kA = fit(A),
      kB = fit(B);
    const k = Math.exp(lerp(Math.log(kA), Math.log(kB), e));
    const an = kB >= kA ? B : A;
    const ox = lerp((an[1] - A[1]) * kA, (an[1] - B[1]) * kB, e);
    const oy = lerp((an[2] - A[2]) * kA, (an[2] - B[2]) * kB, e);
    return {
      x: an[1] - ox / k,
      y: an[2] - oy / k,
      k,
      sy: H * lerp(0.39 + A[5], 0.39 + B[5], e),
    };
  }

  const seen = (x: number, y: number, r: number) =>
    x + r > vx0 && x - r < vx1 && y + r > vy0 && y - r < vy1;

  function width(s: string, size: number, weight: number) {
    const key = `${weight}|${size}|${s}`;
    let w = widths.get(key);
    if (w === undefined) {
      c2.font = `${weight} ${size}px ${family}`;
      w = c2.measureText(s).width;
      widths.set(key, w);
    }
    return w;
  }

  /** Words on paper, in the site font. Skipped when too small to read on screen. */
  function text(
    s: string,
    x: number,
    y: number,
    size: number,
    color: string,
    weight = 450,
    align: CanvasTextAlign = 'left',
  ) {
    // Under 5 screen pixels nobody can read it, and a moving camera would rasterize the glyphs anew every frame.
    if (size * zoom < 5) return;
    c2.font = `${weight} ${size}px ${family}`;
    c2.textAlign = align;
    c2.fillStyle = color;
    c2.fillText(s, x, y);
  }

  /** Lines of text as soft bars: what a page says without the words. */
  function bars(
    x: number,
    y: number,
    ws: readonly number[],
    gap: number,
    h: number,
    color: string,
  ) {
    c2.fillStyle = color;
    c2.beginPath();
    ws.forEach((w, i) => {
      if (w > 1) c2.roundRect(x, y + i * gap, w, h, h / 2);
    });
    c2.fill();
  }

  /** A soft shadow under a flat thing, cast down and right from the window: wider, fainter and further as it lifts. */
  function shadow(s: Sheet, lift: number, a = 1, rad = 4, scale = 1) {
    const ox = 4 + 36 * lift,
      oy = 7 + 54 * lift,
      blur = 6 + 40 * lift;
    const alpha = (0.4 - 0.16 * lift) * a;
    if (alpha < 0.01) return;
    c2.save();
    c2.translate(s.x + ox, s.y + oy);
    c2.rotate(s.r);
    c2.scale(scale, scale);
    // Enough steps that a high, wide shadow reads as soft, not as bands.
    const n = Math.max(4, Math.ceil(blur / 6) + 1);
    c2.fillStyle = `rgba(${SHADE},${(alpha / n).toFixed(3)})`;
    for (let i = 0; i < n; i++) {
      const e = blur * (i / (n - 1) - 0.4);
      c2.beginPath();
      c2.roundRect(-s.w / 2 - e, -s.h / 2 - e, s.w + 2 * e, s.h + 2 * e, rad + Math.max(0, e));
      c2.fill();
    }
    c2.restore();
  }

  /** Into a sheet's own frame: its center, turned, scaled. Pair with `c2.restore()`. */
  function into(s: Sheet, scale = 1) {
    c2.save();
    c2.translate(s.x, s.y);
    c2.rotate(s.r);
    if (scale !== 1) c2.scale(scale, scale);
  }

  function paper(w: number, h: number, fill: string, rad = 4) {
    c2.fillStyle = fill;
    c2.beginPath();
    c2.roundRect(-w / 2, -h / 2, w, h, rad);
    c2.fill();
    c2.strokeStyle = 'rgba(70,48,28,.14)';
    c2.lineWidth = 1.2;
    c2.stroke();
  }

  // ————— The things on the table —————

  /** A paper napkin folded in four, with a quick plan in pen: three steps and two arrows. */
  function napkin(w: number, h: number, a: number) {
    paper(w, h, NAPKIN, 6);
    c2.strokeStyle = 'rgba(120,100,80,.16)';
    c2.lineWidth = 2;
    c2.beginPath();
    c2.moveTo(-w / 2, 4);
    c2.lineTo(w / 2, -2);
    c2.moveTo(-3, -h / 2);
    c2.lineTo(4, h / 2);
    c2.stroke();
    if (a < 0.02) return;
    c2.globalAlpha *= a;
    c2.save();
    c2.rotate(-0.06);
    text(copy.scraps.napkin, -w / 2 + 22, -h / 2 + 52, 21, INK, 500);
    c2.strokeStyle = INK;
    c2.lineWidth = 2.4;
    c2.lineCap = 'round';
    c2.beginPath();
    c2.moveTo(-w / 2 + 22, -h / 2 + 64);
    c2.quadraticCurveTo(-w / 2 + 110, -h / 2 + 70, -w / 2 + 214, -h / 2 + 62);
    for (const cx of [-78, 0, 78]) {
      c2.moveTo(cx + 24, 22);
      c2.arc(cx, 22, 24, 0, Math.PI * 2);
    }
    for (const ax of [-48, 30]) {
      c2.moveTo(ax, 22);
      c2.lineTo(ax + 18, 22);
      c2.moveTo(ax + 12, 15);
      c2.lineTo(ax + 19, 22);
      c2.lineTo(ax + 12, 29);
    }
    c2.moveTo(-96, 84);
    c2.quadraticCurveTo(-20, 74, 60, 88);
    c2.moveTo(-96, 104);
    c2.quadraticCurveTo(-40, 98, 10, 106);
    c2.stroke();
    c2.restore();
  }

  /** An index card: a red rule under the title, faint rules below, a checklist. */
  function indexCard(w: number, h: number, a: number) {
    paper(w, h, PAPER, 3);
    c2.fillStyle = RULE;
    for (let y = -h / 2 + 84; y < h / 2 - 10; y += 34) c2.fillRect(-w / 2 + 14, y, w - 28, 1.5);
    c2.fillStyle = RED_RULE;
    c2.fillRect(-w / 2 + 14, -h / 2 + 50, w - 28, 2);
    if (a < 0.02) return;
    c2.globalAlpha *= a;
    text(copy.scraps.index.title, -w / 2 + 22, -h / 2 + 38, 22, INK, 600);
    c2.strokeStyle = INK;
    c2.lineWidth = 2;
    copy.scraps.index.lines.forEach((line, i) => {
      const y = -h / 2 + 76 + i * 34;
      c2.strokeRect(-w / 2 + 24, y - 4, 14, 14);
      text(line, -w / 2 + 50, y + 9, 17, INK, 450);
    });
  }

  /** A sticky note: its words, the glued strip a shade darker. */
  function sticky(w: number, h: number, lines: readonly string[], a: number, size = 21) {
    paper(w, h, STICKY, 2);
    c2.fillStyle = 'rgba(150,120,40,.12)';
    c2.fillRect(-w / 2, -h / 2, w, 26);
    if (a < 0.02) return;
    c2.globalAlpha *= a;
    lines.forEach((line, i) => text(line, -w / 2 + 16, -h / 2 + 62 + i * 30, size, INK, 500));
  }

  /** The pasted prompt, a block of quoted lines: the part of the DM that flies into the box. */
  function promptBlock(w: number, h: number) {
    c2.fillStyle = '#ece8df';
    c2.beginPath();
    c2.roundRect(-w / 2, -h / 2, w, h, 8);
    c2.fill();
    c2.fillStyle = 'rgba(120,108,92,.5)';
    c2.fillRect(-w / 2 + 8, -h / 2 + 10, 3, h - 20);
    bars(-w / 2 + 18, -h / 2 + 12, [w - 40, w - 56, w - 34, w - 70, w - 48, w - 60], 14, 5, BAR);
  }

  /** The thought nobody wrote down: a small card. */
  function headCard(w: number, h: number, a: number) {
    paper(w, h, PAPER, 3);
    c2.fillStyle = RED_RULE;
    c2.fillRect(-w / 2 + 10, -h / 2 + 16, w - 20, 1.5);
    if (a < 0.02) return;
    c2.globalAlpha *= a;
    const words = copy.sources.head.split(' ');
    const half = Math.ceil(words.length / 2);
    text(words.slice(0, half).join(' '), -w / 2 + 14, -h / 2 + 50, 19, INK, 500);
    text(words.slice(half).join(' '), -w / 2 + 14, -h / 2 + 76, 19, INK, 500);
  }

  /** The old doc's page: a fixed title bar, and under it a long run of lines that `scroll` moves up. */
  function docPage(w: number, h: number, a: number, scroll = 0) {
    c2.fillStyle = '#fbf9f4';
    c2.beginPath();
    c2.roundRect(-w / 2, -h / 2, w, h, 3);
    c2.fill();
    c2.save();
    c2.beginPath();
    c2.rect(-w / 2, -h / 2 + 44, w, h - 44);
    c2.clip();
    const ws: number[] = [];
    for (let i = 0; i < 20; i++)
      ws.push((w - 32) * (i % 5 === 4 ? 0.5 : 0.78 + ((i * 37) % 19) / 100));
    bars(-w / 2 + 16, -h / 2 + 56 - scroll, ws, 14, 5, BAR);
    c2.restore();
    c2.fillStyle = 'rgba(0,0,0,.07)';
    c2.fillRect(-w / 2, -h / 2 + 43, w, 1);
    if (a > 0.02) {
      const ga = c2.globalAlpha;
      c2.globalAlpha = ga * a;
      text(copy.sources.doc, -w / 2 + 16, -h / 2 + 30, 17, INK, 600);
      c2.globalAlpha = ga;
    }
    // A scrollbar: the doc runs on well past the screen.
    c2.fillStyle = 'rgba(0,0,0,.08)';
    c2.fillRect(w / 2 - 8, -h / 2 + 50, 3, h - 56);
    c2.fillStyle = 'rgba(0,0,0,.28)';
    c2.fillRect(w / 2 - 8, -h / 2 + 50 + (scroll / 80) * (h - 84), 3, 22);
  }

  /** One member's renewal email (`n` 0–3) or the house way (`n` −1, with its greeting). `write` grows the house lines in; `pdf` adds the attachment. */
  function emailCard(
    w: number,
    h: number,
    n: number,
    a: number,
    greeting = '',
    write = 1,
    sign = '',
    pdf = 0,
  ) {
    paper(w, h, PAPER, 5);
    const x = -w / 2 + 18;
    const ga = c2.globalAlpha;
    const house = n < 0;
    const full = w - 36;
    c2.globalAlpha = ga * a;
    text(copy.emails.title, x, -h / 2 + 30, 13, INK_SOFT, 600);
    text(house ? greeting : (copy.emails.greetings[n] ?? ''), x, -h / 2 + 66, 20, INK, 500);
    c2.globalAlpha = ga;
    const y = -h / 2 + 86;
    if (house) {
      const ws = [0.96, 0.9, 0.98, 0.56].map((k) => full * k * clamp(write * 1.2 - 0.1));
      bars(x, y, ws, 18, 6, BAR);
      if (write > 0.6) {
        c2.globalAlpha = ga * a * ramp(write, 0.6, 0.95);
        text(copy.emails.ask, x, y + 100, 16, INK, 500);
        if (sign) text(sign, x, y + 136, 16, INK, 500);
        c2.globalAlpha = ga;
      }
      if (pdf > 0.01) {
        // The attachment the fourth step asks for: a chip under the name, and a clip on the top edge.
        c2.globalAlpha = ga * pdf;
        c2.fillStyle = CHIP;
        c2.beginPath();
        c2.roundRect(x, y + 156, 70, 26, 6);
        c2.fill();
        c2.fillStyle = '#b4493b';
        c2.fillRect(x + 8, y + 163, 9, 12);
        text(copy.emails.attachment, x + 24, y + 174, 13, INK, 600);
        c2.strokeStyle = CLIP;
        c2.lineWidth = 3;
        c2.beginPath();
        c2.roundRect(4, -h / 2 - 14, 16, 42, 8);
        c2.moveTo(9, -h / 2 + 20);
        c2.lineTo(9, -h / 2 - 6);
        c2.stroke();
        c2.globalAlpha = ga;
      }
      return;
    }
    const lines: number[][] = [
      [1, 0.94, 0.98, 0.9, 0.6, 1, 0.96, 0.92, 0.88, 0.5],
      [0.92, 0.46],
      [0.84, 0.96, 0.7, 0.4],
      [0.9, 0.98, 0.62],
    ];
    bars(
      x,
      y,
      (lines[n] ?? []).map((k) => full * k),
      18,
      6,
      BAR,
    );
    c2.globalAlpha = ga * a;
    if (n === 3) {
      // The old doc's price, crossed out.
      const py = y + 3 * 18 + 22;
      text(copy.emails.oldPrice, x, py, 18, INK, 500);
      c2.fillStyle = '#b4493b';
      c2.fillRect(x - 3, py - 6, width(copy.emails.oldPrice, 18, 500) + 6, 2.2);
      bars(x, py + 14, [full * 0.86, full * 0.5], 18, 6, BAR);
    }
    text(copy.emails.authors[n] ?? '', x, h / 2 - 18, 13, INK_SOFT, 500);
    c2.globalAlpha = ga;
  }

  /** What each kind of thing looks like, in its own frame. `a` fades its words. */
  function kindArt(kind: Kind, w: number, h: number, n: number, a: number) {
    const ga = c2.globalAlpha;
    if (kind === 'napkin') napkin(w, h, a);
    else if (kind === 'index') indexCard(w, h, a);
    else if (kind === 'triage') sticky(w, h, copy.scraps.triage, a);
    else if (kind === 'pdf') sticky(w, h, copy.scraps.pdf, a, 20);
    else if (kind === 'note') {
      sticky(w, h, [], a);
      c2.globalAlpha = ga * a;
      c2.save();
      c2.rotate(-0.1);
      text(copy.sources.note, 0, 14, 25, INK, 550, 'center');
      c2.restore();
    } else if (kind === 'dm') promptBlock(w, h);
    else if (kind === 'head') headCard(w, h, a);
    else if (kind === 'doc') docPage(w, h, a);
    else emailCard(w, h, n, a);
    c2.globalAlpha = ga;
  }

  /** Where each thing lies before it flies: its sheet on the table, in this layout. */
  function home(kind: Kind, n: number): Sheet {
    if (kind === 'napkin') return L.napkin;
    if (kind === 'index') return L.index;
    if (kind === 'triage') return L.triage;
    if (kind === 'pdf') return L.pdf;
    if (kind === 'note') return L.note;
    if (kind === 'head') return { x: L.bubble.x, y: L.bubble.y + 4, w: 186, h: 104, r: -0.03 };
    if (kind === 'dm') return { ...onSheet(L.phone, 0, 52), w: 150, h: 100, r: L.phone.r };
    if (kind === 'doc') {
      const p = L.laptop;
      return { ...onSheet(p, 0, -p.h / 4 + 4), w: p.w - 52, h: p.h / 2 - 40, r: p.r };
    }
    const e = L.emails[n]!;
    return { x: e.x, y: e.y, w: EMAIL_W, h: EMAIL_H, r: [-0.04, 0.03, -0.02, 0.04][n] ?? 0 };
  }

  /** The four emails slide in from their writers, one after another (beat 3). */
  const emailIn = (t: number, n: number) => ease(ramp(t, 2.16 + n * 0.08, 2.4 + n * 0.08));

  // ————— The box —————

  /** Where each item stands this frame, in the box's frame. A card's slot opens as it slides in, and the cards behind give a little and settle. */
  function slots(t: number) {
    const base: number[] = [];
    let y = FRONT;
    items.forEach((it, i) => {
      const f = it.divider ? 1 : ramp(t, landAt[i]!, landAt[i]! + DROP * 0.9);
      if (i > 0) y -= it.divider ? 28 : 21 * f + 5 * Math.sin(Math.PI * f);
      base.push(y);
    });
    return base;
  }

  /** Once every card is in, a ripple runs front to back: each strip lifts a little and settles. */
  const riffle = (t: number, i: number) =>
    -10 * Math.sin(Math.PI * ramp(t, RIFFLE + i * 0.016, RIFFLE + 0.12 + i * 0.016));

  /** Over its slot, ready to slide down behind the card in front: the sheet a flyer flies to, and a held-up card leaves from. */
  function overSlot(item: number, base: readonly number[]): Sheet {
    const cut = (base[item - 1] ?? FRONT) - LEAN;
    return { x: BOX.x, y: BOX.y + cut - HC / 2, w: CW, h: HC, r: 0 };
  }

  /** How far a card stands up out of its slot (0 in it, 1 over it), or `null` while it is held up out of the box. */
  function standing(t: number, i: number): number | null {
    const at = landAt[i]!;
    if (at >= 0 && t < at + DROP) return 1 - ease(ramp(t, at, at + DROP));
    for (const l of LIFTS) {
      if (l.item !== i || t <= l.up || t >= l.back) continue;
      if (t < l.up + SLIDE) return ease(ramp(t, l.up, l.up + SLIDE));
      if (t > l.back - SLIDE) return 1 - ease(ramp(t, l.back - SLIDE, l.back));
      return null;
    }
    return 0;
  }

  /** How much each section stands out (beats 5–7 and 9): its tab lifts and the other two dim. */
  function focus(t: number) {
    const hi = [0, 0, 0];
    for (const l of LIFTS) {
      if (l.spot === 'agents') continue;
      const k = ease(ramp(t, l.up, l.up + 0.14)) * (1 - ease(ramp(t, l.down, l.back)));
      const sec = items[l.item]!.sec;
      hi[sec] = Math.max(hi[sec]!, k);
    }
    const top = Math.max(...hi);
    return { hi, dim: hi.map((h) => clamp(top - h)) };
  }

  /** A card as it stands in the box, from its top edge down: paper, a shade at the edge, its red rule and title, faint rules below. */
  function cardFace(label: string, sec: number, w: number, h: number) {
    c2.fillStyle = PAPER;
    c2.fillRect(-w / 2, 0, w, h);
    c2.fillStyle = RULE;
    for (let y = 44; y < h - 6; y += 26) c2.fillRect(-w / 2 + 12, y, w - 24, 1.2);
    c2.fillStyle = 'rgba(110,85,55,.3)';
    c2.fillRect(-w / 2, 0, w, 1.4);
    c2.fillStyle = RED_RULE;
    c2.fillRect(-w / 2 + 12, 17, w - 24, 1);
    // Skills cards stand behind the Skills tab, at the left: their titles start past it.
    text(label, -w / 2 + (sec === 0 ? 132 : 14), 13, 11, INK_SOFT, 500);
  }

  /** A divider: kraft card with its tab, as tall as the cards. */
  function dividerFace(sec: number, label: string, h: number, up: number) {
    const tx = sec === 0 ? -CW / 2 + 10 : sec === 1 ? -56 : CW / 2 - 122;
    c2.fillStyle = KRAFT;
    c2.beginPath();
    c2.roundRect(tx, -30 - up, 112, 34 + up, [8, 8, 0, 0]);
    c2.fill();
    c2.fillRect(-CW / 2, 0, CW, h);
    const dg = c2.createLinearGradient(0, 0, 0, LEAN);
    dg.addColorStop(0, 'rgba(255,240,210,.12)');
    dg.addColorStop(1, 'rgba(60,40,20,.16)');
    c2.fillStyle = dg;
    c2.fillRect(-CW / 2, 0, CW, LEAN);
    c2.fillStyle = KRAFT_EDGE;
    c2.fillRect(-CW / 2, 0, CW, 1.5);
    text(label, tx + 56, -9 - up, 16, INK, 600, 'center');
    return tx;
  }

  /** The face a held-up card shows, at FACE_W × FACE_H: title, its divider, ruled lines, and the approved fourth step once it lands. */
  function liftFace(item: number, a: number, extra = 0) {
    const w = FACE_W,
      h = FACE_H;
    paper(w, h, PAPER, 4);
    c2.fillStyle = RULE;
    for (let y = -h / 2 + 96; y < h / 2 - 8; y += 36) c2.fillRect(-w / 2 + 16, y, w - 32, 1.5);
    c2.fillStyle = RED_RULE;
    c2.fillRect(-w / 2 + 16, -h / 2 + 56, w - 32, 2);
    if (a < 0.02) return;
    const it = items[item]!;
    const card =
      item === I_RENEWAL
        ? copy.cards.skill
        : item === I_HOW
          ? copy.cards.prompt
          : copy.cards.memory;
    const ga = c2.globalAlpha;
    c2.globalAlpha = ga * a;
    text(card.title, -w / 2 + 22, -h / 2 + 42, 25, INK, 600);
    text(copy.sections[it.sec] ?? '', w / 2 - 22, -h / 2 + 40, 14, INK_SOFT, 500, 'right');
    card.lines.forEach((line, i) => text(line, -w / 2 + 24, -h / 2 + 88 + i * 36, 19, INK, 450));
    if (extra > 0 && item === I_RENEWAL) {
      c2.globalAlpha = ga * a * extra;
      text(
        copy.cards.skill.proposed,
        -w / 2 + 24,
        -h / 2 + 88 + copy.cards.skill.lines.length * 36,
        19,
        INK,
        450,
      );
    }
    c2.globalAlpha = ga;
  }

  const liftK = (t: number, l: Lift) =>
    ease(ramp(t, l.up + SLIDE, l.top)) * (1 - ease(ramp(t, l.down, l.back - SLIDE)));

  function drawBox(t: number, base: readonly number[]) {
    const k = ease(ramp(t, BOX_IN[0], BOX_IN[1]));
    if (k <= 0) return;
    const sc = lerp(1.4, 1, k);
    shadow({ x: BOX.x, y: BOX.y - LID / 2, w: BW, h: BD + LID, r: 0 }, 1 - k, k, 14, sc);
    c2.save();
    c2.translate(BOX.x, BOX.y);
    c2.scale(sc, sc);
    // Solid at once: it comes down from above, it does not fade in.
    c2.globalAlpha = ramp(t, BOX_IN[0], BOX_IN[0] + 0.05);
    // The lid, standing open at the back: its inside face, darker toward the hinge.
    const lg = c2.createLinearGradient(0, -BD / 2 - LID, 0, -BD / 2);
    lg.addColorStop(0, WOOD_LIGHT);
    lg.addColorStop(1, WOOD_DARK);
    c2.fillStyle = lg;
    c2.beginPath();
    c2.roundRect(-BW / 2 + 4, -BD / 2 - LID, BW - 8, LID + 6, [10, 10, 0, 0]);
    c2.fill();
    c2.fillStyle = '#b39058';
    c2.fillRect(-BW / 2 + 70, -BD / 2 - 6, 34, 8);
    c2.fillRect(BW / 2 - 104, -BD / 2 - 6, 34, 8);
    // The walls' top edge, lit from the window side.
    c2.fillStyle = WOOD;
    c2.beginPath();
    c2.roundRect(-BW / 2, -BD / 2, BW, BD, 10);
    c2.fill();
    c2.fillStyle = WOOD_LIGHT;
    c2.fillRect(-BW / 2 + 6, -BD / 2 + 2, BW - 12, 3);
    c2.fillRect(-BW / 2 + 2, -BD / 2 + 6, 3, BD - 12);
    // Inside: dark, deepest along the back.
    c2.fillStyle = WOOD_IN;
    c2.fillRect(-BW / 2 + WALL, -BD / 2 + WALL, BW - 2 * WALL, BD - 2 * WALL);
    const ig = c2.createLinearGradient(0, -BD / 2 + WALL, 0, INNER);
    ig.addColorStop(0, 'rgba(0,0,0,.35)');
    ig.addColorStop(0.3, 'rgba(0,0,0,0)');
    ig.addColorStop(1, 'rgba(255,220,170,.08)');
    c2.fillStyle = ig;
    c2.fillRect(-BW / 2 + WALL, -BD / 2 + WALL, BW - 2 * WALL, BD - 2 * WALL);
    drawItems(t, base);
    c2.restore();
  }

  /**
   * The cards and dividers, back to front: each covers all but the top strip
   * of the one behind, and the front wall cuts every card off. A card sliding
   * in or out is drawn in its place in that order, so it goes down behind the
   * card in front of it.
   */
  function drawItems(t: number, base: readonly number[]) {
    const { hi, dim } = focus(t);
    const a0 = c2.globalAlpha;
    c2.save();
    c2.beginPath();
    c2.rect(-BW / 2 + WALL, -BD / 2 - 700, BW - 2 * WALL, INNER + BD / 2 + 700);
    c2.clip();
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i]!;
      const gap = i > 0 ? base[i - 1]! - base[i]! : 0;
      const top = base[i]! - LEAN + riffle(t, i);
      const up = it.divider ? 0 : t >= landAt[i]! ? standing(t, i) : null;
      if (up !== null) {
        const y = top - (HC - gap) * up;
        c2.save();
        c2.translate(0, y);
        const lift = 14 * hi[it.sec]!;
        let tx = 0;
        if (it.divider) tx = dividerFace(it.sec, it.label, INNER - y, lift);
        else cardFace(it.label, it.sec, CW, INNER - y);
        // The sections not in play step back into the shade.
        const d = dim[it.sec]!;
        if (d > 0.01) {
          c2.fillStyle = `rgba(26,17,10,${(0.42 * d).toFixed(3)})`;
          c2.beginPath();
          c2.rect(-CW / 2, 0, CW, INNER - y);
          if (it.divider) c2.roundRect(tx, -30 - lift, 112, 30 + lift, [8, 8, 0, 0]);
          c2.fill();
        }
        c2.restore();
      }
      // Later flyers into this card slide down in front of it and become it.
      for (const f of FLYERS) {
        if (f.item !== i || f.at + FLY === landAt[i]) continue;
        const d = ramp(t, f.at + FLY, f.at + FLY + DROP);
        if (d <= 0 || d >= 1) continue;
        const y = top - (HC - gap) * (1 - ease(d));
        c2.save();
        c2.translate(0, y);
        cardFace(it.label, it.sec, CW, INNER - y);
        c2.restore();
      }
    }
    c2.restore();
    c2.globalAlpha = a0;
  }

  // ————— People —————

  /** A chair seen from above: its back, and the seat when nobody sits in it. `a` is the way it faces. */
  function chair(x: number, y: number, a: number, alpha: number, seat: number) {
    if (alpha < 0.01) return;
    c2.save();
    c2.translate(x, y);
    c2.rotate(a - Math.PI / 2);
    c2.globalAlpha = alpha;
    c2.fillStyle = CHAIR;
    if (seat > 0.01) {
      c2.globalAlpha = alpha * seat;
      c2.beginPath();
      c2.roundRect(-76, -48, 152, 120, 28);
      c2.fill();
      c2.globalAlpha = alpha;
    }
    c2.beginPath();
    c2.roundRect(-86, -82, 172, 32, 15);
    c2.fill();
    c2.globalAlpha = 1;
    c2.restore();
  }

  /** A person seen from above, facing `a`, with a soft shadow down and right. */
  function person(x: number, y: number, a: number, alpha: number) {
    if (alpha < 0.01) return;
    c2.save();
    c2.translate(x, y);
    c2.fillStyle = `rgba(${SHADE},${(0.24 * alpha).toFixed(3)})`;
    c2.beginPath();
    c2.ellipse(16, 24, 116, 56, 0, 0, Math.PI * 2);
    c2.fill();
    c2.rotate(a - Math.PI / 2);
    c2.globalAlpha = alpha;
    personShape(c2);
    c2.globalAlpha = 1;
    c2.restore();
  }

  /** A person on the floor in the pull-back, painted once: one image per desk instead of a dozen shapes at a new scale every frame. Facing +y, 300 × 300 units around the seat. */
  let crowd: HTMLCanvasElement | null = null;
  function crowdImage() {
    const c = document.createElement('canvas');
    c.width = c.height = 160;
    const g = c.getContext('2d');
    if (!g) return null;
    const k = 160 / 300;
    g.setTransform(k, 0, 0, k, 80, 80);
    g.fillStyle = `rgba(${SHADE},.24)`;
    g.beginPath();
    g.ellipse(16, 24, 116, 56, 0, 0, Math.PI * 2);
    g.fill();
    personShape(g);
    return c;
  }

  /** The thought over Member 2: a soft cloud of warm light, two beads to their head, and in it the card nobody wrote down. */
  function bubble(t: number) {
    const k = ease(ramp(t, 1.24, 1.46)) * (1 - ramp(t, 3.42, 3.6));
    if (k < 0.01) return;
    const b = L.bubble;
    const s = lerp(0.6, 1, k);
    const puffs: readonly [number, number, number][] = [
      [0, 0, 74],
      [-86, 10, 54],
      [88, 8, 58],
      [-42, -44, 52],
      [44, -46, 54],
      [-40, 48, 48],
      [40, 50, 50],
    ];
    for (const [grow, alpha] of [
      [14, 0.06],
      [0, 0.15],
    ] as const) {
      c2.fillStyle = `rgba(${WARM},${(alpha * k).toFixed(3)})`;
      c2.beginPath();
      for (const [px, py, r] of puffs) {
        c2.moveTo(b.x + px * s + (r + grow) * s, b.y + py * s);
        c2.arc(b.x + px * s, b.y + py * s, (r + grow) * s, 0, Math.PI * 2);
      }
      c2.fill();
    }
    const hx = MEMBERS[1],
      hy = SEAT_Y + 40;
    c2.fillStyle = `rgba(${WARM},${(0.3 * k).toFixed(3)})`;
    c2.beginPath();
    for (const [q, r] of [
      [0.35, 9],
      [0.62, 14],
    ] as const) {
      const x = lerp(hx + 20, b.x - 120 * s, q),
        y = lerp(hy, b.y + 20 * s, q);
      c2.moveTo(x + r * k, y);
      c2.arc(x, y, r * k, 0, Math.PI * 2);
    }
    c2.fill();
  }

  // ————— Devices —————

  /** Member 1's phone: a DM from a colleague with a prompt pasted in. The pasted block flies into the box and the chat clears. */
  function phone(t: number) {
    const away = ease(ramp(t, DEVICES_AWAY[0], DEVICES_AWAY[1]));
    const s: Sheet = {
      ...L.phone,
      x: lerp(L.phone.x, L.phoneAway.x, away),
      y: lerp(L.phone.y, L.phoneAway.y, away),
    };
    if (!seen(s.x, s.y, 240)) return;
    shadow(s, 0.08, 1, 26);
    into(s);
    c2.fillStyle = DEVICE;
    c2.beginPath();
    c2.roundRect(-s.w / 2, -s.h / 2, s.w, s.h, 28);
    c2.fill();
    c2.fillStyle = SCREEN;
    c2.beginPath();
    c2.roundRect(-s.w / 2 + 9, -s.h / 2 + 9, s.w - 18, s.h - 18, 20);
    c2.fill();
    const chat = 1 - ramp(t, RISE[0], RISE[1]);
    if (chat > 0.01) {
      c2.globalAlpha = chat;
      c2.fillStyle = '#d9d3c8';
      c2.beginPath();
      c2.arc(-s.w / 2 + 34, -s.h / 2 + 44, 12, 0, Math.PI * 2);
      c2.fill();
      text(copy.sources.dm.from, -s.w / 2 + 54, -s.h / 2 + 50, 15, INK, 600);
      c2.fillStyle = 'rgba(0,0,0,.08)';
      c2.fillRect(-s.w / 2 + 9, -s.h / 2 + 70, s.w - 18, 1);
      c2.fillStyle = GRAY_BUBBLE;
      c2.beginPath();
      c2.roundRect(-s.w / 2 + 18, -s.h / 2 + 86, s.w - 40, 38, 13);
      c2.fill();
      text(copy.sources.dm.text, -s.w / 2 + 28, -s.h / 2 + 110, 12.5, INK, 450);
      c2.globalAlpha = 1;
    }
    if (t < RISE[0]) {
      c2.translate(0, 52);
      promptBlock(150, 100);
    }
    c2.restore();
  }

  /** Member 4's laptop, open flat: the keyboard, and on the screen the old doc, long enough to scroll. */
  function laptop(t: number) {
    const away = ease(ramp(t, DEVICES_AWAY[0], DEVICES_AWAY[1]));
    const s: Sheet = {
      ...L.laptop,
      x: lerp(L.laptop.x, L.laptopAway.x, away),
      y: lerp(L.laptop.y, L.laptopAway.y, away),
    };
    if (!seen(s.x, s.y, 360)) return;
    shadow(s, 0.06, 1, 16);
    into(s);
    const half = s.h / 2;
    c2.fillStyle = DEVICE;
    c2.beginPath();
    c2.roundRect(-s.w / 2, -half, s.w, half - 4, [16, 16, 4, 4]);
    c2.fill();
    c2.fillStyle = '#ece9e2';
    c2.fillRect(-s.w / 2 + 14, -half + 14, s.w - 28, half - 32);
    c2.fillStyle = ALU;
    c2.beginPath();
    c2.roundRect(-s.w / 2, 0, s.w, half, [4, 4, 16, 16]);
    c2.fill();
    c2.fillStyle = ALU_KEY;
    c2.beginPath();
    const kw = (s.w - 48) / 12;
    for (let r = 0; r < 5; r++) {
      for (let col = 0; col < 12; col++) c2.rect(-s.w / 2 + 26 + col * kw, 22 + r * 24, kw - 5, 18);
    }
    c2.rect(-s.w / 2 + 26 + 3 * kw, 22 + 5 * 24, kw * 6 - 5, 18);
    c2.fill();
    c2.fillStyle = '#b5b1a9';
    c2.beginPath();
    c2.roundRect(-64, half - 72, 128, 60, 8);
    c2.fill();
    if (t < RISE[0]) {
      c2.translate(0, -half / 2 + 4);
      docPage(s.w - 52, half - 40, 1, 80 * ramp(t, 1.2, 2.6));
    }
    c2.restore();
  }

  /** A mug of coffee and a pen: the things that never go in the box. */
  function stillLife(t: number) {
    const m = L.mug;
    if (seen(m.x, m.y, 130)) {
      c2.fillStyle = `rgba(${SHADE},.12)`;
      for (let i = 0; i < 3; i++) {
        c2.beginPath();
        c2.arc(m.x + 8, m.y + 12, 66 + i * 6, 0, Math.PI * 2);
        c2.fill();
      }
      c2.fillStyle = MUG;
      c2.beginPath();
      c2.roundRect(m.x + 50, m.y - 18, 46, 36, 14);
      c2.fill();
      c2.beginPath();
      c2.arc(m.x, m.y, 64, 0, Math.PI * 2);
      c2.fill();
      c2.fillStyle = COFFEE;
      c2.beginPath();
      c2.arc(m.x, m.y, 52, 0, Math.PI * 2);
      c2.fill();
      c2.fillStyle = 'rgba(255,240,220,.16)';
      c2.beginPath();
      c2.ellipse(m.x - 16, m.y - 18, 20, 9, -0.6, 0, Math.PI * 2);
      c2.fill();
    }
    const p = L.pen;
    if (seen(p.x, p.y, 200)) {
      const roll = ease(ramp(t, 3.2, 3.5));
      const s = { ...p, x: p.x - 90 * roll, y: p.y + 70 * roll, r: p.r + 0.12 * roll };
      shadow(s, 0.02, 1, 7);
      into(s);
      c2.fillStyle = DEVICE;
      c2.beginPath();
      c2.roundRect(-p.w / 2, -p.h / 2, p.w, p.h, 7);
      c2.fill();
      c2.fillStyle = '#6b655e';
      c2.fillRect(-p.w / 2 + 30, -p.h / 2 - 2, 70, 3);
      c2.fillStyle = '#d8cfc0';
      c2.fillRect(p.w / 2 - 18, -2, 18, 4);
      c2.restore();
    }
  }

  // ————— The things that move —————

  /**
   * Everything filed in beat 4. All of it lifts off the table together and
   * draws in toward the box; then each thing flies on its own bend to its
   * slot, squaring up into a card on the way, and stops standing over the
   * slot. From there `drawItems` slides it down behind the card in front.
   * Opaque all the way: the card's face covers the thing, never shows through.
   */
  function drawFlyers(t: number, base: readonly number[]) {
    if (t < RISE[0]) return;
    // The things still waiting first, then the ones on their way, over them.
    for (let k = 0; k < 2 * FLYERS.length; k++) {
      const i = k % FLYERS.length;
      const f = FLYERS[i]!;
      const flying = t >= f.at;
      const pass = k >= FLYERS.length;
      if (t >= f.at + FLY || flying !== pass) continue;
      const h0 = home(f.kind, f.n);
      const rise = ease(ramp(t, RISE[0] + i * 0.004, RISE[1] + i * 0.004));
      const x0 = lerp(h0.x, BOX.x, L.gather.x * rise);
      const y0 = lerp(h0.y, BOX.y, L.gather.y * rise);
      const to = overSlot(f.item, base);
      const q = ease(ramp(t, f.at, f.at + FLY));
      const dx = to.x - x0,
        dy = to.y - y0;
      const mx = (x0 + to.x) / 2 - dy * f.bend,
        my = (y0 + to.y) / 2 + dx * f.bend;
      // Halfway it turns over, like a card in the hand, and its card side squares up to stand in the box.
      const flip = ramp(q, 0.36, 0.6);
      const sx = Math.max(0.03, Math.abs(Math.cos(Math.PI * flip)));
      const m = ease(ramp(q, 0.48, 0.95));
      const w = lerp(h0.w, CW, m);
      const h = lerp(h0.h, HC, m);
      const s: Sheet = {
        x: bez(x0, mx, to.x, q),
        y: bez(y0, my, to.y, q),
        w,
        h,
        r: lerp(h0.r, 0, ease(ramp(q, 0, 0.8))),
      };
      const sc = 1 + 0.06 * rise * (1 - q) + 0.08 * Math.sin(Math.PI * q);
      const lift = 0.45 * rise * (1 - q) + 0.4 * Math.sin(Math.PI * q);
      shadow({ ...s, w: w * sx }, lift, 1 - ramp(q, 0.75, 1), 4, sc);
      into(s, sc);
      c2.scale(sx, 1);
      if (flip < 0.5) kindArt(f.kind, h0.w, h0.h, f.n, 1);
      else {
        const it = items[f.item]!;
        c2.translate(0, -h / 2);
        cardFace(it.label, it.sec, w, h);
      }
      c2.restore();
    }
  }

  /** The things on the table that wait for the box: drawn in place until they rise. */
  function drawScraps(t: number) {
    if (t >= RISE[0]) return;
    for (const kind of ['napkin', 'index', 'triage', 'pdf', 'note'] as const) {
      const s = home(kind, 0);
      if (!seen(s.x, s.y, 260)) continue;
      shadow(s, 0, 1, 3);
      into(s);
      kindArt(kind, s.w, s.h, 0, 1);
      c2.restore();
    }
    // The card in the thought, once the thought is up.
    const hb = ease(ramp(t, 1.3, 1.5));
    if (hb > 0.01) {
      const s = home('head', 0);
      c2.globalAlpha = hb;
      shadow(s, 0.3, hb, 3);
      into(s, lerp(0.7, 1, hb));
      kindArt('head', s.w, s.h, 0, 1);
      c2.restore();
      c2.globalAlpha = 1;
    }
    for (let n = 0; n < 4; n++) {
      const k = emailIn(t, n);
      if (k <= 0) continue;
      const s0 = home('email', n);
      const s = narrow
        ? { ...s0, x: s0.x + (1 - k) * 320 * (n % 2 ? 1 : -1) }
        : { ...s0, y: s0.y - (1 - k) * 300 };
      c2.globalAlpha = clamp(k * 2);
      shadow(s, 0.5 * (1 - k), 1, 5);
      into(s);
      kindArt('email', s.w, s.h, n, 1);
      c2.restore();
      c2.globalAlpha = 1;
    }
  }

  /** The house way: the emails the agents write from the box (beat 8), and the new hire's (10). A blue edge marks an agent's touch and fades to a trace. */
  function drawHouseEmails(t: number) {
    for (let n = 0; n < 5; n++) {
      const at = n < 4 ? L.houseEmails[n]! : L.newEmail;
      const from = n < 4 ? EMAILS_IN + n * 0.03 : NH_WRITE[0];
      const on = ease(ramp(t, from, from + (n < 4 ? 0.2 : NH_WRITE[1] - NH_WRITE[0])));
      // On a phone the four sit at the table's far end: they clear once the camera has left them.
      const gone = n < 4 && narrow ? ramp(t, 8.95, 9.05) : 0;
      if (on <= 0 || gone >= 1 || !seen(at.x, at.y, 260)) continue;
      const tint =
        n < 4 ? 1 - 0.7 * ramp(t, 8.55, 9.25) : 1 - 0.7 * ramp(t, PULL + 0.1, PULL + 0.6);
      const s: Sheet = { x: at.x, y: at.y, w: EMAIL_W, h: EMAIL_H, r: 0 };
      // The sheet is down at once; then its words write themselves in.
      c2.globalAlpha = ramp(t, from, from + 0.02) * (1 - gone);
      shadow(s, 0.3 * (1 - on), 1, 5);
      into(s);
      const sign = n < 4 ? (copy.emails.authors[n] ?? '') : copy.emails.newHire;
      const pdf = n < 4 ? 0 : ramp(on, 0.7, 1);
      emailCard(EMAIL_W, EMAIL_H, -1, 1, copy.emails.house[n] ?? '', on, sign, pdf);
      c2.fillStyle = `rgba(${BLUE},${(0.85 * tint * on).toFixed(3)})`;
      c2.fillRect(-EMAIL_W / 2, -EMAIL_H / 2 + 10, 3, EMAIL_H - 20);
      c2.restore();
      c2.globalAlpha = 1;
    }
  }

  /**
   * The cards held up out of the box. Each leaves standing over its slot as
   * the strip it shows in the box, lays itself flat on the way to its place
   * (its face foreshortened, so it reads as tipping), and comes back the same
   * way. Its words stay on until it is a strip again.
   */
  function drawLifts(t: number, base: readonly number[]) {
    for (const l of LIFTS) {
      if (t <= l.up + SLIDE || t >= l.back - SLIDE) continue;
      const p = liftK(t, l);
      const from = overSlot(l.item, base);
      const to = L.spots[l.spot];
      const s: Sheet = {
        x: lerp(from.x, to.x, p),
        y: lerp(from.y, to.y, p),
        w: lerp(from.w, to.w, p),
        h: lerp(from.h, to.h, p),
        r: lerp(0, to.r, p),
      };
      shadow(s, 0.14 + 0.7 * Math.sin(Math.PI * p) * (1 - p * 0.2), ramp(p, 0, 0.2), 4);
      into(s);
      c2.save();
      c2.scale(s.w / FACE_W, s.h / FACE_H);
      liftFace(l.item, ramp(p, 0.04, 0.3), l === PROPOSAL ? ramp(t, INKED[0], INKED[1]) : 0);
      c2.restore();
      const strip = 1 - ramp(p, 0.02, 0.14);
      if (strip > 0.01) {
        const it = items[l.item]!;
        c2.globalAlpha = strip;
        c2.translate(0, -s.h / 2);
        cardFace(it.label, it.sec, s.w, s.h);
        c2.translate(0, s.h / 2);
        c2.globalAlpha = 1;
      }
      if (l === FOR_AGENTS) {
        const glow = ease(ramp(t, 7.91, 8.01)) * (1 - ramp(t, 8.35, 8.65));
        if (glow > 0.01) {
          c2.strokeStyle = `rgba(${BLUE},${(0.85 * glow).toFixed(3)})`;
          c2.lineWidth = 3;
          c2.beginPath();
          c2.roundRect(-s.w / 2, -s.h / 2, s.w, s.h, 4);
          c2.stroke();
        }
      }
      c2.restore();
    }
  }

  /** The proposed step: clipped to the top edge of the Skills card, then slid down into place as the card's fourth line. */
  const SLIP_W = 214;
  const SLIP_H = 46;
  /** Where the slip's words start, past the clip at its left end. */
  const SLIP_TEXT = 36;
  function slipSheet(t: number): Sheet {
    const c = L.spots.propose;
    const from = { x: c.w / 2 - SLIP_W / 2 - 24, y: -c.h / 2 - 8, r: -0.04 };
    // Placed so its words sit exactly on the card's next line.
    const sc = c.w / FACE_W;
    const to = {
      x: (-FACE_W / 2 + 24) * sc - (-SLIP_W / 2 + SLIP_TEXT),
      y: (-FACE_H / 2 + 88 + copy.cards.skill.lines.length * 36) * sc - 7,
      r: 0,
    };
    const m = ease(ramp(t, PRESS[0], PRESS[1]));
    const p = onSheet(c, lerp(from.x, to.x, m), lerp(from.y, to.y, m));
    return { x: p.x, y: p.y, w: SLIP_W, h: SLIP_H, r: c.r + lerp(from.r, to.r, m) };
  }

  /** The proposal: a small blue slip clipped to the Skills card, until a person slides it in and its words turn to the card's ink. */
  function drawSlip(t: number) {
    const on = ease(ramp(t, SLIP_IN[0], SLIP_IN[1]));
    const merged = ramp(t, INKED[0], INKED[1]);
    if (on <= 0 || merged >= 1 || t > PROPOSAL.down) return;
    const s = slipSheet(t);
    const sc = lerp(1.25, 1, on);
    shadow(s, 0.25 * (1 - ramp(t, TOUCH[0], TOUCH[1])), on * (1 - merged), 4, sc);
    into(s, sc);
    c2.globalAlpha = on * (1 - merged);
    c2.fillStyle = '#eaf4fc';
    c2.beginPath();
    c2.roundRect(-s.w / 2, -s.h / 2, s.w, s.h, 4);
    c2.fill();
    c2.strokeStyle = `rgba(${BLUE},.55)`;
    c2.lineWidth = 1.5;
    c2.stroke();
    const clip = 1 - ramp(t, PRESS[0], PRESS[0] + 0.05);
    if (clip > 0.01) {
      // At the slip's left end, gripping slip and card across the card's top edge.
      c2.globalAlpha = on * clip;
      c2.strokeStyle = CLIP;
      c2.lineWidth = 3;
      c2.beginPath();
      const cx = -s.w / 2 + 17;
      c2.roundRect(cx - 9, -s.h / 2 - 8, 18, 50, 9);
      c2.moveTo(cx - 4, s.h / 2 - 4);
      c2.lineTo(cx - 4, -s.h / 2);
      c2.stroke();
    }
    // The words: proposed in blue, then the card's ink, on the line they become.
    c2.globalAlpha = on * (1 - ramp(merged, 0.5, 1));
    const size = 19 * (L.spots.propose.w / FACE_W);
    text(
      copy.cards.skill.proposed,
      -s.w / 2 + SLIP_TEXT,
      7,
      size,
      mix(INK_BLUE, [[INK, merged]]),
      450,
    );
    c2.globalAlpha = 1;
    c2.restore();
  }

  /** A hand seen from above, flat and plain like the people: a sleeve, the back of the hand and one finger out. Pointing +y, the fingertip at the origin. */
  function handShape(skin: string, sleeve: string) {
    c2.fillStyle = sleeve;
    c2.beginPath();
    c2.roundRect(-22, -820, 44, 712, 20);
    c2.fill();
    c2.fillStyle = skin;
    c2.beginPath();
    // The back of the hand, wider than the wrist; the index finger out; the thumb along the side.
    c2.roundRect(-17, -136, 34, 40, 14);
    c2.roundRect(-30, -122, 60, 70, [22, 22, 26, 20]);
    c2.roundRect(-10, -66, 17, 68, 8.5);
    c2.fill();
    c2.strokeStyle = skin;
    c2.lineCap = 'round';
    c2.lineWidth = 15;
    c2.beginPath();
    c2.moveTo(24, -104);
    c2.lineTo(33, -70);
    c2.stroke();
  }

  /** The approval (beat 9): a hand from the team's edge rests a finger on the slip and slides it in. Its own gesture, not a stamp. */
  function drawHand(t: number) {
    const inK = ease(ramp(t, HAND_IN[0], HAND_IN[1]));
    const outK = ease(ramp(t, HAND_OUT[0], HAND_OUT[1]));
    if (inK <= 0 || outK >= 1) return;
    const tip = onSheet(slipSheet(t), SLIP_W / 2 - 24, 4);
    // Toward the team's edge, where the person sits, and clear of the card's words.
    const away = { x: 280, y: -800 };
    const k = inK * (1 - outK);
    const x = tip.x + away.x * (1 - k),
      y = tip.y + away.y * (1 - k);
    const press =
      ease(ramp(t, TOUCH[0], TOUCH[1])) * (1 - ramp(t, HAND_OUT[0], HAND_OUT[0] + 0.05));
    const lift = 0.55 - 0.47 * press;
    const ang = Math.atan2(away.x, -away.y);
    const sc = narrow ? 0.92 : 1;
    // The shadow, down and right from the window: further and softer while the hand hovers.
    c2.save();
    c2.translate(x + 10 + 46 * lift, y + 16 + 64 * lift);
    c2.rotate(ang);
    c2.scale(sc, sc);
    c2.globalAlpha = 0.2 - 0.06 * lift;
    handShape(`rgb(${SHADE})`, `rgb(${SHADE})`);
    c2.restore();
    c2.save();
    c2.translate(x, y);
    c2.rotate(ang);
    c2.scale(sc, sc);
    handShape(`rgb(${WARM})`, SHOULDER);
    c2.restore();
  }

  // ————— Beat 10 —————

  /** Where the card the new hire's agent brings is: up from the box, laid in front of them. */
  function newCardSheet(t: number): Sheet {
    const k = ease(ramp(t, NH_CARD[0], NH_CARD[1]));
    const to = L.newCard;
    return {
      x: lerp(BOX.x, to.x, k),
      y: lerp(BOX.y - 80, to.y, k),
      w: to.w,
      h: to.h,
      r: lerp(0.08, to.r, k),
    };
  }

  function drawNewCard(t: number) {
    const k = ramp(t, NH_CARD[0], NH_CARD[1]);
    if (k <= 0) return;
    const s = newCardSheet(t);
    if (!seen(s.x, s.y, 300)) return;
    shadow(s, 0.1 + 0.6 * Math.sin(Math.PI * ease(k)), 1, 4);
    into(s);
    c2.scale(s.w / FACE_W, s.h / FACE_H);
    liftFace(I_RENEWAL, 1, 1);
    c2.restore();
  }

  /** The new hire's place warms, as if lit for them. */
  function placeLight(t: number) {
    const k = ease(ramp(t, NH_GLOW[0], NH_GLOW[1])) * (1 - ramp(t, PULL, PULL + 0.3));
    if (k <= 0) return;
    const cy = narrow ? 320 : 280;
    c2.globalAlpha = 0.34 * k;
    c2.drawImage(ember, NEW_SEAT - 560, cy - 560, 1120, 1120);
    c2.globalAlpha = 1;
  }

  /** The room dims a little around the new hire's place, so the eye goes there. */
  function spotlight(t: number) {
    const k = ramp(t, NH_GLOW[0], NH_GLOW[1]) * (1 - ramp(t, PULL, PULL + 0.25));
    if (k <= 0) return;
    const cx = NEW_SEAT,
      cy = narrow ? 330 : 300;
    const g = c2.createRadialGradient(cx, cy, narrow ? 300 : 340, cx, cy, narrow ? 780 : 980);
    g.addColorStop(0, 'rgba(14,10,7,0)');
    g.addColorStop(1, `rgba(14,10,7,${(0.5 * k).toFixed(3)})`);
    c2.fillStyle = g;
    c2.fillRect(vx0, vy0, vx1 - vx0, vy1 - vy0);
  }

  // ————— Agents —————

  /** Where every agent's light is this frame. */
  function agentLights(t: number) {
    glows.length = 0;
    const c = L.spots.agents;
    const enter = narrow
      ? [
          { x: 1250, y: 1450 },
          { x: 1950, y: 1500 },
          { x: 1200, y: 2450 },
          { x: 2000, y: 2400 },
        ]
      : [
          { x: 700, y: 650 },
          { x: 1300, y: -380 },
          { x: 2000, y: -380 },
          { x: 2600, y: 900 },
        ];
    const hover = [-1.5, -0.5, 0.5, 1.5].map((q) => ({
      x: c.x + q * (c.w / 4),
      y: c.y - c.h / 2 - 30 - 18 * (1.5 - Math.abs(q)),
    }));
    // After their emails they rest dimmer, dimmer still while the new hire starts, until the whole floor lights up.
    const dim = 0.45 * ramp(t, 8.75, 8.95) + 0.3 * ramp(t, NH_GLOW[0], NH_GLOW[1]);
    const rest = 1 - dim * (1 - ramp(t, PULL, PULL + 0.35));
    // On a phone their emails clear (see drawHouseEmails), and the lights go with them.
    const gone = narrow ? ramp(t, 8.95, 9.05) : 0;
    for (let n = 0; n < 4; n++) {
      const arrive = ease(ramp(t, AGENTS_IN + n * 0.04, AGENTS_IN + 0.24 + n * 0.03));
      const e = L.houseEmails[n]!;
      const seat = { x: e.x + EMAIL_W / 2 - 22, y: e.y - EMAIL_H / 2 + 22 };
      const go = ease(ramp(t, COPY_OUT + n * 0.03, COPY_OUT + 0.28 + n * 0.03));
      let x = lerp(lerp(enter[n]!.x, hover[n]!.x, arrive), seat.x, go);
      let y = lerp(lerp(enter[n]!.y, hover[n]!.y, arrive), seat.y, go);
      let a = arrive * rest * (1 - gone);
      // Member 2's agent proposes the new step (beat 9): it brings the slip, steps back for the hand, and goes home.
      if (n === 1) {
        const to = ease(ramp(t, 8.87, 9.07)) * (1 - ease(ramp(t, 9.69, 9.85)));
        const back =
          ease(ramp(t, HAND_IN[0], HAND_IN[1])) * (1 - ramp(t, HAND_OUT[0], HAND_OUT[1]));
        const near = onSheet(slipSheet(SLIP_IN[1]), -SLIP_W / 2 - 34 - 40 * back, -14 - 40 * back);
        x = lerp(x, near.x, to);
        y = lerp(y, near.y, to);
        a = lerp(a, 0.9, to);
        glows.push({ x, y, r: lerp(42, 26, to), a });
        continue;
      }
      glows.push({ x, y, r: 42, a });
    }
    // The new hire's: up from the box on the card it brings, then to their email.
    const nOn = ramp(t, NH_CARD[0], NH_CARD[0] + 0.05);
    if (nOn > 0) {
      const cs = newCardSheet(t);
      const onCard = onSheet(cs, cs.w / 2 - 20, -cs.h / 2 + 20);
      const e = L.newEmail;
      const go = ease(ramp(t, NH_LIGHT[0], NH_LIGHT[1]));
      glows.push({
        x: lerp(onCard.x, e.x + EMAIL_W / 2 - 22, go),
        y: lerp(onCard.y, e.y - EMAIL_H / 2 + 22, go),
        r: 42,
        a: nOn,
      });
    }
  }

  /** The copies the agents carry from the card to their emails (beat 8). */
  function drawCopies(t: number) {
    for (let n = 0; n < 4; n++) {
      const q = ramp(t, COPY_OUT + n * 0.03, COPY_OUT + 0.28 + n * 0.03);
      const g = glows[n];
      if (q <= 0 || q >= 1 || !g) continue;
      // Solid paper: it grows out of the card and shrinks into the email, it does not fade.
      const k = Math.sin(Math.PI * q);
      const sc = lerp(0.35, 1, k);
      const s: Sheet = { x: g.x - 36 * sc, y: g.y + 44 * sc, w: 150, h: 94, r: -0.05 };
      c2.globalAlpha = clamp(k * 6);
      shadow(s, 0.8, 1, 3, sc);
      into(s, sc);
      paper(s.w, s.h, PAPER, 3);
      c2.fillStyle = RED_RULE;
      c2.fillRect(-s.w / 2 + 8, -s.h / 2 + 24, s.w - 16, 1);
      text(copy.cards.skill.title, -s.w / 2 + 10, -s.h / 2 + 18, 12, INK, 600);
      bars(-s.w / 2 + 10, -s.h / 2 + 36, [106, 120, 80], 14, 4, BAR);
      c2.strokeStyle = `rgba(${BLUE},.75)`;
      c2.lineWidth = 2;
      c2.beginPath();
      c2.roundRect(-s.w / 2, -s.h / 2, s.w, s.h, 3);
      c2.stroke();
      c2.restore();
      c2.globalAlpha = 1;
    }
  }

  /** Each agent's light, Kortix blue over paper and wood alike: normal blending only, so nothing clips to cyan on paper. */
  function drawLights() {
    for (const g of glows) {
      if (g.a < 0.01 || !seen(g.x, g.y, g.r * 3)) continue;
      c2.globalAlpha = 0.55 * g.a;
      c2.drawImage(haze, g.x - g.r * 2.6, g.y - g.r * 2.6, g.r * 5.2, g.r * 5.2);
      c2.globalAlpha = g.a;
      c2.drawImage(light, g.x - g.r, g.y - g.r, g.r * 2, g.r * 2);
    }
    c2.globalAlpha = 1;
  }

  // ————— The table, the floor, the hearth —————

  function drawTable() {
    if (!insideTable()) {
      c2.fillStyle = 'rgba(0,0,0,.18)';
      for (let i = 0; i < 4; i++) {
        const e = 16 + i * 22;
        c2.beginPath();
        c2.roundRect(30 - e, 50 - e, TW + 2 * e, TD + 2 * e, 30 + e);
        c2.fill();
      }
    }
    wood ??= woodImage();
    if (wood) {
      const p = WOOD_PAD * WOOD_S;
      c2.drawImage(wood, p, p, TW * WOOD_S, TD * WOOD_S, 0, 0, TW, TD);
    }
    c2.strokeStyle = GRAIN;
    c2.lineWidth = 2;
    c2.fillStyle = SEAM;
    for (const p of planks) {
      if (p.y > vy1 || p.y + p.h < vy0) continue;
      c2.stroke(p.grain);
      if (p.y > 0) c2.fillRect(0, p.y - 1.5, TW, 3);
    }
    // The edges the window light catches, and the far ones in shade.
    c2.fillStyle = 'rgba(255,230,190,.22)';
    c2.fillRect(0, 0, TW, 4);
    c2.fillRect(0, 0, 4, TD);
    c2.fillStyle = 'rgba(0,0,0,.3)';
    c2.fillRect(0, TD - 5, TW, 5);
    c2.fillRect(TW - 5, 0, 5, TD);
  }

  /** How far the line from the box has reached each desk: ring by ring, outward. */
  const reach = (t: number, d: Desk) =>
    ease(ramp(t, PULL + 0.21 + (d.d - 2650) * 0.00008, PULL + 0.45 + (d.d - 2650) * 0.00008));

  /** The floor in the pull-back: every desk on it. */
  function drawDesks(on: number) {
    c2.globalAlpha = on;
    c2.fillStyle = DESK;
    c2.beginPath();
    for (const d of desks) {
      if (!seen(d.x, d.y, 300)) continue;
      const ca = Math.cos(d.a + Math.PI / 2),
        sa = Math.sin(d.a + Math.PI / 2);
      const hw = 170,
        hh = 76;
      c2.moveTo(d.x + ca * hw - sa * hh, d.y + sa * hw + ca * hh);
      c2.lineTo(d.x - ca * hw - sa * hh, d.y - sa * hw + ca * hh);
      c2.lineTo(d.x - ca * hw + sa * hh, d.y - sa * hw - ca * hh);
      c2.lineTo(d.x + ca * hw + sa * hh, d.y + sa * hw - ca * hh);
      c2.closePath();
    }
    c2.fill();
    c2.globalAlpha = 1;
  }

  /** Every desk joined to the box by a faint line, the people's warm and the agents' blue, from the box itself out over the table. They ease back once the last frame is up. */
  function drawLines(t: number) {
    const on = ramp(t, PULL + 0.17, PULL + 0.35) * (1 - 0.55 * ramp(t, 11.9, 12.1));
    if (on <= 0) return;
    // Over the table the lines run together; there they stay a little softer, so the box glows and does not flare.
    const NEAR = 1350;
    c2.lineWidth = 1.1 / zoom;
    for (const agent of [false, true]) {
      const base = agent ? 0.26 : 0.15;
      const color = agent ? BLUE : WARM;
      for (const outer of [false, true]) {
        c2.strokeStyle = `rgba(${color},${(base * on * (outer ? 1 : 0.6)).toFixed(3)})`;
        c2.beginPath();
        for (const d of desks) {
          if (d.agent !== agent) continue;
          const r = reach(t, d);
          if (r <= 0) continue;
          const dx = d.ox - BOX.x,
            dy = d.oy - BOX.y;
          const len = Math.hypot(dx, dy);
          const mid = Math.min(NEAR, len * r) / len;
          const end = outer ? r : mid;
          if (outer && r <= mid) continue;
          c2.moveTo(BOX.x + dx * (outer ? mid : 0), BOX.y + dy * (outer ? mid : 0));
          c2.lineTo(BOX.x + dx * end, BOX.y + dy * end);
        }
        if (!agent && !outer) {
          for (const s of ROUND_SEATS) {
            c2.moveTo(BOX.x, BOX.y);
            c2.lineTo(lerp(BOX.x, s.x, on), lerp(BOX.y, s.y, on));
          }
        }
        c2.stroke();
      }
    }
  }

  /** The people and agents at the desks, brighter once their line arrives, and the light that runs out to each. */
  function drawOccupants(t: number, on: number) {
    crowd ??= crowdImage();
    for (const d of desks) {
      if (d.agent || !seen(d.ox, d.oy, 200)) continue;
      const a = on * (0.62 + 0.38 * reach(t, d));
      if (!crowd) {
        person(d.ox, d.oy, d.a + Math.PI, a);
        continue;
      }
      c2.save();
      c2.translate(d.ox, d.oy);
      c2.rotate(d.a + Math.PI - Math.PI / 2);
      c2.globalAlpha = a;
      c2.drawImage(crowd, -150, -150, 300, 300);
      c2.restore();
    }
    // Each person a little warm light, as each agent is a blue one. The wide glows blend normally (cheap to paint over the
    // whole floor); only the small cores add light, over the dark floor.
    for (const d of desks) {
      if (!seen(d.ox, d.oy, 300)) continue;
      const a = on * (d.agent ? 0.5 + 0.5 * reach(t, d) : 0.4 + 0.6 * reach(t, d));
      c2.globalAlpha = (d.agent ? 0.36 : 0.13) * a;
      if (d.agent) c2.drawImage(haze, d.ox - 200, d.oy - 200, 400, 400);
      else c2.drawImage(ember, d.ox - 190, d.oy - 190, 380, 380);
    }
    c2.globalCompositeOperation = 'lighter';
    for (const d of desks) {
      if (!d.agent || !seen(d.ox, d.oy, 300)) continue;
      c2.globalAlpha = on * (0.5 + 0.5 * reach(t, d));
      const R = Math.max(56, 4 / zoom);
      c2.drawImage(light, d.ox - R, d.oy - R, R * 2, R * 2);
    }
    for (const d of desks) {
      const r = reach(t, d);
      if (r <= 0 || r >= 1) continue;
      const x = lerp(BOX.x, d.ox, r),
        y = lerp(BOX.y, d.oy, r);
      if (!seen(x, y, 200)) continue;
      const R = 4 / zoom;
      c2.globalAlpha = Math.sin(Math.PI * r);
      c2.drawImage(d.agent ? light : ember, x - R, y - R, R * 2, R * 2);
    }
    c2.globalAlpha = 1;
    c2.globalCompositeOperation = 'source-over';
  }

  /** The warm light around the box once the lines reach out from it, like a hearth. Under the box, so its wood and cards stay as they are. */
  function drawHearth(t: number) {
    const k = ease(ramp(t, PULL + 0.15, PULL + 0.65));
    if (k <= 0) return;
    c2.globalAlpha = 0.24 * k;
    c2.drawImage(ember, BOX.x - 2600, BOX.y - 2600, 5200, 5200);
    c2.globalAlpha = 0.42 * k;
    c2.drawImage(ember, BOX.x - 900, BOX.y - 900, 1800, 1800);
    c2.globalAlpha = 1;
  }

  function draw({ t, reduced }: { t: number; reduced: boolean }) {
    last = { t, reduced };
    if (!themeSent) {
      themeSent = true;
      opts.onTheme('dark');
    }
    const c = cam(t);
    zoom = c.k;
    vx0 = c.x - W / 2 / c.k;
    vx1 = c.x + W / 2 / c.k;
    vy0 = c.y - c.sy / c.k;
    vy1 = c.y + (H - c.sy) / c.k;

    c2.setTransform(DPR, 0, 0, DPR, 0, 0);
    c2.globalAlpha = 1;
    c2.globalCompositeOperation = 'source-over';
    if (!insideTable()) {
      c2.fillStyle = FLOOR;
      c2.fillRect(0, 0, W, H);
    }
    c2.setTransform(
      DPR * c.k,
      0,
      0,
      DPR * c.k,
      DPR * (W / 2 - c.x * c.k),
      DPR * (c.sy - c.y * c.k),
    );
    c2.textBaseline = 'alphabetic';

    const floor = ramp(t, PULL + 0.05, PULL + 0.35);
    if (floor > 0) drawDesks(floor);
    drawTable();
    if (floor > 0) {
      drawHearth(t);
      drawLines(t);
    }
    placeLight(t);

    // The team's edge: Members 1–4, the empty seat, and the new hire, who pulls its chair out and sits.
    const pull = ease(ramp(t, NH_CHAIR[0], NH_CHAIR[1]));
    const sit = ease(ramp(t, NH_SIT[0], NH_SIT[1]));
    const nx = NEW_SEAT + 8 * pull,
      ny = SEAT_Y - (narrow ? 50 : 36) * pull,
      na = Math.PI / 2 + 0.1 * pull;
    for (const x of MEMBERS) chair(x, SEAT_Y, Math.PI / 2, 1, 0);
    chair(nx, ny, na, 1, 1 - sit);
    for (const x of MEMBERS) person(x, SEAT_Y, Math.PI / 2, 1);
    // They walk in from behind the chair: solid as soon as they are in view.
    if (sit > 0) person(nx, lerp(ny - 460, ny, sit), na, clamp(sit * 5));
    const round = ramp(t, PULL, PULL + 0.35);
    for (const s of ROUND_SEATS) {
      chair(s.x, s.y, s.a, round, 0);
      person(s.x, s.y, s.a, round);
    }
    if (floor > 0) drawOccupants(t, floor);
    bubble(t);

    stillLife(t);
    phone(t);
    laptop(t);
    drawScraps(t);
    drawHouseEmails(t);
    drawNewCard(t);
    const base = slots(t);
    drawBox(t, base);
    drawLifts(t, base);
    drawSlip(t);
    drawFlyers(t, base);
    spotlight(t);
    agentLights(t);
    drawCopies(t);
    drawHand(t);
    drawLights();
  }

  // The words on paper are drawn in the site font: draw again once it has loaded.
  void document.fonts?.ready.then(() => {
    widths.clear();
    if (last) draw(last);
  });

  return { resize, draw };
}
