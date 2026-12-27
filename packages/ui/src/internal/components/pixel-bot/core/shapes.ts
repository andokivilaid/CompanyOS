import {
  PIXEL_BOT_ICON_FRAME_IDS,
  type PixelBotShapeId,
} from './types';

export interface VisorRect200 {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PixelBotShellDef {
  pack: 1 | 2;
  id: PixelBotShapeId;
  num: string;
  name: string;
  screen: VisorRect200;
  draw: (ctx: CanvasRenderingContext2D) => void;
  /** Optional contrasting accessory tint (`null` = match main body color). */
  accColor?: string | null;
  drawAcc?: (ctx: CanvasRenderingContext2D) => void;
}

/** Cross-runtime rounded rectangle path helper (supports contexts without `roundRect`). */
function drawRoundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  if (typeof ctx.roundRect === 'function') {
    ctx.roundRect(x, y, w, h, rad);
  } else {
    ctx.moveTo(x + rad, y);
    ctx.lineTo(x + w - rad, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
    ctx.lineTo(x + w, y + h - rad);
    ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
    ctx.lineTo(x + rad, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
    ctx.lineTo(x, y + rad);
    ctx.quadraticCurveTo(x, y, x + rad, y);
    ctx.closePath();
  }
  ctx.fill();
}

const pathCache = new Map<string, Path2D>();
function cachedPath(d: string): Path2D {
  let p = pathCache.get(d);
  if (!p) {
    p = new Path2D(d);
    pathCache.set(d, p);
  }
  return p;
}

/**
 * All 40 original sculptured pixel silhouettes in canonical 200×200 coordinates:
 * - Pack 1 (`01–20`): playful geometric pods, creatures, badges, and totems
 * - Pack 2 (`21–40`): companions, retro gadgets, cosmic, and woodland shells
 */
export const PIXEL_BOT_SHELLS: readonly PixelBotShellDef[] = [
  // ---- PACK 1 (01–20) ----
  {
    pack: 1,
    id: 'soft-pod',
    num: '01',
    name: 'Soft Pod',
    screen: { x: 42, y: 66, w: 116, h: 70 },
    draw: (c) => drawRoundRect(c, 20, 34, 160, 134, 52),
  },
  {
    pack: 1,
    id: 'studio-pod',
    num: '02',
    name: 'Studio Pod',
    screen: { x: 46, y: 66, w: 108, h: 70 },
    draw: (c) => {
      drawRoundRect(c, 10, 72, 24, 58, 10);
      drawRoundRect(c, 166, 72, 24, 58, 10);
      drawRoundRect(c, 26, 36, 148, 130, 44);
    },
  },
  {
    pack: 1,
    id: 'halo-crown',
    num: '03',
    name: 'Halo Crown',
    screen: { x: 44, y: 80, w: 112, h: 68 },
    draw: (c) => drawRoundRect(c, 24, 56, 152, 118, 42),
    accColor: '#fef08a',
    drawAcc: (c) => {
      c.lineWidth = 10;
      c.beginPath();
      c.ellipse(100, 28, 40, 9, 0, 0, Math.PI * 2);
      c.stroke();
    },
  },
  {
    pack: 1,
    id: 'vinyl-neko',
    num: '04',
    name: 'Pixel Neko',
    screen: { x: 44, y: 80, w: 112, h: 66 },
    draw: (c) => {
      c.fill(
        cachedPath(
          'M 38 78 L 30 30 Q 30 20 44 26 L 76 52 Q 100 46 124 52 L 156 26 Q 170 20 170 30 L 162 78 Q 174 96 174 122 Q 174 168 128 168 L 72 168 Q 26 168 26 122 Q 26 96 38 78 Z',
        ),
      );
    },
  },
  {
    pack: 1,
    id: 'sprout-dome',
    num: '05',
    name: 'Sprout Dome',
    screen: { x: 42, y: 82, w: 116, h: 66 },
    draw: (c) => drawRoundRect(c, 22, 56, 156, 118, 46),
    accColor: '#4ade80',
    drawAcc: (c) => {
      c.fill(cachedPath('M 94 58 Q 94 30 116 20 Q 134 20 128 38 Q 118 48 106 54 L 106 60 Z'));
    },
  },
  {
    pack: 1,
    id: 'fluted-arch',
    num: '06',
    name: 'Arch Dome',
    screen: { x: 46, y: 76, w: 108, h: 70 },
    draw: (c) => {
      c.fill(
        cachedPath(
          'M 24 102 A 76 76 0 0 1 176 102 L 176 154 Q 176 172 158 172 L 42 172 Q 24 172 24 154 Z',
        ),
      );
    },
  },
  {
    pack: 1,
    id: 'faceted-gem',
    num: '07',
    name: 'Octa Gem',
    screen: { x: 46, y: 68, w: 108, h: 66 },
    draw: (c) => {
      c.fill(cachedPath('M 62 22 L 138 22 L 180 64 L 180 136 L 138 178 L 62 178 L 20 136 L 20 64 Z'));
    },
  },
  {
    pack: 1,
    id: 'puffy-pillow',
    num: '08',
    name: 'Pixel Cube',
    screen: { x: 44, y: 66, w: 112, h: 68 },
    draw: (c) => drawRoundRect(c, 22, 24, 156, 152, 34),
  },
  {
    pack: 1,
    id: 'astro-helmet',
    num: '09',
    name: 'Astro Orb',
    screen: { x: 44, y: 64, w: 112, h: 72 },
    draw: (c) => {
      c.beginPath();
      c.arc(100, 100, 80, 0, Math.PI * 2);
      c.fill();
    },
  },
  {
    pack: 1,
    id: 'wavy-toy',
    num: '10',
    name: 'Pixel Ghost',
    screen: { x: 44, y: 62, w: 112, h: 66 },
    draw: (c) => {
      c.fill(
        cachedPath(
          'M 24 98 A 76 72 0 0 1 176 98 L 176 164 L 152 146 L 126 168 L 100 146 L 74 168 L 48 146 L 24 164 Z',
        ),
      );
    },
  },
  {
    pack: 1,
    id: 'jelly-frame',
    num: '11',
    name: 'Pixel Tile',
    screen: { x: 44, y: 66, w: 112, h: 68 },
    draw: (c) => drawRoundRect(c, 20, 24, 160, 152, 22),
  },
  {
    pack: 1,
    id: 'cloud-clover',
    num: '12',
    name: 'Pixel Cloud',
    screen: { x: 48, y: 66, w: 104, h: 66 },
    draw: (c) => {
      c.fill(
        cachedPath(
          'M 100 32 C 122 14, 158 20, 166 48 C 186 64, 186 136, 166 152 C 158 180, 122 186, 100 168 C 78 186, 42 180, 34 152 C 14 136, 14 64, 34 48 C 42 20, 78 14, 100 32 Z',
        ),
      );
    },
  },
  {
    pack: 1,
    id: 'crest-badge',
    num: '13',
    name: 'Pixel Shield',
    screen: { x: 50, y: 62, w: 100, h: 64 },
    draw: (c) => {
      c.fill(
        cachedPath(
          'M 100 20 Q 146 20 174 38 L 174 104 Q 174 154 100 182 Q 26 154 26 104 L 26 38 Q 54 20 100 20 Z',
        ),
      );
    },
  },
  {
    pack: 1,
    id: 'stacked-totem',
    num: '14',
    name: 'Voxel Totem',
    screen: { x: 42, y: 66, w: 116, h: 66 },
    draw: (c) => {
      drawRoundRect(c, 46, 20, 108, 36, 14);
      drawRoundRect(c, 18, 46, 164, 108, 34);
      drawRoundRect(c, 46, 144, 108, 36, 14);
    },
  },
  {
    pack: 1,
    id: 'soft-diamond',
    num: '15',
    name: 'Pixel Gem',
    screen: { x: 52, y: 70, w: 96, h: 60 },
    draw: (c) => {
      c.save();
      c.translate(100, 100);
      c.rotate(Math.PI / 4);
      drawRoundRect(c, -64, -64, 128, 128, 30);
      c.restore();
    },
  },
  {
    pack: 1,
    id: 'aero-capsule',
    num: '16',
    name: 'Wide Pill',
    screen: { x: 34, y: 66, w: 132, h: 66 },
    draw: (c) => drawRoundRect(c, 14, 46, 172, 108, 52),
  },
  {
    pack: 1,
    id: 'bear-vinyl',
    num: '17',
    name: 'Pixel Bear',
    screen: { x: 44, y: 78, w: 112, h: 66 },
    draw: (c) => {
      c.beginPath();
      c.arc(54, 48, 25, 0, Math.PI * 2);
      c.fill();
      c.beginPath();
      c.arc(146, 48, 25, 0, Math.PI * 2);
      c.fill();
      drawRoundRect(c, 26, 48, 148, 122, 46);
    },
  },
  {
    pack: 1,
    id: 'aero-wings',
    num: '18',
    name: 'Pixel Wings',
    screen: { x: 48, y: 66, w: 104, h: 66 },
    draw: (c) => {
      c.fill(
        cachedPath(
          'M 32 64 L 10 50 Q 8 88 26 106 L 26 120 Q 26 164 74 164 L 126 164 Q 174 164 174 120 L 174 106 Q 192 88 190 50 L 168 64 Q 150 40 100 40 Q 50 40 32 64 Z',
        ),
      );
    },
  },
  {
    pack: 1,
    id: 'crown-crest',
    num: '19',
    name: 'Pixel King',
    screen: { x: 44, y: 82, w: 112, h: 64 },
    draw: (c) => {
      c.fill(
        cachedPath(
          'M 28 64 Q 28 32 48 44 L 74 58 L 92 28 Q 100 16 108 28 L 126 58 L 152 44 Q 172 32 172 64 L 172 134 Q 172 168 134 168 L 66 168 Q 28 168 28 134 Z',
        ),
      );
    },
  },
  {
    pack: 1,
    id: 'hex-pill',
    num: '20',
    name: 'Hex Voxel',
    screen: { x: 44, y: 66, w: 112, h: 66 },
    draw: (c) => {
      c.fill(
        cachedPath(
          'M 56 32 L 144 32 Q 158 32 165 44 L 184 88 Q 190 100 184 112 L 165 156 Q 158 168 144 168 L 56 168 Q 42 168 35 156 L 16 112 Q 10 100 16 88 L 35 44 Q 42 32 56 32 Z',
        ),
      );
    },
  },

  // ---- PACK 2 (21–40) ----
  {
    pack: 2,
    id: 'bunny-pod',
    num: '21',
    name: 'Pixel Bunny',
    screen: { x: 46, y: 92, w: 108, h: 62 },
    draw: (c) => {
      c.fill(
        cachedPath(
          'M 52 74 C 46 34, 52 14, 68 14 C 82 14, 86 38, 84 68 Q 100 64 116 68 C 114 38, 118 14, 132 14 C 148 14, 154 34, 148 74 C 166 84, 174 102, 174 126 C 174 162, 148 176, 100 176 C 52 176, 26 162, 26 126 C 26 102, 34 84, 52 74 Z',
        ),
      );
    },
  },
  {
    pack: 2,
    id: 'fox-ears',
    num: '22',
    name: 'Pixel Fox',
    screen: { x: 46, y: 84, w: 108, h: 62 },
    draw: (c) => {
      c.fill(
        cachedPath(
          'M 32 82 L 18 32 Q 16 20 30 26 L 78 54 Q 100 48 122 54 L 170 26 Q 184 20 182 32 L 168 82 C 180 100, 174 134, 152 154 Q 124 176 100 176 Q 76 176 48 154 C 26 134, 20 100, 32 82 Z',
        ),
      );
    },
  },
  {
    pack: 2,
    id: 'dino-crest',
    num: '23',
    name: 'Pixel Dino',
    screen: { x: 44, y: 84, w: 112, h: 64 },
    draw: (c) => {
      c.fill(
        cachedPath(
          'M 36 82 C 30 56, 46 40, 62 54 C 68 32, 86 22, 100 22 C 114 22, 132 32, 138 54 C 154 40, 170 56, 164 82 C 176 96, 178 122, 172 144 C 166 164, 146 174, 100 174 C 54 174, 34 164, 28 144 C 22 122, 24 96, 36 82 Z',
        ),
      );
    },
  },
  {
    pack: 2,
    id: 'owl-tuft',
    num: '24',
    name: 'Pixel Owl',
    screen: { x: 44, y: 74, w: 112, h: 66 },
    draw: (c) => {
      c.fill(
        cachedPath(
          'M 36 42 Q 30 22 50 32 L 76 48 Q 100 58 124 48 L 150 32 Q 170 22 164 42 C 178 68, 178 128, 158 154 Q 134 176 100 176 Q 66 176 42 154 C 22 128, 22 68, 36 42 Z',
        ),
      );
    },
  },
  {
    pack: 2,
    id: 'frog-dome',
    num: '25',
    name: 'Pixel Frog',
    screen: { x: 42, y: 80, w: 116, h: 66 },
    draw: (c) => {
      c.beginPath();
      c.arc(58, 54, 28, 0, Math.PI * 2);
      c.fill();
      c.beginPath();
      c.arc(142, 54, 28, 0, Math.PI * 2);
      c.fill();
      drawRoundRect(c, 22, 56, 156, 118, 46);
    },
  },
  {
    pack: 2,
    id: 'retro-tv',
    num: '26',
    name: 'Pixel CRT',
    screen: { x: 42, y: 78, w: 116, h: 70 },
    draw: (c) => drawRoundRect(c, 20, 56, 160, 118, 30),
    accColor: null,
    drawAcc: (c) => {
      c.lineWidth = 9;
      c.lineCap = 'round';
      c.beginPath();
      c.moveTo(78, 60);
      c.lineTo(50, 22);
      c.moveTo(122, 60);
      c.lineTo(150, 22);
      c.stroke();
      c.beginPath();
      c.arc(50, 22, 10, 0, Math.PI * 2);
      c.arc(150, 22, 10, 0, Math.PI * 2);
      c.fill();
    },
  },
  {
    pack: 2,
    id: 'pocket-egg',
    num: '27',
    name: 'Pixel Egg',
    screen: { x: 48, y: 66, w: 104, h: 64 },
    draw: (c) => {
      c.fill(
        cachedPath(
          'M 100 18 C 142 18, 174 68, 174 118 C 174 158, 144 180, 100 180 C 56 180, 26 158, 26 118 C 26 68, 58 18, 100 18 Z',
        ),
      );
    },
  },
  {
    pack: 2,
    id: 'deep-diver',
    num: '28',
    name: 'Pixel Diver',
    screen: { x: 46, y: 64, w: 108, h: 68 },
    draw: (c) => {
      c.fill(
        cachedPath(
          'M 32 98 A 68 68 0 0 1 168 98 L 168 142 Q 180 148 180 160 Q 180 174 162 174 L 38 174 Q 20 174 20 160 Q 20 148 32 142 Z',
        ),
      );
    },
  },
  {
    pack: 2,
    id: 'cozy-beanie',
    num: '29',
    name: 'Pixel Beanie',
    screen: { x: 44, y: 86, w: 112, h: 64 },
    draw: (c) => {
      c.beginPath();
      c.arc(100, 28, 18, 0, Math.PI * 2);
      c.fill();
      c.fill(
        cachedPath(
          'M 26 114 C 26 68, 54 42, 100 42 C 146 42, 174 68, 174 114 L 174 134 C 174 162, 152 174, 100 174 C 48 174, 26 162, 26 134 Z',
        ),
      );
    },
  },
  {
    pack: 2,
    id: 'boombox-pod',
    num: '30',
    name: 'Pixel Radio',
    screen: { x: 38, y: 86, w: 124, h: 64 },
    draw: (c) => drawRoundRect(c, 16, 66, 168, 106, 30),
    accColor: null,
    drawAcc: (c) => {
      c.lineWidth = 17;
      c.lineCap = 'round';
      c.stroke(cachedPath('M 54 74 L 54 44 Q 54 24 76 24 L 124 24 Q 146 24 146 44 L 146 74'));
    },
  },
  {
    pack: 2,
    id: 'saturn-orb',
    num: '31',
    name: 'Pixel Saturn',
    screen: { x: 50, y: 70, w: 100, h: 60 },
    draw: (c) => {
      c.beginPath();
      c.arc(100, 100, 66, 0, Math.PI * 2);
      c.fill();
    },
    accColor: '#e9d5ff',
    drawAcc: (c) => {
      c.save();
      c.translate(100, 100);
      c.rotate(-0.36);
      c.lineWidth = 14;
      c.beginPath();
      c.ellipse(0, 0, 88, 20, 0, 0, Math.PI * 2);
      c.stroke();
      c.restore();
    },
  },
  {
    pack: 2,
    id: 'crescent-moon',
    num: '32',
    name: 'Pixel Moon',
    screen: { x: 56, y: 68, w: 100, h: 62 },
    draw: (c) => {
      c.beginPath();
      c.arc(108, 100, 62, 0, Math.PI * 2);
      c.fill();
    },
    accColor: '#fde68a',
    drawAcc: (c) => {
      c.fill(cachedPath('M 118 14 A 86 86 0 1 0 118 186 A 64 72 0 1 1 118 14 Z'));
    },
  },
  {
    pack: 2,
    id: 'samurai-crest',
    num: '33',
    name: 'Pixel Kabuto',
    screen: { x: 44, y: 86, w: 112, h: 62 },
    draw: (c) => {
      c.fill(
        cachedPath(
          'M 28 112 C 28 66, 58 48, 100 48 C 142 48, 172 66, 172 112 L 178 148 Q 178 168 154 168 L 46 168 Q 22 168 22 148 Z',
        ),
      );
    },
    accColor: '#fbbf24',
    drawAcc: (c) => {
      c.fill(
        cachedPath(
          'M 100 58 C 80 48, 58 32, 42 14 C 66 24, 84 36, 100 40 C 116 36, 134 24, 158 14 C 142 32, 120 48, 100 58 Z',
        ),
      );
    },
  },
  {
    pack: 2,
    id: 'star-plush',
    num: '34',
    name: 'Pixel Star',
    screen: { x: 52, y: 74, w: 96, h: 58 },
    draw: (c) => {
      c.fill(
        cachedPath(
          'M 100 14 C 110 14, 118 46, 128 54 C 140 62, 176 58, 182 70 C 188 82, 160 104, 158 116 C 156 128, 172 162, 162 172 C 152 182, 118 162, 100 162 C 82 162, 48 182, 38 172 C 28 162, 44 128, 42 116 C 40 104, 12 82, 18 70 C 24 58, 60 62, 72 54 C 82 46, 90 14, 100 14 Z',
        ),
      );
    },
  },
  {
    pack: 2,
    id: 'mecha-visor',
    num: '35',
    name: 'Pixel Mecha',
    screen: { x: 42, y: 68, w: 116, h: 62 },
    draw: (c) => {
      c.fill(
        cachedPath(
          'M 52 28 L 148 28 Q 174 32 178 66 L 178 106 Q 178 136 152 154 L 118 174 Q 100 182 82 174 L 48 154 Q 22 136 22 106 L 22 66 Q 26 32 52 28 Z',
        ),
      );
    },
  },
  {
    pack: 2,
    id: 'wave-lantern',
    num: '36',
    name: 'Pixel Lantern',
    screen: { x: 46, y: 66, w: 108, h: 66 },
    draw: (c) => {
      c.fill(
        cachedPath(
          'M 56 26 Q 100 18 144 26 C 170 32, 178 52, 172 72 C 182 90, 182 110, 172 128 C 178 148, 170 168, 144 174 Q 100 182 56 174 C 30 168, 22 148, 28 128 C 18 110, 18 90, 28 72 C 22 52, 30 32, 56 26 Z',
        ),
      );
    },
  },
  {
    pack: 2,
    id: 'lotus-bloom',
    num: '37',
    name: 'Pixel Lotus',
    screen: { x: 46, y: 78, w: 108, h: 62 },
    draw: (c) => {
      c.fill(
        cachedPath(
          'M 100 22 C 122 22, 134 44, 136 60 C 158 46, 182 62, 176 92 C 182 128, 162 170, 100 172 C 38 170, 18 128, 24 92 C 18 62, 42 46, 64 60 C 66 44, 78 22, 100 22 Z',
        ),
      );
    },
  },
  {
    pack: 2,
    id: 'acorn-cap',
    num: '38',
    name: 'Pixel Acorn',
    screen: { x: 46, y: 82, w: 108, h: 64 },
    draw: (c) => {
      c.fill(
        cachedPath(
          'M 94 34 Q 94 18 106 18 Q 112 20 108 34 C 150 38, 178 60, 178 86 Q 178 96 168 98 C 166 144, 142 174, 100 178 C 58 174, 34 144, 32 98 Q 22 96 22 86 C 22 60, 50 38, 94 34 Z',
        ),
      );
    },
  },
  {
    pack: 2,
    id: 'ribbon-bow',
    num: '39',
    name: 'Pixel Bow',
    screen: { x: 44, y: 78, w: 112, h: 66 },
    draw: (c) => drawRoundRect(c, 24, 54, 152, 118, 44),
    accColor: '#f472b6',
    drawAcc: (c) => {
      c.fill(
        cachedPath(
          'M 100 48 C 82 24, 50 20, 48 40 C 46 58, 78 64, 100 50 C 122 64, 154 58, 152 40 C 150 20, 118 24, 100 48 Z',
        ),
      );
    },
  },
  {
    pack: 2,
    id: 'twin-antenna',
    num: '40',
    name: 'Pixel Synth',
    screen: { x: 42, y: 78, w: 116, h: 66 },
    draw: (c) => drawRoundRect(c, 20, 56, 160, 116, 46),
    accColor: null,
    drawAcc: (c) => {
      c.lineWidth = 10;
      c.lineCap = 'round';
      c.stroke(cachedPath('M 68 62 Q 58 38 44 26 M 132 62 Q 142 38 156 26'));
      c.beginPath();
      c.arc(44, 26, 11, 0, Math.PI * 2);
      c.arc(156, 26, 11, 0, Math.PI * 2);
      c.fill();
    },
  },
];

export const PIXEL_BOT_SHELL_BY_ID: ReadonlyMap<PixelBotShapeId, PixelBotShellDef> = new Map(
  PIXEL_BOT_SHELLS.map((shell) => [shell.id, shell]),
);

export const PIXEL_BOT_ICON_FRAME_SHELLS: readonly PixelBotShellDef[] = PIXEL_BOT_ICON_FRAME_IDS.map(
  (id) => PIXEL_BOT_SHELL_BY_ID.get(id) ?? PIXEL_BOT_SHELLS[0]!,
);

export function getPixelBotShell(id: PixelBotShapeId | string | undefined): PixelBotShellDef {
  if (id && PIXEL_BOT_SHELL_BY_ID.has(id as PixelBotShapeId)) {
    return PIXEL_BOT_SHELL_BY_ID.get(id as PixelBotShapeId)!;
  }
  return PIXEL_BOT_SHELLS[0]!;
}
