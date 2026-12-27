/**
 * Layer 4 — Live crisp square-pixel LED display (eyes, working animations,
 * waiting pulse, archived rest, and customizable Icon Mode).
 *
 * Key invariants & performance properties:
 *   1. Twin-eye dark center bridge: left/right eye centers (`0.27` / `0.73`) and
 *      half-width (`<= 0.145`) guarantee a dark gap (`v === 0`) between eyes at
 *      every supported grid size (`20..36`).
 *   2. Frame dirty-key skip: idle bots only blink ~4.5% of the time; non-changing
 *      idle frames return the exact same key and skip Canvas work entirely.
 *   3. Batched fill passes: off-grid, glow halo, LED body, and bright core each
 *      set `fillStyle` once per pass rather than per cell.
 *   4. Customizable Icon Mode: rasterizes both built-in 24×24 stroke paths AND
 *      any Kortix Phosphor `256×256` solid filled SVG path (from `glyphPathData`)
 *      with bounded LRU caching.
 */

import { drawPixelGlint, isVisorCell, type VisorCells } from './sculptor';
import {
  PIXEL_BOT_BUILTIN_ICON_MAP,
  resolveLedPalette,
  type PixelBotDisplayMode,
  type PixelBotEyeStyle,
  type PixelBotFinish,
  type PixelBotStatus,
  type PixelBotWorkStyle,
} from './types';

export interface DisplayGridBounds {
  ox: number;
  oy: number;
  cols: number;
  rows: number;
}

export interface ComputeIntensitiesInput {
  cols: number;
  rows: number;
  timeSec: number;
  blinkOffset: number;
  status: PixelBotStatus;
  displayMode: PixelBotDisplayMode;
  eyeStyle: PixelBotEyeStyle;
  workStyle: PixelBotWorkStyle;
  gazeX: number;
  gazeY: number;
  forceHappy?: boolean;
  /** Pre-rasterized `cols × rows` normalized [0..1] alpha grid for Icon Mode. */
  iconGrid?: Float32Array | null;
  /** Optional reusable output buffer of length `>= cols * rows`. */
  out?: Float32Array;
}

export interface DrawPixelDisplayOptions {
  visor: VisorCells;
  gridSize: number;
  bodyColor: string;
  ledColor: string;
  finish: PixelBotFinish;
  status: PixelBotStatus;
  displayMode: PixelBotDisplayMode;
  eyeStyle: PixelBotEyeStyle;
  workStyle: PixelBotWorkStyle;
  iconName: string;
  /** Optional `256×256` solid filled SVG path from `@kortix/ui` `glyphPathData(iconName)`. */
  iconPath256?: string | null;
  /** Optional custom `24×24` stroke SVG path. */
  customIconPath24?: string | null;
  timeSec: number;
  blinkOffset: number;
  gazeX: number;
  gazeY: number;
  forceHappy?: boolean;
  /** Draw Layer 5 stepped glass glint directly on top of Layer 4 (2-canvas mode). */
  includeGlint?: boolean;
}

const ICON_CACHE_MAX = 128;
const iconGridCache = new Map<string, Float32Array>();
let iconScratchCanvas: HTMLCanvasElement | null = null;
let sharedIntensityBuf = new Float32Array(36 * 36);

function lruGet<K, V>(map: Map<K, V>, key: K): V | undefined {
  const val = map.get(key);
  if (val !== undefined) {
    map.delete(key);
    map.set(key, val);
  }
  return val;
}

function lruSet<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  if (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

/** Inner LED matrix dimensions inside the visor pocket (1-cell inset when space permits). */
export function getVisorMatrixBounds(visor: VisorCells): DisplayGridBounds {
  const padX = visor.w >= 12 ? 1 : 0;
  const padY = visor.h >= 8 ? 1 : 0;
  return {
    ox: visor.x + padX,
    oy: visor.y + padY,
    cols: Math.max(6, visor.w - padX * 2),
    rows: Math.max(4, visor.h - padY * 2),
  };
}

/**
 * Rasterize either a Kortix `256×256` filled Phosphor path or a `24×24` stroke
 * icon path into a cached `cols × rows` normalized [0..1] grid.
 */
export function getIconPixelGrid(
  iconName: string,
  cols: number,
  rows: number,
  iconPath256?: string | null,
  customIconPath24?: string | null,
): Float32Array | null {
  if (typeof document === 'undefined' || typeof Path2D === 'undefined') return null;

  const isFilled256 = typeof iconPath256 === 'string' && iconPath256.length > 0;
  const strokePath24 =
    customIconPath24 || PIXEL_BOT_BUILTIN_ICON_MAP.get(iconName.toLowerCase()) || PIXEL_BOT_BUILTIN_ICON_MAP.get('code')!;
  const cacheKey = isFilled256
    ? `p256:${iconName}:${cols}x${rows}`
    : `s24:${customIconPath24 ? `custom:${customIconPath24}` : iconName.toLowerCase()}:${cols}x${rows}`;

  const cached = lruGet(iconGridCache, cacheKey);
  if (cached) return cached;

  if (!iconScratchCanvas) iconScratchCanvas = document.createElement('canvas');
  iconScratchCanvas.width = cols;
  iconScratchCanvas.height = rows;
  const octx = iconScratchCanvas.getContext('2d', { willReadFrequently: true });
  if (!octx) return null;

  octx.clearRect(0, 0, cols, rows);
  octx.save();

  if (isFilled256) {
    const s = Math.min(cols, rows) * 0.92;
    octx.translate((cols - s) / 2, (rows - s) / 2);
    octx.scale(s / 256, s / 256);
    octx.fillStyle = '#ffffff';
    octx.fill(new Path2D(iconPath256));
  } else {
    const s = Math.min(cols, rows) * 0.88;
    octx.translate((cols - s) / 2, (rows - s) / 2);
    octx.scale(s / 24, s / 24);
    octx.strokeStyle = '#ffffff';
    octx.lineWidth = 3.0;
    octx.lineCap = 'square';
    octx.lineJoin = 'miter';
    octx.stroke(new Path2D(strokePath24));
  }
  octx.restore();

  const rgba = octx.getImageData(0, 0, cols, rows).data;
  const arr = new Float32Array(cols * rows);
  for (let i = 0; i < cols * rows; i++) arr[i] = rgba[i * 4 + 3]! / 255;

  lruSet(iconGridCache, cacheKey, arr, ICON_CACHE_MAX);
  return arr;
}

/** Blink factor [0..1] for the 4.0-second natural blink cadence (`3.82s..4.00s` blink). */
export function computeBlinkFactor(timeSec: number, blinkOffset: number): number {
  const cycle = ((timeSec + blinkOffset) % 4.0 + 4.0) % 4.0;
  if (cycle > 3.82) {
    return Math.abs(Math.cos(((cycle - 3.82) / 0.18) * Math.PI));
  }
  return 1;
}

/**
 * Compute a lightweight state signature for the current display frame.
 * When two consecutive frames produce the same key (true for ~95% of idle
 * non-blinking frames), the renderer skips the Canvas redraw completely.
 */
export function computeDisplayFrameKey(input: {
  cols: number;
  rows: number;
  timeSec: number;
  blinkOffset: number;
  status: PixelBotStatus;
  displayMode: PixelBotDisplayMode;
  eyeStyle: PixelBotEyeStyle;
  workStyle: PixelBotWorkStyle;
  gazeX: number;
  gazeY: number;
  forceHappy?: boolean;
  iconKey?: string;
}): string {
  const { status, displayMode, eyeStyle, workStyle, timeSec, blinkOffset, gazeX, gazeY, forceHappy, iconKey } = input;
  if (status === 'archived') return 'archived';

  const gxStep = Math.round(gazeX * 1.4);
  const gyStep = Math.round(gazeY * 1.0);

  if (status === 'working') {
    // 30 discrete visual buckets/sec keep working animations fluid without redundant overdraw
    const tick = Math.floor(timeSec * 30);
    return `w:${workStyle}:${tick}`;
  }
  if (status === 'waiting') {
    const tick = Math.floor(timeSec * 16);
    return `wait:${displayMode}:${eyeStyle}:${iconKey ?? ''}:${tick}:${gxStep}:${gyStep}`;
  }
  if (displayMode === 'icon') {
    // Gentle 12Hz shimmer quantization is visually smooth and ultra-cheap
    const tick = Math.floor(timeSec * 12);
    return `icon:${iconKey ?? ''}:${tick}`;
  }

  const activeEye = forceHappy ? 'happy' : eyeStyle;
  if (activeEye === 'happy') {
    const bobTick = Math.floor(timeSec * 15);
    return `happy:${bobTick}:${gxStep}:${gyStep}`;
  }

  const blink = computeBlinkFactor(timeSec, blinkOffset);
  const blinkBucket = blink >= 0.999 ? 100 : Math.round(blink * 24);
  if (activeEye === 'wink') {
    const cycle = ((timeSec + blinkOffset) % 4.0 + 4.0) % 4.0;
    const blinkIdx = Math.floor((timeSec + blinkOffset) / 4.0);
    const winking = blinkIdx % 2 === 0 && cycle > 2.3 && cycle < 3.4 ? 1 : 0;
    return `wink:${winking}:${blinkBucket}:${gxStep}:${gyStep}`;
  }

  // Idle steady eyes: identical key for 3.82s out of every 4.00s (~95.5% skip rate!)
  return `e:${activeEye}:${blinkBucket}:${gxStep}:${gyStep}`;
}

/**
 * Pure, zero-DOM computation of Layer 4 pixel intensities (`0..1`) across `rows × cols`.
 * Exported directly so unit tests verify eye separation, blink, working modes, and icon grids.
 */
export function computeDisplayIntensities(input: ComputeIntensitiesInput): Float32Array {
  const {
    cols,
    rows,
    timeSec,
    blinkOffset,
    status,
    displayMode,
    eyeStyle,
    workStyle,
    gazeX,
    gazeY,
    forceHappy = false,
    iconGrid = null,
  } = input;

  const total = cols * rows;
  const out = input.out && input.out.length >= total ? input.out : new Float32Array(total);
  out.fill(0, 0, total);

  if (status === 'archived') {
    // Calm dim horizontal sleep slit — zero animation
    const midY = Math.floor(rows / 2);
    for (let c = 1; c < cols - 1; c++) {
      if (c === Math.floor(cols / 2)) continue;
      out[midY * cols + c] = 0.42;
    }
    return out;
  }

  const cycle = ((timeSec + blinkOffset) % 4.0 + 4.0) % 4.0;
  const blinkIdx = Math.floor((timeSec + blinkOffset) / 4.0);
  const blink = computeBlinkFactor(timeSec, blinkOffset);
  const waitPulse = status === 'waiting' ? 0.68 + 0.32 * (0.5 + 0.5 * Math.sin(timeSec * 4.4)) : 1;

  const activeEye: PixelBotEyeStyle = forceHappy ? 'happy' : eyeStyle;
  const gx = Math.round(gazeX * 1.4) / cols;
  const gy = Math.round(gazeY * 1.0) / rows;
  const isWink = activeEye === 'wink' && blinkIdx % 2 === 0 && cycle > 2.3 && cycle < 3.4;

  for (let r = 0; r < rows; r++) {
    const ny = (r + 0.5) / rows;
    const rowOff = r * cols;
    for (let c = 0; c < cols; c++) {
      const nx = (c + 0.5) / cols;
      let v = 0;

      if (status === 'working') {
        if (workStyle === 'scan') {
          const barY = 0.5 + Math.sin(timeSec * 3.2 + blinkOffset * 0.4) * 0.34;
          const d = Math.abs(ny - barY);
          v = d < 0.16 ? 1 - d * 2.5 : 0;
        } else if (workStyle === 'wave') {
          const amp = 0.18 + 0.34 * (0.5 + 0.5 * Math.sin(timeSec * 5.8 + c * 0.7 + blinkOffset));
          v = Math.abs(ny - 0.5) < amp ? 0.95 : 0;
        } else if (workStyle === 'bounce') {
          for (let i = 0; i < 3; i++) {
            const bx = 0.22 + i * 0.28;
            const by = 0.5 + Math.sin(timeSec * 5.2 - i * 1.1 + blinkOffset) * 0.20;
            if (Math.abs(nx - bx) < 0.11 && Math.abs(ny - by) < 0.18) {
              v = 1;
              break;
            }
          }
        } else {
          const sweepX = (((timeSec * 0.9 + blinkOffset * 0.2) % 1.3) + 1.3) % 1.3 - 0.15;
          const trail = sweepX - nx;
          if (trail >= 0 && trail < 0.36 && ny > 0.12 && ny < 0.88) v = 1 - trail / 0.36;
        }
      } else if (displayMode === 'icon' && iconGrid) {
        const base = iconGrid[rowOff + c] ?? 0;
        const shimmer = 0.86 + 0.14 * Math.sin(timeSec * 2.8 - (nx + ny) * 4.5);
        v = base > 0.22 ? Math.min(1, base * 1.2 * shimmer) : 0;
      } else if (activeEye === 'blocks') {
        const ew = 0.145;
        const eh = 0.34 * Math.max(0.14, blink);
        const inL = Math.abs(nx - (0.27 + gx)) < ew && Math.abs(ny - (0.50 + gy)) < eh;
        const inR = Math.abs(nx - (0.73 + gx)) < ew && Math.abs(ny - (0.50 + gy)) < eh;
        v = inL || inR ? 1 : 0;
      } else if (activeEye === 'ovals') {
        const ew = 0.145;
        const eh = 0.38 * Math.max(0.12, blink);
        const ld = Math.hypot((nx - (0.27 + gx)) / ew, (ny - (0.50 + gy)) / eh);
        const rd = Math.hypot((nx - (0.73 + gx)) / ew, (ny - (0.50 + gy)) / eh);
        const md = Math.min(ld, rd);
        v = md < 1.05 ? Math.min(1, 1.3 - md * 0.6) : 0;
      } else if (activeEye === 'wink') {
        const ew = 0.14;
        const eh = 0.36 * Math.max(0.14, blink);
        const inL = Math.abs(nx - (0.27 + gx)) < ew && Math.abs(ny - (0.50 + gy)) < eh;
        let inR = false;
        if (isWink) {
          const ay = 0.44 + gy + Math.pow((nx - (0.73 + gx)) * 4.4, 2);
          inR = Math.abs(nx - (0.73 + gx)) < 0.15 && Math.abs(ny - ay) < 0.13;
        } else {
          inR = Math.abs(nx - (0.73 + gx)) < ew && Math.abs(ny - (0.50 + gy)) < eh;
        }
        v = inL || inR ? 1 : 0;
      } else if (activeEye === 'happy') {
        const bob = Math.sin(timeSec * 3.0 + blinkOffset) * 0.04;
        const ly = 0.40 + gy + bob + Math.pow((nx - (0.27 + gx)) * 4.5, 2);
        const ry = 0.40 + gy + bob + Math.pow((nx - (0.73 + gx)) * 4.5, 2);
        const inL = Math.abs(nx - (0.27 + gx)) < 0.15 && Math.abs(ny - ly) < 0.14;
        const inR = Math.abs(nx - (0.73 + gx)) < 0.15 && Math.abs(ny - ry) < 0.14;
        v = inL || inR ? 1 : 0;
      } else if (activeEye === 'hearts') {
        const evalH = (cx: number) => {
          const x = (nx - (cx + gx)) / 0.14;
          const y = -(ny - (0.52 + gy)) / 0.23;
          return Math.pow(x * x + y * y - 1, 3) - x * x * y * y * y < 0.06;
        };
        v = evalH(0.27) || evalH(0.73) ? 1 : 0;
      } else if (activeEye === 'cat') {
        const ew = 0.095;
        const eh = 0.38 * Math.max(0.14, blink);
        const inL = Math.abs(nx - (0.28 + gx)) < ew && Math.abs(ny - (0.50 + gy)) < eh;
        const inR = Math.abs(nx - (0.72 + gx)) < ew && Math.abs(ny - (0.50 + gy)) < eh;
        v = inL || inR ? 1 : 0;
      } else if (activeEye === 'visor') {
        const eh = 0.16 * Math.max(0.22, blink);
        v = Math.abs(nx - (0.50 + gx)) < 0.38 && Math.abs(ny - (0.50 + gy)) < eh ? 1 : 0;
      } else {
        // chill
        const ew = 0.145;
        const eh = 0.34 * Math.max(0.14, blink);
        const inL = Math.abs(nx - (0.27 + gx)) < ew && Math.abs(ny - (0.54 + gy)) < eh && ny >= 0.44 + gy;
        const inR = Math.abs(nx - (0.73 + gx)) < ew && Math.abs(ny - (0.54 + gy)) < eh && ny >= 0.44 + gy;
        v = inL || inR ? 1 : 0;
      }

      out[rowOff + c] = v > 0 ? v * waitPulse : 0;
    }
  }

  return out;
}

/** Paint Layer 4 (live LED display) and optionally Layer 5 (glass glint) onto `ctx`. */
export function drawPixelDisplay(ctx: CanvasRenderingContext2D, opts: DrawPixelDisplayOptions): void {
  const { visor, gridSize: N } = opts;
  const W = ctx.canvas.width;
  const cell = W / N;

  ctx.imageSmoothingEnabled = false;
  ctx.clearRect(0, 0, W, W);

  const led = resolveLedPalette(opts.ledColor, opts.bodyColor);
  const baseBounds = getVisorMatrixBounds(visor);
  // Icon Mode uses a 2× finer square-pixel LED sub-grid inside the visor when
  // canvas size permits (W >= 48) so intricate Phosphor cutouts (Terminal `>_`,
  // ShieldCheck `✓`, Rocket fins, Brain folds) read with crisp pixel clarity.
  const iconSubDiv = opts.status !== 'working' && opts.displayMode === 'icon' && W >= 48 ? 2 : 1;
  const cols = baseBounds.cols * iconSubDiv;
  const rows = baseBounds.rows * iconSubDiv;
  const total = cols * rows;
  if (sharedIntensityBuf.length < total) {
    sharedIntensityBuf = new Float32Array(total);
  }

  const iconGrid =
    opts.status !== 'working' && opts.displayMode === 'icon'
      ? getIconPixelGrid(opts.iconName, cols, rows, opts.iconPath256, opts.customIconPath24)
      : null;

  const intensities = computeDisplayIntensities({
    cols,
    rows,
    timeSec: opts.timeSec,
    blinkOffset: opts.blinkOffset,
    status: opts.status,
    displayMode: opts.displayMode,
    eyeStyle: opts.eyeStyle,
    workStyle: opts.workStyle,
    gazeX: opts.gazeX,
    gazeY: opts.gazeY,
    forceHappy: opts.forceHappy,
    iconGrid,
    out: sharedIntensityBuf,
  });

  // Precompute integer cell coordinates across X & Y on the logical sub-grid (`N * iconSubDiv`)
  const subN = N * iconSubDiv;
  const subCell = W / subN;
  const ox = baseBounds.ox * iconSubDiv;
  const oy = baseBounds.oy * iconSubDiv;
  const xs = new Int32Array(subN + 1);
  for (let k = 0; k <= subN; k++) xs[k] = Math.round(k * subCell);

  // Subtle ambient phosphor glow inside visor (skip on archived / tiny canvases <= 44px)
  if (opts.status !== 'archived' && W > 44) {
    const cx = (visor.x + visor.w / 2 + opts.gazeX * 1.4) * cell;
    const cy = (visor.y + visor.h / 2 + opts.gazeY * 1.0) * cell;
    const amb = ctx.createRadialGradient(cx, cy, cell * 0.5, cx, cy, visor.w * cell * 0.55);
    amb.addColorStop(0, `${led.hex}36`);
    amb.addColorStop(1, '#00000000');
    ctx.fillStyle = amb;
    ctx.fillRect(
      xs[visor.x * iconSubDiv]!,
      xs[visor.y * iconSubDiv]!,
      xs[(visor.x + visor.w) * iconSubDiv]! - xs[visor.x * iconSubDiv]!,
      xs[(visor.y + visor.h) * iconSubDiv]! - xs[visor.y * iconSubDiv]!,
    );
  }

  const samplePw = Math.max(1, xs[ox + 1]! - xs[ox]!);
  const gap = samplePw >= 6 ? 1 : 0;

  // PASS 0: Subtle dark off-pixel matrix dots (single fillStyle)
  if (samplePw >= 3) {
    ctx.fillStyle = 'rgba(255,255,255,0.045)';
    for (let r = 0; r < rows; r++) {
      const syCell = oy + r;
      const gyCell = Math.floor(syCell / iconSubDiv);
      const py = xs[syCell]!;
      const ph = Math.max(1, xs[syCell + 1]! - py);
      for (let c = 0; c < cols; c++) {
        const sxCell = ox + c;
        const gxCell = Math.floor(sxCell / iconSubDiv);
        if (!isVisorCell(gxCell, gyCell, visor)) continue;
        const px = xs[sxCell]!;
        const pw = Math.max(1, xs[sxCell + 1]! - px);
        ctx.fillRect(px + gap, py + gap, Math.max(1, pw - gap * 2), Math.max(1, ph - gap * 2));
      }
    }
  }

  // PASS 1 & 2: Lit LED outer bloom + main square pixel block (single fillStyle)
  ctx.fillStyle = led.hex;
  const drawBloom = samplePw >= 3;
  const bloomPad = iconSubDiv > 1 ? 1 : 2;
  for (let r = 0; r < rows; r++) {
    const syCell = oy + r;
    const gyCell = Math.floor(syCell / iconSubDiv);
    const py = xs[syCell]!;
    const ph = Math.max(1, xs[syCell + 1]! - py);
    const rowOff = r * cols;
    for (let c = 0; c < cols; c++) {
      const v = intensities[rowOff + c]!;
      if (v <= 0.12) continue;
      const sxCell = ox + c;
      const gxCell = Math.floor(sxCell / iconSubDiv);
      if (!isVisorCell(gxCell, gyCell, visor)) continue;
      const px = xs[sxCell]!;
      const pw = Math.max(1, xs[sxCell + 1]! - px);

      if (drawBloom) {
        ctx.globalAlpha = v * 0.30;
        ctx.fillRect(px - bloomPad, py - bloomPad, pw + bloomPad * 2, ph + bloomPad * 2);
      }
      ctx.globalAlpha = Math.min(1, v * 0.96);
      ctx.fillRect(px + gap, py + gap, Math.max(1, pw - gap * 2), Math.max(1, ph - gap * 2));
    }
  }

  // PASS 3: Bright phosphor inner core (single fillStyle & globalAlpha)
  if (samplePw >= 4) {
    ctx.fillStyle = led.core;
    ctx.globalAlpha = 0.85;
    for (let r = 0; r < rows; r++) {
      const syCell = oy + r;
      const gyCell = Math.floor(syCell / iconSubDiv);
      const py = xs[syCell]!;
      const ph = Math.max(1, xs[syCell + 1]! - py);
      const rowOff = r * cols;
      for (let c = 0; c < cols; c++) {
        const v = intensities[rowOff + c]!;
        if (v <= 0.65) continue;
        const sxCell = ox + c;
        const gxCell = Math.floor(sxCell / iconSubDiv);
        if (!isVisorCell(gxCell, gyCell, visor)) continue;
        const px = xs[sxCell]!;
        const pw = Math.max(1, xs[sxCell + 1]! - px);
        ctx.fillRect(px + gap + 1, py + gap + 1, Math.max(1, pw - gap * 2 - 2), Math.max(1, ph - gap * 2 - 2));
      }
    }
  }
  ctx.globalAlpha = 1;

  // PASS 4: Layer 5 stepped glass specular glint composited on top
  if (opts.includeGlint) {
    drawPixelGlint(ctx, visor, N, opts.finish);
  }
}

export function clearIconPixelCache(): void {
  iconGridCache.clear();
}

export function getIconCacheSize(): number {
  return iconGridCache.size;
}
