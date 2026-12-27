/**
 * Art module for the "go home" story: the office seen over your own shoulder,
 * late at night. A static SVG; `go-home-scene.ts` moves its parts (clock
 * hands, task cards, the slump, the sky in the window) through the
 * `data-part` hooks. Raw colors live here by design (graphic-elements.md).
 */
import { memo } from 'react';

/** Where each task card lands, in the room's 1600 × 900 frame: x, y, tilt in degrees. */
export const CARD_LAYOUT: readonly [number, number, number][] = [
  [560, 150, -4],
  [820, 118, 3],
  [1082, 160, -2],
  [430, 252, 5],
  [694, 236, -3],
  [952, 252, 2],
  [1192, 272, -5],
  [560, 342, 3],
  [822, 316, -2],
  [1080, 352, 4],
  [420, 432, -3],
  [640, 432, 2],
  [1202, 444, -2],
  [900, 190, -6],
];

/**
 * The same cards on a narrow screen, where the room shows only its middle
 * ~400 units: two staggered columns, and the last two land on top of the
 * pile. The scene draws them at 0.9 scale.
 */
export const CARD_LAYOUT_NARROW: readonly [number, number, number][] = [
  [714, 120, -4],
  [886, 140, 3],
  [708, 186, 2],
  [892, 206, -3],
  [716, 252, -2],
  [884, 272, 4],
  [710, 318, 3],
  [890, 338, -2],
  [714, 384, -3],
  [886, 404, 2],
  [708, 450, 3],
  [892, 470, -2],
  [790, 300, -7],
  [812, 222, 6],
];

/** One seeded draw, so the server and the browser render the same skyline. */
function roomArt() {
  let seed = 23;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const lerp = (a: number, b: number, k: number) => a + (b - a) * k;
  const towers: { x: number; y: number; w: number; h: number }[] = [];
  const litNight: { x: number; y: number }[] = [];
  const litDusk: { x: number; y: number }[] = [];
  for (let x = 300; x < 1300;) {
    const w = lerp(50, 120, rnd());
    const h = lerp(70, 230, rnd());
    const top = 570 - h;
    towers.push({ x, y: top, w, h });
    for (let yy = top + 10; yy < 556; yy += 16) {
      for (let xx = x + 8; xx < x + w - 10; xx += 14) {
        const v = rnd();
        if (v < 0.05) litNight.push({ x: xx, y: yy });
        if (v < 0.32) litDusk.push({ x: xx, y: yy });
      }
    }
    x += w + 4;
  }
  const screenRows = Array.from({ length: 10 }, (_, r) => ({
    y: 372 + r * 16,
    w: lerp(110, 250, rnd()),
  }));
  return { towers, litNight, litDusk, screenRows };
}

const ART = roomArt();
/** The clock face's 12 ticks, rounded: Math.sin differs in the last digit between the server and the browser. */
const TICKS = Array.from({ length: 12 }, (_, i) => {
  const a = (i * Math.PI) / 6;
  const at = (r: number) =>
    [Math.sin(a) * r, -Math.cos(a) * r].map((v) => Math.round(v * 100) / 100);
  const [x1, y1] = at(62);
  const [x2, y2] = at(68);
  return { key: i, x1, y1, x2, y2 };
});

export const GoHomeRoom = memo(function GoHomeRoom({
  cards,
}: {
  cards: readonly { label: string; late?: boolean }[];
}) {
  return (
    <svg
      viewBox="0 0 1600 900"
      preserveAspectRatio="xMidYMid slice"
      className="absolute inset-0 size-full"
    >
      <defs>
        <linearGradient id="go-home-sky" x1="0" y1="0" x2="0" y2="1">
          <stop data-part="sky-top" offset="0" stopColor="#050608" />
          <stop data-part="sky-bottom" offset="1" stopColor="#12161c" />
        </linearGradient>
        <linearGradient id="go-home-wall" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#0b0c0f" />
          <stop offset="1" stopColor="#131519" />
        </linearGradient>
        <radialGradient id="go-home-glow">
          <stop offset="0" stopColor="#cfe0f5" stopOpacity=".2" />
          <stop offset="1" stopColor="#cfe0f5" stopOpacity="0" />
        </radialGradient>
        <linearGradient id="go-home-cone" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#f6eedc" stopOpacity=".32" />
          <stop offset="1" stopColor="#f6eedc" stopOpacity="0" />
        </linearGradient>
      </defs>
      <rect width="1600" height="900" fill="url(#go-home-wall)" />
      <rect x="300" y="70" width="1000" height="500" fill="url(#go-home-sky)" />
      <g fill="#0a0c10">
        {ART.towers.map((b) => (
          <rect key={`${b.x}`} x={b.x} y={b.y} width={b.w} height={b.h} />
        ))}
      </g>
      <g data-part="lit-night" fill="#f6eedc" opacity=".75">
        {ART.litNight.map((w) => (
          <rect key={`${w.x}-${w.y}`} x={w.x} y={w.y} width="5" height="7" />
        ))}
      </g>
      <g data-part="lit-dusk" fill="#f6eedc" opacity="0">
        {ART.litDusk.map((w) => (
          <rect key={`${w.x}-${w.y}`} x={w.x} y={w.y} width="5" height="7" />
        ))}
      </g>
      <g fill="none" stroke="#1c1f25" strokeWidth="14">
        <rect x="300" y="70" width="1000" height="500" />
        <path d="M633 70V570M967 70V570" />
      </g>
      <rect x="280" y="566" width="1040" height="16" fill="#1c1f25" />
      <ellipse cx="900" cy="440" rx="440" ry="280" fill="url(#go-home-glow)" />

      <g transform="translate(1440 250)">
        <circle r="76" fill="#0f1114" stroke="#2a2e35" strokeWidth="5" />
        <g stroke="#4a4f57" strokeWidth="4" strokeLinecap="round">
          {TICKS.map(({ key, ...end }) => (
            <line key={key} {...end} />
          ))}
        </g>
        <line
          data-part="hour-hand"
          y2="-38"
          stroke="#d9d9d9"
          strokeWidth="7"
          strokeLinecap="round"
        />
        <line
          data-part="minute-hand"
          y2="-58"
          stroke="#d9d9d9"
          strokeWidth="4"
          strokeLinecap="round"
        />
        <circle r="6" fill="#d9d9d9" />
      </g>

      <rect x="0" y="610" width="1600" height="290" fill="#0f1114" />
      <rect x="0" y="604" width="1600" height="7" fill="#1f2329" />
      <polygon points="1196,512 1048,606 1350,606" fill="url(#go-home-cone)" />
      <ellipse cx="1220" cy="604" rx="44" ry="7" fill="#1a1d22" />
      <path
        d="M1220 600 L1250 520 L1206 486"
        fill="none"
        stroke="#1a1d22"
        strokeWidth="8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path d="M1176 470 L1236 492 L1214 526 Z" fill="#23272d" />

      <rect x="884" y="540" width="32" height="68" fill="#09090a" />
      <rect x="836" y="600" width="128" height="8" rx="3" fill="#09090a" />
      <rect x="740" y="338" width="320" height="212" rx="10" fill="#09090a" />
      <rect x="752" y="350" width="296" height="188" rx="4" fill="#dfe6ef" />
      <g fill="#b4bfcc">
        {ART.screenRows.map((r) => (
          <rect key={r.y} x="772" y={r.y} width={r.w} height="6" rx="3" />
        ))}
      </g>

      <g transform="translate(1092 556)">
        <path d="M34 12 h8 a10 10 0 0 1 0 22 h-8" fill="none" stroke="#1f2329" strokeWidth="6" />
        <rect width="36" height="48" rx="6" fill="#1f2329" />
        <g
          data-part="steam"
          fill="none"
          stroke="#8b929b"
          strokeWidth="3"
          strokeLinecap="round"
          opacity=".7"
        >
          <path d="M10 -6 q-6 -10 0 -20 q6 -10 0 -20" />
          <path d="M24 -8 q-6 -10 0 -20 q6 -10 0 -20" />
        </g>
      </g>

      <g>
        {cards.map((card) => (
          <g key={card.label} data-part="card" opacity="0">
            <rect
              x="-112"
              y="-29"
              width="224"
              height="58"
              rx="12"
              fill="#17191d"
              stroke="#2c2c2c"
              strokeWidth="2"
            />
            <circle cx="-88" cy="0" r="5" fill={card.late ? '#f14b4c' : '#5c6168'} />
            <text
              x="-72"
              y="7"
              fontSize="19"
              fill="#e9e9e9"
              style={{ fontFamily: 'inherit', fontWeight: 500 }}
            >
              {card.label}
            </text>
          </g>
        ))}
      </g>

      <g data-part="me">
        <path
          d="M370 900 C380 792 462 740 560 732 L684 732 C786 742 852 792 866 900 Z"
          fill="#040405"
        />
        <rect x="590" y="690" width="62" height="56" fill="#040405" />
        <g data-part="head">
          <circle cx="622" cy="652" r="66" fill="#040405" />
          <path
            d="M668 606 A66 66 0 0 1 684 690"
            fill="none"
            stroke="#cfe0f5"
            strokeOpacity=".35"
            strokeWidth="3"
            strokeLinecap="round"
          />
        </g>
        <path
          d="M700 735 C780 746 842 790 856 860"
          fill="none"
          stroke="#cfe0f5"
          strokeOpacity=".22"
          strokeWidth="3"
          strokeLinecap="round"
        />
      </g>
    </svg>
  );
});
