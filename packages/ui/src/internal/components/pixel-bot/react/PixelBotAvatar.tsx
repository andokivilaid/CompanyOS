'use client';

import { isProjectGlyphName } from '@kortix/shared';
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from 'react';

import { glyphPathData, loadGlyphPaths } from '../../../../primitives/glyph-face';
import { cn } from '../../../lib/utils';
import {
  computeDisplayFrameKey,
  drawPixelDisplay,
  getCachedStaticShell,
  getPixelBotShell,
  getShapePixelData,
  getVisorMatrixBounds,
  pixelBotScheduler,
  renderSculptedPixelLayers,
  resolvePixelBotConfig,
  type BotAvatar,
  type PixelBotStatus,
  type ResolvedPixelBotConfig,
} from '../core';

const EXPLODE_Z_OFFSETS = [-52, -26, 0, 28, 54] as const;

export interface PixelBotAvatarProps {
  /** Agent/bot slug used for deterministic fallback and blink phase stagger. */
  slug: string;
  /** Optional agent hex color from `kortix.yaml`. */
  color?: string | null;
  /** Optional structured avatar configuration. */
  avatar?: BotAvatar | null;
  /** Live Bot status (`idle` | `working` | `waiting` | `archived`). */
  status?: PixelBotStatus;
  /** Visual edge size in CSS pixels (e.g., 18, 28, 40, 56, 64, 96). */
  size: number;
  /** Run live blinking / working / icon animations through the shared rAF scheduler. Defaults to `true`. */
  animated?: boolean;
  /** Track pointer gaze and trigger a brief happy-blink on click. */
  interactive?: boolean;
  /** Optional 3D sandwich explode spread (`0..1`). When `> 0`, separates all 5 layers along Z. */
  explodeSpread?: number;
  /** Optional 3D orbit X tilt in degrees when exploding. */
  orbitX?: number;
  /** Optional 3D orbit Y tilt in degrees when exploding. */
  orbitY?: number;
  className?: string;
}

/** Deterministic blink phase offset (`0..4s`) derived from slug so sidebar bots blink naturally out of sync. */
function blinkOffsetForSlug(slug: string): number {
  let h = 0;
  for (let i = 0; i < slug.length; i++) h = (h * 31 + slug.charCodeAt(i)) >>> 0;
  return (h % 400) / 100;
}

/** Clamp grid resolution on compact avatars (`<= 24px`) so small tiles stay legible and crisp. */
export function effectiveGridSize<T extends number>(requested: T, cssSize: number): T | 20 | 24 {
  if (cssSize <= 24 && requested > 20) return 20;
  if (cssSize > 24 && cssSize <= 32 && requested > 24) return 24;
  return requested;
}

/** Integer-aligned backing pixel width for sharp nearest-neighbor rendering without huge bitmaps. */
function backingCanvasWidth(cssSize: number, gridSize: number): number {
  const dpr = typeof window !== 'undefined' ? Math.min(2, Math.max(1, Math.round(window.devicePixelRatio || 1))) : 2;
  const target = Math.max(gridSize * 2, Math.min(256, Math.round(cssSize * dpr)));
  // Snap upward to an integer multiple of gridSize when practical for razor-sharp cell edges
  const scale = Math.max(2, Math.min(8, Math.ceil(target / gridSize)));
  return gridSize * scale;
}

/**
 * Sculptured Pixel Bot avatar (5-layer procedural 2D/3D pixel sandwich).
 *
 * - Default mode (`explodeSpread === 0`): mounts 2 canvases (`static` + `live`),
 *   reuses LRU-cached static shell bitmaps in O(1), and shares one global `rAF`
 *   loop with offscreen `IntersectionObserver` pausing and idle dirty-frame skip.
 * - Explode mode (`explodeSpread > 0`): renders all 5 planes (`Base`, `Shade`,
 *   `Visor`, `Eyes`, `Glint`) spaced in CSS 3D for the customizer inspector.
 */
export function PixelBotAvatar({
  slug,
  color,
  avatar,
  status = 'idle',
  size,
  animated = true,
  interactive = false,
  explodeSpread = 0,
  orbitX = 0,
  orbitY = 0,
  className,
}: PixelBotAvatarProps) {
  const hostRef = useRef<HTMLSpanElement | null>(null);
  const staticCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const liveCanvasRef = useRef<HTMLCanvasElement | null>(null);

  // Optional 5-plane refs for 3D explode mode
  const plane1Ref = useRef<HTMLCanvasElement | null>(null);
  const plane2Ref = useRef<HTMLCanvasElement | null>(null);
  const plane3Ref = useRef<HTMLCanvasElement | null>(null);
  const plane4Ref = useRef<HTMLCanvasElement | null>(null);
  const plane5Ref = useRef<HTMLCanvasElement | null>(null);

  const gazeRef = useRef({ targetX: 0, targetY: 0, x: 0, y: 0, happyUntilSec: 0 });
  const lastFrameKeyRef = useRef<string>('');

  const config: ResolvedPixelBotConfig = useMemo(
    () => resolvePixelBotConfig(slug, color, avatar),
    [slug, color, avatar],
  );
  const shell = useMemo(() => getPixelBotShell(config.shape), [config.shape]);
  const gridSize = effectiveGridSize(config.gridSize, size);
  const canvasW = backingCanvasWidth(size, gridSize);
  const blinkOffset = useMemo(() => blinkOffsetForSlug(slug), [slug]);
  const isExplodeMode = explodeSpread > 0.01;

  // Lazy-load Kortix Phosphor glyph path catalog ONLY when Icon Mode names a Phosphor glyph
  const needsPhosphor =
    config.displayMode === 'icon' &&
    isProjectGlyphName(config.iconName) &&
    glyphPathData(config.iconName) === undefined;
  const [glyphRev, setGlyphRev] = useState(0);

  useEffect(() => {
    if (!needsPhosphor) return;
    let alive = true;
    void loadGlyphPaths().then(() => {
      if (alive) setGlyphRev((n) => n + 1);
    });
    return () => {
      alive = false;
    };
  }, [needsPhosphor, config.iconName]);

  const iconPath256 = useMemo(() => {
    if (config.displayMode !== 'icon') return null;
    // Reference `glyphRev` so this re-evaluates once `loadGlyphPaths` resolves
    void glyphRev;
    return glyphPathData(config.iconName) ?? null;
  }, [config.displayMode, config.iconName, glyphRev]);

  // ── Paint static shell layers (1, 2, 3, and 5 when exploded) ──
  useEffect(() => {
    if (isExplodeMode) {
      const c1 = plane1Ref.current?.getContext('2d');
      const c2 = plane2Ref.current?.getContext('2d');
      const c3 = plane3Ref.current?.getContext('2d');
      const c5 = plane5Ref.current?.getContext('2d');
      if (!c1 || !c2 || !c3 || !c5) return;
      renderSculptedPixelLayers(shell, config.color, config.finish, gridSize, {
        cBase: c1,
        cShade: c2,
        cVisor: c3,
        cGlint: c5,
      });
      return;
    }

    const canvas = staticCanvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;

    const cached = getCachedStaticShell(shell, config.color, config.finish, gridSize, canvasW);
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, canvasW, canvasW);
    if (cached) {
      ctx.drawImage(cached, 0, 0, canvasW, canvasW);
    } else {
      renderSculptedPixelLayers(shell, config.color, config.finish, gridSize, {
        cBase: ctx,
        cShade: ctx,
        cVisor: ctx,
      });
    }
  }, [shell, config.color, config.finish, gridSize, canvasW, isExplodeMode]);

  // ── Paint initial Layer 4 frame + subscribe to shared rAF scheduler when animated ──
  useEffect(() => {
    const targetCanvas = isExplodeMode ? plane4Ref.current : liveCanvasRef.current;
    const ctx = targetCanvas?.getContext('2d');
    if (!ctx) return;

    const pixelData = getShapePixelData(shell, gridSize);
    const bounds = getVisorMatrixBounds(pixelData.visor);
    const iconKey = `${config.iconName}:${iconPath256 ? 'p' : 'b'}`;
    lastFrameKeyRef.current = '';

    const paint = (timeSec: number, force = false): boolean => {
      const g = gazeRef.current;
      // Smooth gaze ease toward pointer target when interactive
      if (interactive) {
        g.x += (g.targetX - g.x) * 0.16;
        g.y += (g.targetY - g.y) * 0.16;
      } else {
        g.x = 0;
        g.y = 0;
      }
      const forceHappy = interactive && timeSec < g.happyUntilSec;

      const frameKey = computeDisplayFrameKey({
        cols: bounds.cols,
        rows: bounds.rows,
        timeSec,
        blinkOffset,
        status,
        displayMode: config.displayMode,
        eyeStyle: config.eyeStyle,
        workStyle: config.workStyle,
        gazeX: g.x,
        gazeY: g.y,
        forceHappy,
        iconKey,
      });

      if (!force && frameKey === lastFrameKeyRef.current) {
        return false;
      }
      lastFrameKeyRef.current = frameKey;

      drawPixelDisplay(ctx, {
        visor: pixelData.visor,
        gridSize,
        bodyColor: config.color,
        ledColor: config.ledColor,
        finish: config.finish,
        status,
        displayMode: config.displayMode,
        eyeStyle: config.eyeStyle,
        workStyle: config.workStyle,
        iconName: config.iconName,
        iconPath256,
        timeSec,
        blinkOffset,
        gazeX: g.x,
        gazeY: g.y,
        forceHappy,
        includeGlint: !isExplodeMode,
      });
      return true;
    };

    // Always draw one clean initial frame immediately (supports static thumbnails & reduced-motion)
    const nowSec = typeof performance !== 'undefined' ? performance.now() * 0.001 : 0.8;
    paint(animated ? nowSec : 0.8, true);

    const shouldAnimate = animated && status !== 'archived';
    if (!shouldAnimate) return;

    const minIntervalMs = interactive || size > 44 ? 0 : 33;
    return pixelBotScheduler.register({
      element: hostRef.current,
      animated: true,
      minIntervalMs,
      tick: (timeSec) => paint(timeSec, false),
    });
  }, [
    shell,
    gridSize,
    canvasW,
    config.color,
    config.ledColor,
    config.finish,
    config.displayMode,
    config.eyeStyle,
    config.workStyle,
    config.iconName,
    iconPath256,
    status,
    animated,
    interactive,
    size,
    blinkOffset,
    isExplodeMode,
  ]);

  const onPointerMove = interactive
    ? (e: ReactPointerEvent<HTMLSpanElement>) => {
        const rect = e.currentTarget.getBoundingClientRect();
        if (!rect.width || !rect.height) return;
        const nx = ((e.clientX - (rect.left + rect.width / 2)) / (rect.width * 0.6));
        const ny = ((e.clientY - (rect.top + rect.height / 2)) / (rect.height * 0.6));
        gazeRef.current.targetX = Math.max(-1, Math.min(1, nx));
        gazeRef.current.targetY = Math.max(-1, Math.min(1, ny));
      }
    : undefined;

  const onPointerLeave = interactive
    ? () => {
        gazeRef.current.targetX = 0;
        gazeRef.current.targetY = 0;
      }
    : undefined;

  const onClick = interactive
    ? () => {
        const nowSec = typeof performance !== 'undefined' ? performance.now() * 0.001 : 0;
        gazeRef.current.happyUntilSec = nowSec + 1.1;
      }
    : undefined;

  const pixelStyle: CSSProperties = { imageRendering: 'pixelated' };

  if (isExplodeMode) {
    const spread = Math.max(0, Math.min(1, explodeSpread));
    const planeRefs = [plane1Ref, plane2Ref, plane3Ref, plane4Ref, plane5Ref];
    return (
      <span
        ref={hostRef}
        aria-hidden
        data-slot="pixel-bot-avatar"
        data-shape={config.shape}
        data-finish={config.finish}
        data-status={status}
        onPointerMove={onPointerMove}
        onPointerLeave={onPointerLeave}
        onClick={onClick}
        style={{ width: size, height: size, perspective: 640 }}
        className={cn('relative inline-flex shrink-0 items-center justify-center select-none', className)}
      >
        <span
          className="relative block size-full transition-transform duration-normal"
          style={{
            transformStyle: 'preserve-3d',
            transform: `rotateX(${orbitX.toFixed(1)}deg) rotateY(${orbitY.toFixed(1)}deg)`,
          }}
        >
          {planeRefs.map((ref, idx) => (
            <canvas
              key={idx}
              ref={ref}
              width={canvasW}
              height={canvasW}
              style={{
                ...pixelStyle,
                transform: `translateZ(${(EXPLODE_Z_OFFSETS[idx]! * spread).toFixed(1)}px)`,
              }}
              className="pointer-events-none absolute inset-0 block size-full transition-transform duration-normal"
            />
          ))}
        </span>
      </span>
    );
  }

  return (
    <span
      ref={hostRef}
      aria-hidden
      data-slot="pixel-bot-avatar"
      data-shape={config.shape}
      data-finish={config.finish}
      data-status={status}
      onPointerMove={onPointerMove}
      onPointerLeave={onPointerLeave}
      onClick={onClick}
      style={{ width: size, height: size }}
      className={cn(
        'relative inline-flex shrink-0 items-center justify-center select-none',
        interactive && 'cursor-pointer',
        className,
      )}
    >
      <canvas
        ref={staticCanvasRef}
        width={canvasW}
        height={canvasW}
        style={pixelStyle}
        className="pointer-events-none absolute inset-0 block size-full"
      />
      <canvas
        ref={liveCanvasRef}
        width={canvasW}
        height={canvasW}
        style={pixelStyle}
        className="pointer-events-none absolute inset-0 block size-full"
      />
    </span>
  );
}
