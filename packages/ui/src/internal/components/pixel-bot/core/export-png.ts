import { drawPixelDisplay } from './display';
import { renderSculptedPixelLayers } from './sculptor';
import { getPixelBotShell } from './shapes';
import type { PixelBotStatus, ResolvedPixelBotConfig } from './types';

export interface ExportPixelBotOptions {
  /** Output canvas width & height in pixels. Defaults to `256`. */
  size?: number;
  status?: PixelBotStatus;
  iconPath256?: string | null;
  timeSec?: number;
}

/**
 * Composite all 5 layers of a Sculptured Pixel Bot onto a single crisp offscreen canvas.
 */
export function renderPixelBotToCanvas(
  config: ResolvedPixelBotConfig,
  options: ExportPixelBotOptions = {},
): HTMLCanvasElement | null {
  if (typeof document === 'undefined') return null;
  const size = Math.max(32, Math.min(1024, Math.round(options.size ?? 256)));
  const shell = getPixelBotShell(config.shape);

  const staticCanvas = document.createElement('canvas');
  staticCanvas.width = size;
  staticCanvas.height = size;
  const sCtx = staticCanvas.getContext('2d');
  if (!sCtx) return null;

  const data = renderSculptedPixelLayers(shell, config.color, config.finish, config.gridSize, {
    cBase: sCtx,
    cShade: sCtx,
    cVisor: sCtx,
  });

  const liveCanvas = document.createElement('canvas');
  liveCanvas.width = size;
  liveCanvas.height = size;
  const lCtx = liveCanvas.getContext('2d');
  if (!lCtx) return staticCanvas;

  drawPixelDisplay(lCtx, {
    visor: data.visor,
    gridSize: config.gridSize,
    bodyColor: config.color,
    ledColor: config.ledColor,
    finish: config.finish,
    status: options.status ?? 'idle',
    displayMode: config.displayMode,
    eyeStyle: config.eyeStyle,
    workStyle: config.workStyle,
    iconName: config.iconName,
    iconPath256: options.iconPath256,
    timeSec: options.timeSec ?? 0.8,
    blinkOffset: 0,
    gazeX: 0,
    gazeY: 0,
    includeGlint: true,
  });

  const out = document.createElement('canvas');
  out.width = size;
  out.height = size;
  const oCtx = out.getContext('2d');
  if (!oCtx) return staticCanvas;
  oCtx.imageSmoothingEnabled = false;
  oCtx.drawImage(staticCanvas, 0, 0);
  oCtx.drawImage(liveCanvas, 0, 0);
  return out;
}

export function exportPixelBotPngDataUrl(
  config: ResolvedPixelBotConfig,
  options?: ExportPixelBotOptions,
): string | null {
  const canvas = renderPixelBotToCanvas(config, options);
  return canvas ? canvas.toDataURL('image/png') : null;
}

export function exportPixelBotPngBlob(
  config: ResolvedPixelBotConfig,
  options?: ExportPixelBotOptions,
): Promise<Blob | null> {
  const canvas = renderPixelBotToCanvas(config, options);
  if (!canvas || typeof canvas.toBlob !== 'function') return Promise.resolve(null);
  return new Promise((resolve) => canvas.toBlob((blob) => resolve(blob), 'image/png'));
}
