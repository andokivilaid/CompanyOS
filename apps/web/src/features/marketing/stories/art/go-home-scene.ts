/**
 * Art module for the "go home" story (/stories/go-home): the night city drawn
 * on a canvas and the timeline that drives every part of the stage from the
 * scroll position. Raw colors live here by design (graphic-elements.md, art
 * modules); the brand audit skips `stories/art/`.
 *
 * The story runs on one number, `t`, from 0 to 9: one unit per screen of
 * scroll. Every part reads `t` and nothing else, so the page is the same
 * picture at the same scroll position, forwards or backwards.
 */
import { clamp, ease, lerp, mix, piecewise, ramp, seeded } from '../engine/motion';
import type { Part, Parts, Scene, Timeline } from '../engine/scroll-story';
import type { StoryTheme } from '../scroll-story';
import { CARD_LAYOUT, CARD_LAYOUT_NARROW } from './go-home-room';

type Win = {
  x: number;
  y: number;
  w: number;
  h: number;
  d: number;
  th: number;
  br: number;
  warm: boolean;
};
type Building = { x: number; w: number; top: number; hero?: boolean; wins: Win[] };
type Layer = {
  d: number;
  b: Building[];
  cell: [number, number];
  win: [number, number];
  pad: number;
  darkWins: boolean;
};
type Cam = { x: number; y: number; z: number };

const tri = (n: string, e: string, d: string, kE: number, kD: number) =>
  mix(n, [
    [e, kE],
    [d, kD],
  ]);

const WARM = '246,238,220';
const BLUE = '0,153,255';
const GY = 780;
const HX = 1500;

/** Nine screens: one caption each (the last frame is the ninth), and with reduced motion the still each caption describes. */
export const GO_HOME_TIMELINE: Timeline = {
  screens: 9,
  captions: [
    [-1, 1.3],
    [1.72, 2.3],
    [2.4, 3.1],
    [3.22, 4.1],
    [4.15, 5],
    [5.6, 6.35],
    [6.5, 7.45],
    [8.1, 8.55],
  ],
  rest: [0.4, 2, 2.8, 4, 4.9, 6.2, 7.33, 8.42, 8.95],
  final: 8.6,
};
/* The clock, in minutes after 6:00 p.m. */
const MINUTES: [number, number][] = [
  [0, 341],
  [1.8, 348],
  [3.1, 432],
  [3.25, 432],
  [4, 0],
  [5.2, 4],
  [6.3, 12],
  [7.3, 40],
  [7.45, 41],
  [7.78, 700],
  [8.15, 732],
  [9, 736],
];

function buildCity() {
  const rnd = seeded(11);
  const layers: Layer[] = [
    { d: 0.22, b: [], cell: [10, 13], win: [4, 6], pad: 8, darkWins: false },
    { d: 0.5, b: [], cell: [14, 18], win: [6, 9], pad: 10, darkWins: true },
    { d: 1, b: [], cell: [21, 27], win: [11, 15], pad: 14, darkWins: true },
  ];
  const row = (
    layer: Layer,
    from: number,
    to: number,
    wMin: number,
    wMax: number,
    hMin: number,
    hMax: number,
  ) => {
    for (let x = from; x < to;) {
      const w = lerp(wMin, wMax, rnd());
      layer.b.push({ x, w, top: GY - lerp(hMin, hMax, rnd()), wins: [] });
      x += w + lerp(4, 22, rnd());
    }
  };
  const [far, mid, near] = layers as [Layer, Layer, Layer];
  row(far, -1300, 2900, 60, 130, 170, 380);
  row(mid, -1100, 2700, 80, 160, 220, 500);
  row(near, -800, 690, 120, 210, 260, 470);
  const hero: Building = { x: 712, w: 176, top: 140, hero: true, wins: [] };
  near.b.push(hero);
  row(near, 910, 1360, 110, 190, 240, 430);

  const all: Win[] = [];
  for (const layer of layers) {
    const [cw, ch] = layer.cell;
    const [ww, wh] = layer.win;
    for (const b of layer.b) {
      const cols = Math.max(1, Math.floor((b.w - 2 * layer.pad + (cw - ww)) / cw));
      const ox = b.x + (b.w - (cols * cw - (cw - ww))) / 2;
      const rows = Math.floor((GY - b.top - layer.pad * 2 - (b.hero ? 40 : 0)) / ch);
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const w: Win = {
            x: ox + c * cw,
            y: b.top + layer.pad + r * ch,
            w: ww,
            h: wh,
            d: layer.d,
            th: 9,
            br: 0.55 + rnd() * 0.45,
            warm: layer.d > 0.3 && rnd() < 0.09,
          };
          b.wins.push(w);
          all.push(w);
        }
      }
    }
  }
  // "Your" window: the hero tower's window nearest a fixed point, two thirds up.
  let mine = hero.wins[0]!;
  for (const w of hero.wins)
    if (Math.hypot(w.x + 5 - 800, w.y - 330) < Math.hypot(mine.x + 5 - 800, mine.y - 330)) mine = w;
  mine.warm = false;
  const MX = mine.x + mine.w / 2;
  const MY = mine.y + mine.h / 2;
  // Agents light up in a ripple that starts at your window.
  for (const w of all) {
    if (w === mine) continue;
    const share = w.d === 1 ? 0.82 : w.d > 0.3 ? 0.66 : 0.5;
    if (rnd() < share)
      w.th = clamp(Math.hypot(w.x - MX, (w.y - MY) * 0.6) / 1500) * 0.82 + rnd() * 0.16;
  }
  const stars = Array.from({ length: 120 }, () => ({
    x: rnd() * 2400 - 400,
    y: rnd() * 430,
    r: 0.5 + rnd() * 1.2,
    a: 0.25 + rnd() * 0.6,
  }));
  return { layers, hero, mine, MX, MY, stars };
}

export function createGoHomeScene(
  part: Part,
  parts: Parts,
  opts: { outcome: string; onTheme: (theme: StoryTheme) => void },
): Scene {
  const canvas = part<HTMLCanvasElement>('city');
  const ctx = canvas.getContext('2d');
  if (!ctx) return { draw() {} };
  const room = part('room');
  const dim = part('dim');
  const prompt = part('prompt');
  const typed = part('typed');
  const send = part('send');
  const spark = part('spark');
  const phone = part('phone');
  const status = part('status');
  const scrimOpen = part('scrim-open');
  const scrimNight = part('scrim-night');
  const scrimDay = part('scrim-day');
  const cards = parts<SVGGElement>('card');
  const hh = part<SVGElement>('hour-hand');
  const mh = part<SVGElement>('minute-hand');
  const head = part<SVGElement>('head');
  const me = part<SVGElement>('me');
  const steam = part<SVGElement>('steam');
  const sky1 = part<SVGElement>('sky-top');
  const sky2 = part<SVGElement>('sky-bottom');
  const litNight = part<SVGElement>('lit-night');
  const litDusk = part<SVGElement>('lit-dusk');

  const { layers, hero, mine, MX, MY, stars } = buildCity();
  const lamps = [640, 980, 1190, 1400];
  const keys: [number, number, number, number][] = [
    [0, 800, 470, 1],
    [1, 800, 430, 1.18],
    [1.95, MX, MY, 70],
    [5.2, MX, MY, 70],
    [6.05, 800, 460, 0.9],
    [6.42, 800, 470, 0.95],
    [7.3, HX + 90, 700, 2.6],
    [7.45, HX + 90, 700, 2.7],
    [7.75, HX + 40, 640, 2.2],
    [8.35, 900, 420, 0.92],
    [9, 880, 230, 0.8],
  ];
  let W = 0,
    H = 0,
    DPR = 1,
    S = 1,
    ZW = 70,
    narrow = false;
  let lastTheme: StoryTheme | '' = '';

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

  function resize(w: number, h: number, dpr: number) {
    W = w;
    H = h;
    DPR = dpr;
    canvas.width = Math.round(W * DPR);
    canvas.height = Math.round(H * DPR);
    S = Math.max(W / 1600, H / 900);
    // The room is cropped to its middle: under ~1000 of its 1600 units, the cards take the narrow layout.
    narrow = W / S < 1000;
    // Zoom far enough that your window fills the screen at any aspect ratio.
    ZW = Math.max(W / (mine.w * S), H / (mine.h * S)) * 1.04;
    keys[2]![3] = keys[3]![3] = ZW;
  }

  function drawCity(
    t: number,
    c: Cam,
    eve: number,
    pre: number,
    day: number,
    cascade: number,
    yourOn: number,
    othersWarm: number,
    fig: { x: number; on: number; walk: number },
  ) {
    const c2 = ctx!;
    const skyT = mix('#040507', [
      ['#0b0f15', eve],
      ['#1d2430', pre],
      ['#c3cad3', day],
    ]);
    const skyB = mix('#10141a', [
      ['#2b3038', eve],
      ['#8b8782', pre],
      ['#f4f2ed', day],
    ]);
    c2.setTransform(DPR, 0, 0, DPR, 0, 0);
    const g = c2.createLinearGradient(0, 0, 0, H);
    g.addColorStop(0, skyT);
    g.addColorStop(1, skyB);
    c2.fillStyle = g;
    c2.fillRect(0, 0, W, H);

    const night = (1 - day) * (1 - eve * 0.7);
    if (night > 0.02) {
      c2.save();
      c2.translate(W / 2 - (c.x - 800) * 0.04 * S, H / 2 - (c.y - 450) * 0.04 * S);
      c2.scale(S, S);
      c2.translate(-800, -450);
      c2.fillStyle = '#ffffff';
      for (const s of stars) {
        c2.globalAlpha = s.a * night;
        c2.fillRect(s.x, s.y, s.r, s.r);
      }
      c2.globalAlpha = night;
      c2.beginPath();
      c2.arc(1310, 150, 26, 0, 7);
      c2.clip();
      c2.beginPath();
      c2.rect(1270, 110, 80, 80);
      c2.arc(1322, 142, 24, 0, 7);
      c2.fill('evenodd');
      c2.globalAlpha = 1;
      c2.restore();
    }

    const cols: [string, string][] = [
      [tri('#13161b', '#2a2f37', '#c2c7ce', eve, day), ''],
      [
        tri('#0e1014', '#1c2027', '#a5abb3', eve, day),
        tri('#171b21', '#252a32', '#cfd4da', eve, day),
      ],
      [
        tri('#090a0c', '#111418', '#7e848c', eve, day),
        tri('#14171c', '#20252c', '#b3b9c0', eve, day),
      ],
    ];
    const blueMul = lerp(1, 0.42, day);
    layers.forEach((layer, li) => {
      const [wall, darkWin] = cols[li]!;
      const z = 1 + (c.z - 1) * layer.d;
      const px = 800 + (c.x - 800) * layer.d;
      const py = 450 + (c.y - 450) * layer.d;
      const k = z * S;
      c2.setTransform(DPR * k, 0, 0, DPR * k, DPR * (W / 2 - px * k), DPR * (H / 2 - py * k));
      const x0 = px - W / 2 / k,
        x1 = px + W / 2 / k,
        y0 = py - H / 2 / k,
        y1 = py + H / 2 / k;
      const vis = layer.b.filter((b) => b.x + b.w > x0 && b.x < x1 && b.top < y1);
      c2.fillStyle = wall;
      for (const b of vis) {
        c2.fillRect(b.x, b.top, b.w, GY - b.top + 2);
        if (b.hero) c2.fillRect(b.x + b.w / 2 - 1.5, b.top - 46, 3, 46);
      }
      const nearest = li === 2;
      if (nearest) {
        c2.fillStyle = tri('#050607', '#0a0c0f', '#6c727a', eve, day);
        c2.fillRect(x0 - 10, GY, x1 - x0 + 20, y1 - GY + 10);
        c2.fillStyle = tri('#15181d', '#1d2127', '#8d939b', eve, day);
        c2.fillRect(x0 - 10, GY, x1 - x0 + 20, 1.5);
      }
      const dark: Win[] = [],
        warm: Win[] = [],
        blue: Win[][] = [[], [], [], []];
      for (const b of vis) {
        for (const w of b.wins) {
          if (w.y > y1 || w.y + w.h < y0 || w.x > x1 || w.x + w.w < x0 || w === mine) continue;
          const a = clamp((cascade - w.th) / 0.06) * w.br * blueMul;
          if (a > 0.03) blue[Math.min(3, (a * 4) | 0)]!.push(w);
          else if (w.warm && othersWarm > 0.02) warm.push(w);
          else if (layer.darkWins) dark.push(w);
        }
      }
      const fillWins = (list: Win[]) => {
        c2.beginPath();
        for (const w of list) c2.rect(w.x, w.y, w.w, w.h);
        c2.fill();
      };
      if (dark.length) {
        c2.fillStyle = darkWin;
        fillWins(dark);
      }
      if (warm.length) {
        c2.fillStyle = `rgba(${WARM},${(othersWarm * 0.8).toFixed(3)})`;
        fillWins(warm);
      }
      blue.forEach((list, bi) => {
        if (!list.length) return;
        c2.fillStyle = `rgba(${BLUE},${((bi + 0.7) / 4).toFixed(2)})`;
        fillWins(list);
      });
      if (!nearest) return;

      // Street lamps. They come on as the first caption leaves, so its kicker line never crosses a lamp.
      const lampOn = (1 - day) * ramp(t, 1.15, 1.35);
      for (const lx of lamps) {
        if (lx < x0 - 80 || lx > x1 + 80) continue;
        c2.fillStyle = wall;
        c2.fillRect(lx - 1.5, GY - 74, 3, 74);
        c2.fillRect(lx - 9, GY - 76, 12, 3);
        if (lampOn > 0.02) {
          const lg = c2.createRadialGradient(lx - 4, GY - 72, 0, lx - 4, GY - 72, 90);
          lg.addColorStop(0, `rgba(${WARM},${(0.22 * lampOn).toFixed(3)})`);
          lg.addColorStop(1, `rgba(${WARM},0)`);
          c2.fillStyle = lg;
          c2.fillRect(lx - 100, GY - 160, 200, 175);
          c2.fillStyle = `rgba(${WARM},${(0.9 * lampOn).toFixed(3)})`;
          c2.fillRect(lx - 8, GY - 73, 10, 2);
        }
      }

      // Home: a dining window with people at the table, a small kitchen window.
      if (HX < x1 + 40) {
        c2.fillStyle = wall;
        c2.fillRect(HX, GY - 96, 180, 96);
        const roof = () => {
          c2.beginPath();
          c2.moveTo(HX - 14, GY - 94);
          c2.lineTo(HX + 90, GY - 150);
          c2.lineTo(HX + 194, GY - 94);
        };
        roof();
        c2.closePath();
        c2.fill();
        c2.fillRect(HX + 136, GY - 150, 16, 40);
        c2.strokeStyle = darkWin;
        c2.lineWidth = 1.5;
        roof();
        c2.stroke();
        const on = 1 - ramp(t, 7.55, 7.62);
        c2.fillStyle = on > 0.02 ? `rgba(${WARM},${(0.92 * on).toFixed(3)})` : darkWin;
        c2.fillRect(HX + 14, GY - 78, 66, 34);
        c2.fillStyle = on > 0.02 ? `rgba(${WARM},${(0.6 * on).toFixed(3)})` : darkWin;
        c2.fillRect(HX + 132, GY - 78, 30, 34);
        if (on > 0.02) {
          c2.fillStyle = `rgba(30,26,20,${on.toFixed(3)})`;
          c2.fillRect(HX + 46, GY - 78, 1.2, 10);
          c2.fillRect(HX + 40, GY - 68, 13, 3);
          const person = (px: number, s: number) => {
            c2.beginPath();
            c2.arc(px, GY - 57 - s, 3.6, 0, 7);
            c2.fill();
            c2.beginPath();
            c2.ellipse(px, GY - 46, 6.5, 6 + s, 0, Math.PI, 0);
            c2.fill();
          };
          person(HX + 28, 0);
          person(HX + 66, 1.5);
          const third = ramp(t, 7.26, 7.32) * on;
          if (third > 0.02) {
            c2.globalAlpha = third;
            person(HX + 47, 0);
            c2.globalAlpha = 1;
          }
          c2.fillRect(HX + 14, GY - 47, 66, 3);
        }
        c2.fillStyle = darkWin;
        c2.fillRect(HX + 98, GY - 44, 22, 44);
      }

      // The tower door opens for a moment as you leave.
      const door = ramp(t, 6.38, 6.44) * (1 - ramp(t, 6.52, 6.6));
      c2.fillStyle = door > 0.02 ? `rgba(${WARM},${(0.85 * door).toFixed(3)})` : darkWin;
      c2.fillRect(hero.x + hero.w / 2 - 14, GY - 40, 28, 40);

      // Your window and its glow. The glow fades as the camera closes in.
      if (yourOn > 0.01) {
        const rg = c2.createRadialGradient(MX, MY, 0, MX, MY, 70);
        rg.addColorStop(0, `rgba(${WARM},${(0.3 * yourOn * (1 - ramp(c.z, 3, 10))).toFixed(3)})`);
        rg.addColorStop(1, `rgba(${WARM},0)`);
        c2.fillStyle = rg;
        c2.fillRect(MX - 70, MY - 70, 140, 140);
      }
      c2.fillStyle = yourOn > 0.01 ? `rgba(${WARM},${yourOn.toFixed(3)})` : darkWin;
      c2.fillRect(mine.x, mine.y, mine.w, mine.h);

      // You, walking home: the warm light, now a person.
      if (fig.on > 0.01) {
        const sw = Math.sin(fig.x * 0.22) * 5 * fig.walk;
        const X = fig.x;
        c2.globalAlpha = fig.on;
        c2.strokeStyle = c2.fillStyle = `rgb(${WARM})`;
        c2.lineWidth = 2.6;
        c2.lineCap = 'round';
        c2.beginPath();
        c2.moveTo(X, GY - 12);
        c2.lineTo(X + sw, GY - 1);
        c2.moveTo(X, GY - 12);
        c2.lineTo(X - sw, GY - 1);
        c2.moveTo(X, GY - 22);
        c2.lineTo(X - sw * 0.7, GY - 13);
        c2.moveTo(X, GY - 22);
        c2.lineTo(X + sw * 0.7, GY - 13);
        c2.stroke();
        c2.fillRect(X - 3.2, GY - 24, 6.4, 13);
        c2.beginPath();
        c2.arc(X, GY - 28.5, 3.8, 0, 7);
        c2.fill();
        c2.globalAlpha = 1;
      }
    });

    // A faint blue haze over the city while the agents work.
    if (cascade > 0 && day < 1) {
      c2.setTransform(DPR, 0, 0, DPR, 0, 0);
      const hz = c2.createLinearGradient(0, H * 0.45, 0, H);
      hz.addColorStop(0, `rgba(${BLUE},0)`);
      hz.addColorStop(1, `rgba(${BLUE},${(0.1 * cascade * (1 - day)).toFixed(3)})`);
      c2.fillStyle = hz;
      c2.fillRect(0, H * 0.45, W, H * 0.55);
    }
  }

  function updateRoom(t: number) {
    const m = piecewise(MINUTES, t);
    hh.setAttribute('transform', `rotate(${(((6 + m / 60) % 12) * 30).toFixed(2)})`);
    mh.setAttribute('transform', `rotate(${((m % 60) * 6).toFixed(2)})`);
    const dusk = ramp(t, 3.3, 4);
    sky1.setAttribute('stop-color', mix('#050608', [['#1b2029', dusk]]));
    sky2.setAttribute('stop-color', mix('#12161c', [['#4b4f56', dusk]]));
    litNight.setAttribute('opacity', (0.75 * (1 - dusk)).toFixed(3));
    litDusk.setAttribute('opacity', (0.8 * dusk).toFixed(3));
    const slump = ramp(t, 2, 3) * (1 - ramp(t, 3.3, 3.9));
    head.setAttribute(
      'transform',
      `translate(${(6 * slump).toFixed(1)} ${(24 * slump).toFixed(1)}) rotate(${(10 * slump).toFixed(2)} 622 700)`,
    );
    me.setAttribute('transform', `translate(0 ${(8 * slump).toFixed(1)})`);
    steam.setAttribute(
      'opacity',
      (0.7 * clamp(1 - ramp(t, 2, 2.6) + ramp(t, 3.5, 3.9))).toFixed(3),
    );
    const layout = narrow ? CARD_LAYOUT_NARROW : CARD_LAYOUT;
    const cs = narrow ? 0.9 : 1;
    cards.forEach((g, i) => {
      const [x, y, rot] = layout[i] ?? [900, 444, 0];
      const a = 1.6 + i * 0.095;
      const r = 3.25 + (cards.length - 1 - i) * 0.045;
      const p = ease(ramp(t, a, a + 0.18)) * (1 - ease(ramp(t, r, r + 0.12)));
      g.setAttribute('opacity', clamp(p * 3).toFixed(3));
      if (p > 0)
        g.setAttribute(
          'transform',
          `translate(${lerp(900, x, p).toFixed(1)} ${lerp(444, y, p).toFixed(1)}) rotate(${(rot * p).toFixed(2)}) scale(${(lerp(0.3, 1, p) * cs).toFixed(3)})`,
        );
    });
  }

  const clock = (minutes: number) => {
    const total = (18 * 60 + Math.round(minutes)) % 1440;
    const h = Math.floor(total / 60);
    return `${((h + 11) % 12) + 1}:${String(total % 60).padStart(2, '0')} ${h < 12 ? 'a.m.' : 'p.m.'}`;
  };

  function draw({ t, reduced }: { t: number; reduced: boolean }) {
    const c = cam(t);
    const eve = ramp(t, 4, 4.01) * (1 - ramp(t, 7, 7.45));
    const pre = ramp(t, 7.72, 7.95);
    const day = ramp(t, 7.92, 8.15);
    const cascade = ramp(t, 5.72, 6.6);
    const yourOn = 1 - ramp(t, 6.3, 6.38);
    const othersWarm = t > 5 ? 1 - ramp(t, 5.6, 6.9) : 0;
    const fig = {
      x: lerp(hero.x + hero.w / 2, HX + 109, ease(ramp(t, 6.44, 7.26))),
      on: ramp(t, 6.4, 6.46) * (1 - ramp(t, 7.24, 7.29)),
      walk: ramp(t, 6.44, 6.5) * (1 - ramp(t, 7.2, 7.26)),
    };

    const theme: StoryTheme = day > 0.5 ? 'light' : 'dark';
    if (theme !== lastTheme) {
      lastTheme = theme;
      opts.onTheme(theme);
    }
    scrimOpen.style.opacity = (1 - ramp(t, 1.15, 1.35)).toFixed(3);
    scrimNight.style.opacity = (1 - day).toFixed(3);
    scrimDay.style.opacity = day.toFixed(3);

    // The room shows through your window: clip it to the window's place on screen.
    const k = c.z * S;
    const wl = (mine.x - c.x) * k + W / 2,
      wt = (mine.y - c.y) * k + H / 2;
    const wr = wl + mine.w * k,
      wb = wt + mine.h * k;
    const inRoom = t > 1 && t < 6.1 && wr - wl > 24;
    const covered = inRoom && wl <= 0 && wt <= 0 && wr >= W && wb >= H;
    if (!covered) drawCity(t, c, eve, pre, day, cascade, yourOn, othersWarm, fig);
    if (inRoom) {
      const kz = clamp(Math.log(c.z / 3) / Math.log(ZW / 3));
      const dolly = 1 + 0.04 * ramp(t, 1.95, 3.1) * (1 - ramp(t, 3.25, 4));
      const sc = lerp(1.3, 1, kz) * dolly;
      // The clip applies before the scale, so map the window's screen edges into the room's own frame.
      const lx = (v: number) => W / 2 + (v - W / 2) / sc;
      const ly = (v: number) => H / 2 + (v - H / 2) / sc;
      room.style.visibility = 'visible';
      room.style.opacity = clamp((c.z - 3) / 6).toFixed(3);
      room.style.clipPath = covered
        ? 'none'
        : `inset(${[ly(wt), W - lx(wr), H - ly(wb), lx(wl)].map((v) => `${Math.max(0, v).toFixed(1)}px`).join(' ')})`;
      room.style.transform = `scale(${sc.toFixed(4)})`;
      updateRoom(t);
    } else {
      room.style.visibility = 'hidden';
    }

    // The outcome: typed, sent, and out through the window as a spark.
    const pv = ramp(t, 4.12, 4.25) * (1 - ramp(t, 4.98, 5.1));
    prompt.style.opacity = pv.toFixed(3);
    prompt.style.transform = `translate(-50%,-50%) scale(${lerp(1, 0.55, ramp(t, 4.98, 5.1)).toFixed(3)})`;
    dim.style.opacity = (0.5 * pv).toFixed(3);
    const n = Math.round(opts.outcome.length * (reduced ? 1 : ramp(t, 4.22, 4.85)));
    if (typed.textContent?.length !== n) typed.textContent = opts.outcome.slice(0, n);
    send.dataset.go = String(t > 4.9);
    const sp = ramp(t, 5.02, 5.24);
    if (sp > 0 && sp < 1 && !reduced) {
      spark.style.opacity = Math.sin(sp * Math.PI).toFixed(3);
      spark.style.transform = `translate(${(W / 2).toFixed(1)}px,${lerp(H * 0.4, H / 2 - 260 * S, ease(sp)).toFixed(1)}px) scale(${lerp(1.4, 0.6, sp).toFixed(2)})`;
    } else {
      spark.style.opacity = '0';
    }

    // Morning: the work waits for your approval.
    const ph = ramp(t, 8.05, 8.2) * (1 - ramp(t, 8.52, 8.6));
    phone.style.opacity = ph.toFixed(3);
    phone.style.transform = `translate(-50%,calc(-50% + ${(reduced ? 0 : (1 - ramp(t, 8.05, 8.2)) * 40).toFixed(1)}px))`;
    phone.dataset.approved = String(t >= 8.36);
    status.textContent = clock(piecewise(MINUTES, t));
    status.style.opacity = (1 - ramp(t, 8.6, 8.74)).toFixed(3);
  }

  return { resize, draw };
}
