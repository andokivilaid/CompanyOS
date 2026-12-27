/**
 * 2D/3D Distance-Field Pixel Sculptor (pure Canvas 2D, zero WebGL, zero external images).
 *
 * Pipeline:
 *   1. Binary silhouette + accessory rasterization on an `N × N` grid.
 *   2. 2-pass `O(N²)` Chamfer Distance Transform -> dome heightfield.
 *   3. Per-pixel surface normals + directional light + specular + 6 finishes:
 *      - 3D finishes: `ceramic`, `voxel`, `dither`, `metal`, `stealth`
 *      - 2D finish:   `flat2d` (crisp flat pixel-art sprite, zero 3D dome gradient)
 *   4. Stepped-pixel recessed visor pocket + glass specular glint.
 *   5. Bounded LRU caches for both geometry masks (`maskCache`) and pre-rendered
 *      static shell bitmaps (`staticBitmapCache`) so mounting/re-rendering 30+ bots
 *      is a single O(1) `drawImage`.
 */

import type { PixelBotShellDef } from './shapes';
import { hexToRgb, shadeRgb, type PixelBotFinish, type Rgb } from './types';

export interface VisorCells {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface ShapePixelData {
  gridSize: number;
  body: Uint8Array;
  acc: Uint8Array;
  union: Uint8Array;
  dist: Float32Array;
  height: Float32Array;
  visor: VisorCells;
}

export interface SculptTargets {
  cBase: CanvasRenderingContext2D;
  cShade: CanvasRenderingContext2D;
  cVisor: CanvasRenderingContext2D;
  cGlint?: CanvasRenderingContext2D;
}

const BAYER2: readonly [readonly [number, number], readonly [number, number]] = [
  [0, 0.5],
  [0.75, 0.25],
];

const MASK_CACHE_MAX = 120;
const STATIC_CACHE_MAX = 96;

const maskCache = new Map<string, ShapePixelData>();
const staticBitmapCache = new Map<string, HTMLCanvasElement>();

let maskCacheHits = 0;
let maskCacheMisses = 0;
let staticCacheHits = 0;
let staticCacheMisses = 0;

function lruSet<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  if (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

function lruGet<K, V>(map: Map<K, V>, key: K): V | undefined {
  const val = map.get(key);
  if (val !== undefined) {
    map.delete(key);
    map.set(key, val);
  }
  return val;
}

/**
 * Pure two-pass `O(N²)` Chamfer distance transform + dome heightfield.
 * Zero DOM dependencies — usable directly in unit tests and benchmarks.
 */
export function computeDistanceAndHeight(
  body: Uint8Array,
  N: number,
): { dist: Float32Array; height: Float32Array } {
  const total = N * N;
  const dist = new Float32Array(total);
  for (let i = 0; i < total; i++) dist[i] = body[i] ? 99 : 0;

  // Forward pass (top-left -> bottom-right)
  for (let y = 0; y < N; y++) {
    const row = y * N;
    const prevRow = (y - 1) * N;
    for (let x = 0; x < N; x++) {
      const idx = row + x;
      let v = dist[idx]!;
      if (v === 0) continue;
      if (y > 0) {
        const up = dist[prevRow + x]! + 1;
        if (up < v) v = up;
        if (x > 0) {
          const ul = dist[prevRow + x - 1]! + 1.414;
          if (ul < v) v = ul;
        }
        if (x < N - 1) {
          const ur = dist[prevRow + x + 1]! + 1.414;
          if (ur < v) v = ur;
        }
      }
      if (x > 0) {
        const left = dist[row + x - 1]! + 1;
        if (left < v) v = left;
      }
      dist[idx] = v;
    }
  }

  // Backward pass (bottom-right -> top-left)
  for (let y = N - 1; y >= 0; y--) {
    const row = y * N;
    const nextRow = (y + 1) * N;
    for (let x = N - 1; x >= 0; x--) {
      const idx = row + x;
      let v = dist[idx]!;
      if (v === 0) continue;
      if (y < N - 1) {
        const down = dist[nextRow + x]! + 1;
        if (down < v) v = down;
        if (x < N - 1) {
          const dr = dist[nextRow + x + 1]! + 1.414;
          if (dr < v) v = dr;
        }
        if (x > 0) {
          const dl = dist[nextRow + x - 1]! + 1.414;
          if (dl < v) v = dl;
        }
      }
      if (x < N - 1) {
        const right = dist[row + x + 1]! + 1;
        if (right < v) v = right;
      }
      dist[idx] = v;
    }
  }

  const bevelW = Math.max(3.2, N * 0.21);
  const invBevel = 1 / bevelW;
  const height = new Float32Array(total);
  for (let i = 0; i < total; i++) {
    if (body[i]) {
      const t = dist[i]! * invBevel;
      height[i] = t >= 1 ? 1 : Math.pow(t, 0.56);
    }
  }
  return { dist, height };
}

/** Snap the shell's canonical `200×200` screen cutout onto integer pixel cells. */
export function snapVisorRect(screen: PixelBotShellDef['screen'], N: number): VisorCells {
  return {
    x: Math.round((screen.x / 200) * N),
    y: Math.round((screen.y / 200) * N),
    w: Math.max(8, Math.round((screen.w / 200) * N)),
    h: Math.max(6, Math.round((screen.h / 200) * N)),
  };
}

/** True when `(x, y)` lies inside the stepped-corner visor pocket. */
export function isVisorCell(x: number, y: number, v: VisorCells): boolean {
  if (x < v.x || x >= v.x + v.w || y < v.y || y >= v.y + v.h) return false;
  const lx = x === v.x;
  const rx = x === v.x + v.w - 1;
  const ty = y === v.y;
  const by = y === v.y + v.h - 1;
  if ((lx || rx) && (ty || by)) return false;
  return true;
}

/** Reusable tiny scratch canvas for `N × N` mask rasterization (avoids per-miss DOM churn). */
let scratchMaskCanvas: HTMLCanvasElement | null = null;
function getScratchCanvas(N: number): HTMLCanvasElement {
  if (!scratchMaskCanvas) {
    scratchMaskCanvas = document.createElement('canvas');
  }
  if (scratchMaskCanvas.width !== N || scratchMaskCanvas.height !== N) {
    scratchMaskCanvas.width = N;
    scratchMaskCanvas.height = N;
  }
  return scratchMaskCanvas;
}

/**
 * Rasterize and distance-transform a shape at grid resolution `N`.
 * Cached in bounded LRU `maskCache` keyed by `${shell.id}:${N}`.
 */
export function getShapePixelData(shell: PixelBotShellDef, N: number): ShapePixelData {
  const key = `${shell.id}:${N}`;
  const cached = lruGet(maskCache, key);
  if (cached) {
    maskCacheHits++;
    return cached;
  }
  maskCacheMisses++;

  const off = getScratchCanvas(N);
  const octx = off.getContext('2d', { willReadFrequently: true });
  const total = N * N;
  const body = new Uint8Array(total);
  const acc = new Uint8Array(total);
  const union = new Uint8Array(total);

  if (octx) {
    const s = N / 200;

    // 1. Rasterize main body silhouette into crisp binary mask
    octx.clearRect(0, 0, N, N);
    octx.save();
    octx.scale(s, s);
    octx.fillStyle = '#ffffff';
    octx.strokeStyle = '#ffffff';
    shell.draw(octx);
    octx.restore();
    const dBody = octx.getImageData(0, 0, N, N).data;
    for (let i = 0; i < total; i++) body[i] = dBody[i * 4 + 3]! >= 115 ? 1 : 0;

    // 2. Rasterize optional accessory silhouette
    if (shell.drawAcc) {
      octx.clearRect(0, 0, N, N);
      octx.save();
      octx.scale(s, s);
      octx.fillStyle = '#ffffff';
      octx.strokeStyle = '#ffffff';
      shell.drawAcc(octx);
      octx.restore();
      const dAcc = octx.getImageData(0, 0, N, N).data;
      for (let i = 0; i < total; i++) acc[i] = dAcc[i * 4 + 3]! >= 100 ? 1 : 0;
    }

    for (let i = 0; i < total; i++) union[i] = body[i] || acc[i] ? 1 : 0;
  }

  const { dist, height } = computeDistanceAndHeight(body, N);
  const visor = snapVisorRect(shell.screen, N);
  const result: ShapePixelData = { gridSize: N, body, acc, union, dist, height, visor };
  lruSet(maskCache, key, result, MASK_CACHE_MAX);
  return result;
}

/** Paint Layer 5 (stepped pixel glass specular glint) directly onto `ctx`. */
export function drawPixelGlint(
  ctx: CanvasRenderingContext2D,
  visor: VisorCells,
  N: number,
  finish: PixelBotFinish,
): void {
  const W = ctx.canvas.width;
  const cell = W / N;
  const drawCell = (x: number, y: number, fill: string) => {
    const px = Math.floor(x * cell);
    const py = Math.floor(y * cell);
    const pw = Math.ceil((x + 1) * cell) - px;
    const ph = Math.ceil((y + 1) * cell) - py;
    ctx.fillStyle = fill;
    ctx.fillRect(px, py, pw, ph);
  };

  if (finish === 'flat2d') {
    // Minimal crisp 2D sprite corner shine
    drawCell(visor.x + 1, visor.y + 1, 'rgba(255,255,255,0.34)');
    drawCell(visor.x + 2, visor.y + 1, 'rgba(255,255,255,0.18)');
    return;
  }

  const gxStart = visor.x + 2;
  const gxEnd = visor.x + visor.w - 3;
  if (gxEnd >= gxStart) {
    ctx.fillStyle = 'rgba(255,255,255,0.28)';
    const px0 = Math.floor(gxStart * cell);
    const px1 = Math.ceil((gxEnd + 1) * cell);
    const py = Math.floor(visor.y * cell);
    const ph = Math.ceil((visor.y + 1) * cell) - py;
    ctx.fillRect(px0, py, px1 - px0, ph);
  }
  drawCell(visor.x + 1, visor.y + 1, 'rgba(255,255,255,0.42)');
  drawCell(visor.x + 2, visor.y + 1, 'rgba(255,255,255,0.22)');
  drawCell(visor.x + 1, visor.y + 2, 'rgba(255,255,255,0.20)');
}

/**
 * Draw Layers 1, 2, 3 (and optionally Layer 5) onto target canvas contexts.
 * Pass 4 distinct contexts for 3D sandwich explode view, or the same static
 * context for `cBase`/`cShade`/`cVisor` (omitting `cGlint`) for fast 2-canvas mode.
 */
export function renderSculptedPixelLayers(
  shell: PixelBotShellDef,
  color: string,
  finish: PixelBotFinish,
  N: number,
  targets: SculptTargets,
): ShapePixelData {
  const { cBase, cShade, cVisor, cGlint } = targets;
  const data = getShapePixelData(shell, N);
  const { body, acc, union, dist, height, visor } = data;

  const isStealth = finish === 'stealth';
  const isVoxel = finish === 'voxel';
  const isDither = finish === 'dither';
  const isMetal = finish === 'metal';
  const isFlat2d = finish === 'flat2d';

  const baseRgb: Rgb = isStealth ? [28, 31, 40] : hexToRgb(color);
  const rimRgb: Rgb = hexToRgb(color);
  const accRgb: Rgb = shell.accColor ? hexToRgb(shell.accColor) : baseRgb;

  const cleared = new Set<CanvasRenderingContext2D>();
  for (const ctx of [cBase, cShade, cVisor, cGlint]) {
    if (ctx && !cleared.has(ctx)) {
      cleared.add(ctx);
      ctx.imageSmoothingEnabled = false;
      ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
    }
  }

  const W = cBase.canvas.width;
  const cell = W / N;

  // Precompute integer cell boundaries along X and Y once (`O(N)` instead of per pixel)
  const xs = new Int32Array(N + 1);
  for (let k = 0; k <= N; k++) xs[k] = Math.round(k * cell);

  const outlineMain = isStealth ? shadeRgb(rimRgb, 1.08) : shadeRgb(baseRgb, 0.56);
  const outlineAcc = isStealth ? shadeRgb(rimRgb, 1.08) : shadeRgb(accRgb, 0.56);
  const fillMain = shadeRgb(baseRgb, 1.0);
  const fillAcc = shadeRgb(accRgb, 1.0);

  // --- LAYER 1: BASE COLOR PIXEL SILHOUETTE + CRISP 1-PX STEPPED OUTLINE ---
  for (let y = 0; y < N; y++) {
    const py = xs[y]!;
    const ph = Math.max(1, xs[y + 1]! - py);
    const row = y * N;
    for (let x = 0; x < N; x++) {
      const i = row + x;
      if (!union[i]) continue;
      const isAccOnly = acc[i] && !body[i];
      const isEdge =
        x === 0 ||
        y === 0 ||
        x === N - 1 ||
        y === N - 1 ||
        !union[i - 1] ||
        !union[i + 1] ||
        !union[i - N] ||
        !union[i + N];

      const px = xs[x]!;
      const pw = Math.max(1, xs[x + 1]! - px);
      cBase.fillStyle = isEdge
        ? isAccOnly
          ? outlineAcc
          : outlineMain
        : isAccOnly
          ? fillAcc
          : fillMain;
      cBase.fillRect(px, py, pw, ph);
    }
  }

  // --- LAYER 2: 2D OR 3D PIXEL-SCULPTED SHADING ---
  const stealthBounce = `rgba(${rimRgb[0]},${rimRgb[1]},${rimRgb[2]},0.48)`;

  for (let y = 0; y < N; y++) {
    const py = xs[y]!;
    const ph = Math.max(1, xs[y + 1]! - py);
    const row = y * N;
    const nyRatio = y / N;
    for (let x = 0; x < N; x++) {
      const i = row + x;
      if (!union[i]) continue;
      const isEdge =
        x === 0 ||
        y === 0 ||
        x === N - 1 ||
        y === N - 1 ||
        !union[i - 1] ||
        !union[i + 1] ||
        !union[i - N] ||
        !union[i + N];
      if (isEdge) continue;

      const px = xs[x]!;
      const pw = Math.max(1, xs[x + 1]! - px);
      const nxRatio = x / N;

      // Accessory shading
      if (acc[i] && (!body[i] || shell.accColor)) {
        if (isFlat2d) {
          if (nyRatio < 0.38 && nxRatio < 0.62) {
            cShade.fillStyle = 'rgba(255,255,255,0.22)';
            cShade.fillRect(px, py, pw, ph);
          }
        } else {
          const hi = nyRatio < 0.45 && nxRatio < 0.65;
          cShade.fillStyle = hi ? 'rgba(255,255,255,0.28)' : 'rgba(0,0,0,0.12)';
          cShade.fillRect(px, py, pw, ph);
        }
        continue;
      }

      // PURE 2D PIXEL SPRITE FINISH (`flat2d`): crisp 1px inner top-left highlight & bottom-right edge shadow, NO 3D dome!
      if (isFlat2d) {
        const d = dist[i]!;
        if (d <= 2.15) {
          const diag = nxRatio + nyRatio;
          if (diag < 0.96) {
            cShade.fillStyle = 'rgba(255,255,255,0.24)';
            cShade.fillRect(px, py, pw, ph);
          } else if (diag > 1.08) {
            cShade.fillStyle = 'rgba(0,0,0,0.20)';
            cShade.fillRect(px, py, pw, ph);
          }
        }
        continue;
      }

      // 3D DISTANCE-FIELD DOME SURFACE NORMAL
      const hL = x > 0 ? height[i - 1]! : 0;
      const hR = x < N - 1 ? height[i + 1]! : 0;
      const hU = y > 0 ? height[i - N]! : 0;
      const hD = y < N - 1 ? height[i + N]! : 0;
      let nx = (hL - hR) * 1.9;
      let ny = (hU - hD) * 1.9;
      let nz = 0.78;
      const len = Math.hypot(nx, ny, nz) || 1;
      nx /= len;
      ny /= len;
      nz /= len;

      let diff = nx * -0.56 + ny * -0.66 + nz * 0.66;
      diff += (0.5 - nyRatio) * 0.24 + (0.5 - nxRatio) * 0.16;

      if (isMetal) {
        diff += Math.sin((nxRatio + nyRatio) * Math.PI * 2.2) * 0.22;
      }

      const specDot = Math.max(0, nx * -0.34 + ny * -0.44 + nz * 0.83);
      const spec = Math.pow(specDot, 12);
      const isBounce = dist[i]! <= 2.2 && nxRatio + nyRatio > 1.15;

      let lit = diff + spec * 0.55;
      if (isDither) {
        const b = BAYER2[y & 1]![x & 1]!;
        lit = Math.floor(lit * 5.2 + b) / 5.2;
      } else {
        lit = Math.round(lit * 5.5) / 5.5;
      }

      if (isBounce) {
        cShade.fillStyle = isStealth ? stealthBounce : 'rgba(255,255,255,0.28)';
        cShade.fillRect(px, py, pw, ph);
      } else if (spec > 0.42) {
        cShade.fillStyle = 'rgba(255,255,255,0.52)';
        cShade.fillRect(px, py, pw, ph);
      } else if (lit > 0.62) {
        cShade.fillStyle = `rgba(255,255,255,${Math.min(0.42, (lit - 0.56) * 0.88).toFixed(2)})`;
        cShade.fillRect(px, py, pw, ph);
      } else if (lit < 0.44) {
        cShade.fillStyle = `rgba(0,0,0,${Math.min(0.48, (0.48 - lit) * 0.95).toFixed(2)})`;
        cShade.fillRect(px, py, pw, ph);
      }

      if (isVoxel && pw >= 3) {
        cShade.fillStyle = 'rgba(255,255,255,0.18)';
        cShade.fillRect(px, py, pw, 1);
        cShade.fillRect(px, py, 1, ph);
        cShade.fillStyle = 'rgba(0,0,0,0.22)';
        cShade.fillRect(px, py + ph - 1, pw, 1);
        cShade.fillRect(px + pw - 1, py, 1, ph);
      }
    }
  }

  // --- LAYER 3: STEPPED-PIXEL CARVED VISOR POCKET ---
  for (let y = visor.y - 1; y <= visor.y + visor.h; y++) {
    if (y < 0 || y >= N) continue;
    const py = xs[y]!;
    const ph = Math.max(1, xs[y + 1]! - py);
    for (let x = visor.x - 1; x <= visor.x + visor.w; x++) {
      if (x < 0 || x >= N) continue;
      const px = xs[x]!;
      const pw = Math.max(1, xs[x + 1]! - px);

      if (isVisorCell(x, y, visor)) {
        if (isFlat2d) {
          cVisor.fillStyle = '#090d14';
        } else {
          cVisor.fillStyle = y === visor.y ? '#131926' : '#05070c';
        }
        cVisor.fillRect(px, py, pw, ph);
      } else {
        const adjR = isVisorCell(x + 1, y, visor);
        const adjD = isVisorCell(x, y + 1, visor);
        const adjL = isVisorCell(x - 1, y, visor);
        const adjU = isVisorCell(x, y - 1, visor);
        if (isFlat2d) {
          if (adjR || adjD || adjL || adjU) {
            cVisor.fillStyle = 'rgba(0,0,0,0.44)';
            cVisor.fillRect(px, py, pw, ph);
          }
        } else if (adjR || adjD) {
          cVisor.fillStyle = 'rgba(0,0,0,0.58)';
          cVisor.fillRect(px, py, pw, ph);
        } else if (adjL || adjU) {
          cVisor.fillStyle = 'rgba(255,255,255,0.36)';
          cVisor.fillRect(px, py, pw, ph);
        }
      }
    }
  }

  // --- LAYER 5 (optional when rendering separate explode planes) ---
  if (cGlint) {
    drawPixelGlint(cGlint, visor, N, finish);
  }

  return data;
}

/**
 * Retrieve (or build & cache) a static composite canvas containing Layers 1 + 2 + 3.
 * Reusing cached static bitmaps makes re-renders and duplicate picker cards O(1) `drawImage`.
 */
export function getCachedStaticShell(
  shell: PixelBotShellDef,
  color: string,
  finish: PixelBotFinish,
  N: number,
  pixelWidth: number,
): HTMLCanvasElement | null {
  if (typeof document === 'undefined') return null;
  const key = `${shell.id}:${color.toLowerCase()}:${finish}:${N}:${pixelWidth}`;
  const cached = lruGet(staticBitmapCache, key);
  if (cached) {
    staticCacheHits++;
    return cached;
  }
  staticCacheMisses++;

  const off = document.createElement('canvas');
  off.width = pixelWidth;
  off.height = pixelWidth;
  const ctx = off.getContext('2d');
  if (!ctx) return null;
  renderSculptedPixelLayers(shell, color, finish, N, {
    cBase: ctx,
    cShade: ctx,
    cVisor: ctx,
  });
  lruSet(staticBitmapCache, key, off, STATIC_CACHE_MAX);
  return off;
}

export function clearSculptorCaches(): void {
  maskCache.clear();
  staticBitmapCache.clear();
  maskCacheHits = 0;
  maskCacheMisses = 0;
  staticCacheHits = 0;
  staticCacheMisses = 0;
}

export function getSculptorCacheStats() {
  return {
    maskCacheSize: maskCache.size,
    maskCacheMax: MASK_CACHE_MAX,
    maskCacheHits,
    maskCacheMisses,
    staticCacheSize: staticBitmapCache.size,
    staticCacheMax: STATIC_CACHE_MAX,
    staticCacheHits,
    staticCacheMisses,
  };
}
