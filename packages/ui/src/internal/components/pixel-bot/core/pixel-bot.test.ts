import {
  PIXEL_BOT_EYE_STYLES,
  PIXEL_BOT_FINISHES,
  PIXEL_BOT_GRID_SIZES,
  PIXEL_BOT_SHAPE_IDS,
  PIXEL_BOT_WORK_STYLES,
  defaultPixelBotColorForSlug,
  defaultPixelBotShapeForSlug,
  isEqualBotAvatar,
  normalizeBotAvatar,
} from '@kortix/shared/pixel-bot-avatar';
import { describe, expect, test } from 'bun:test';

import {
  PIXEL_BOT_SHELLS,
  computeBlinkFactor,
  computeDisplayFrameKey,
  computeDisplayIntensities,
  computeDistanceAndHeight,
  getPixelBotShell,
  getVisorMatrixBounds,
  isVisorCell,
  pixelBotScheduler,
  resolveLedPalette,
  resolvePixelBotConfig,
  snapVisorRect,
} from './index';

describe('Sculptured Pixel Bot catalog and schema normalization', () => {
  test('ships exactly 40 unique non-Devin shapes split 20 + 20 across Pack 1 and Pack 2', () => {
    expect(PIXEL_BOT_SHELLS).toHaveLength(40);
    expect(PIXEL_BOT_SHAPE_IDS).toHaveLength(40);
    const ids = new Set(PIXEL_BOT_SHELLS.map((s) => s.id));
    expect(ids.size).toBe(40);
    expect(PIXEL_BOT_SHELLS.filter((s) => s.pack === 1)).toHaveLength(20);
    expect(PIXEL_BOT_SHELLS.filter((s) => s.pack === 2)).toHaveLength(20);
    for (const id of PIXEL_BOT_SHAPE_IDS) {
      expect(getPixelBotShell(id).id).toBe(id);
    }
  });

  test('supports all 6 finishes including pure 2D flat2d and normalizes hex + drops invalid fields', () => {
    expect(PIXEL_BOT_FINISHES).toContain('flat2d');
    expect(PIXEL_BOT_FINISHES).toHaveLength(6);

    const clean = normalizeBotAvatar({
      kind: 'pixel-bot',
      shape: 'vinyl-neko',
      color: '#AbC',
      finish: 'flat2d',
      grid_size: 24,
      led_color: '#0fF',
      display_mode: 'icon',
      eye_style: 'happy',
      work_style: 'wave',
      icon_name: 'Rocket',
      unknown_key: 'dropped',
    });

    expect(clean).toEqual({
      kind: 'pixel-bot',
      shape: 'vinyl-neko',
      color: '#aabbcc',
      finish: 'flat2d',
      grid_size: 24,
      led_color: '#00ffff',
      display_mode: 'icon',
      eye_style: 'happy',
      work_style: 'wave',
      icon_name: 'Rocket',
    });

    expect(normalizeBotAvatar({ shape: 'not-real', finish: 'glossy', grid_size: 99 })).toBeNull();
    expect(isEqualBotAvatar({ shape: 'soft-pod', finish: 'flat2d' }, { finish: 'flat2d', shape: 'soft-pod' })).toBe(true);
    expect(isEqualBotAvatar({ shape: 'soft-pod', finish: 'flat2d' }, { shape: 'soft-pod', finish: 'ceramic' })).toBe(false);
  });

  test('deterministic slug fallbacks stay stable and resolve match LED tint', () => {
    expect(defaultPixelBotShapeForSlug('scout')).toBe(defaultPixelBotShapeForSlug('scout'));
    expect(defaultPixelBotColorForSlug('scout')).toBe(defaultPixelBotColorForSlug('scout'));

    const cfg = resolvePixelBotConfig('scout', '#7c3aed', { finish: 'flat2d', led_color: 'match' });
    expect(cfg.color).toBe('#7c3aed');
    expect(cfg.finish).toBe('flat2d');
    const led = resolveLedPalette('match', cfg.color);
    expect(led.hex).toMatch(/^#[0-9a-f]{6}$/);
    expect(led.core).toMatch(/^#[0-9a-f]{6}$/);
  });
});

describe('2-pass Chamfer distance transform and visor snapping', () => {
  test('computes monotonic interior dome heightfield and clips stepped visor corners', () => {
    const N = 20;
    const body = new Uint8Array(N * N);
    for (let y = 3; y < 17; y++) {
      for (let x = 3; x < 17; x++) body[y * N + x] = 1;
    }

    const { dist, height } = computeDistanceAndHeight(body, N);
    // Exterior stays 0
    expect(dist[0]).toBe(0);
    expect(height[0]).toBe(0);
    // Boundary pixel has distance 1
    expect(dist[3 * N + 10]).toBe(1);
    expect(height[3 * N + 10]).toBeGreaterThan(0);
    // Interior center reaches full plateau height 1
    expect(dist[10 * N + 10]).toBeGreaterThanOrEqual(6);
    expect(height[10 * N + 10]).toBe(1);

    const visor = snapVisorRect(getPixelBotShell('soft-pod').screen, 28);
    expect(isVisorCell(visor.x, visor.y, visor)).toBe(false); // clipped top-left corner
    expect(isVisorCell(visor.x + visor.w - 1, visor.y + visor.h - 1, visor)).toBe(false); // clipped bottom-right corner
    expect(isVisorCell(visor.x + 2, visor.y + 2, visor)).toBe(true);
  });
});

describe('Layer 4 square-pixel display invariants', () => {
  const TWIN_EYE_STYLES = PIXEL_BOT_EYE_STYLES.filter((style) => style !== 'visor');

  test('twin eyes NEVER fuse across any supported gridSize (dark center bridge invariant)', () => {
    const shell = getPixelBotShell('soft-pod');
    for (const N of PIXEL_BOT_GRID_SIZES) {
      const visor = snapVisorRect(shell.screen, N);
      const { cols, rows } = getVisorMatrixBounds(visor);
      const midCol = Math.floor(cols / 2);

      for (const eyeStyle of TWIN_EYE_STYLES) {
        const grid = computeDisplayIntensities({
          cols,
          rows,
          timeSec: 1.0,
          blinkOffset: 0,
          status: 'idle',
          displayMode: 'eyes',
          eyeStyle,
          workStyle: 'scan',
          gazeX: 0,
          gazeY: 0,
        });

        let leftLit = 0;
        let rightLit = 0;
        let bridgeLit = 0;
        for (let r = 0; r < rows; r++) {
          for (let c = 0; c < cols; c++) {
            const v = grid[r * cols + c]!;
            if (v <= 0) continue;
            if (c < midCol) leftLit++;
            else if (c > midCol) rightLit++;
            else if (cols % 2 === 1) bridgeLit++;
          }
        }
        expect(leftLit).toBeGreaterThan(0);
        expect(rightLit).toBeGreaterThan(0);
        // When cols is odd, exact center column must remain dark; when even, the two innermost columns cannot both fuse continuously
        if (cols % 2 === 1) {
          expect(bridgeLit).toBe(0);
        } else {
          // Verify at least one of the two central columns (midCol - 1 or midCol) has zero lit pixels
          let colALit = 0;
          let colBLit = 0;
          for (let r = 0; r < rows; r++) {
            if (grid[r * cols + (midCol - 1)]! > 0) colALit++;
            if (grid[r * cols + midCol]! > 0) colBLit++;
          }
          expect(Math.min(colALit, colBLit)).toBe(0);
        }
      }
    }
  });

  test('blink cadence closes eyes between 3.82s and 4.00s and stays open otherwise', () => {
    expect(computeBlinkFactor(1.5, 0)).toBe(1);
    expect(computeBlinkFactor(3.91, 0)).toBeLessThan(0.1);
  });

  test('all 4 working animations produce active frames that advance over time', () => {
    for (const workStyle of PIXEL_BOT_WORK_STYLES) {
      const a = computeDisplayIntensities({
        cols: 14,
        rows: 8,
        timeSec: 0.45,
        blinkOffset: 0,
        status: 'working',
        displayMode: 'eyes',
        eyeStyle: 'blocks',
        workStyle,
        gazeX: 0,
        gazeY: 0,
      });
      const b = computeDisplayIntensities({
        cols: 14,
        rows: 8,
        timeSec: 0.95,
        blinkOffset: 0,
        status: 'working',
        displayMode: 'eyes',
        eyeStyle: 'blocks',
        workStyle,
        gazeX: 0,
        gazeY: 0,
      });
      expect(a.some((v) => v > 0)).toBe(true);
      expect(b.some((v) => v > 0)).toBe(true);
      expect(Array.from(a)).not.toEqual(Array.from(b));
    }
  });

  test('archived status emits constant frame key and calm dim display', () => {
    expect(
      computeDisplayFrameKey({
        cols: 14,
        rows: 8,
        timeSec: 12.34,
        blinkOffset: 0.5,
        status: 'archived',
        displayMode: 'eyes',
        eyeStyle: 'blocks',
        workStyle: 'scan',
        gazeX: 0,
        gazeY: 0,
      }),
    ).toBe('archived');
  });

  test('idle frame dirty-key skips >= 90% of frames over a full 4s blink cycle at 60fps', () => {
    let lastKey = '';
    let redraws = 0;
    const totalFrames = 240; // 4.0 seconds @ 60fps
    for (let f = 0; f < totalFrames; f++) {
      const key = computeDisplayFrameKey({
        cols: 14,
        rows: 8,
        timeSec: f / 60,
        blinkOffset: 0,
        status: 'idle',
        displayMode: 'eyes',
        eyeStyle: 'blocks',
        workStyle: 'scan',
        gazeX: 0,
        gazeY: 0,
      });
      if (key !== lastKey) {
        redraws++;
        lastKey = key;
      }
    }
    const skipRatio = (totalFrames - redraws) / totalFrames;
    expect(skipRatio).toBeGreaterThanOrEqual(0.9);
  });
});

describe('Shared PixelBotScheduler performance & pause controls', () => {
  test('drives 30 registered avatars from one shared loop and pauses on reduced motion or hidden tab', () => {
    pixelBotScheduler.resetStats();
    const unsubs: Array<() => void> = [];

    for (let i = 0; i < 30; i++) {
      let lastKey = '';
      const blinkOffset = (i * 0.13) % 4;
      unsubs.push(
        pixelBotScheduler.register({
          element: null,
          animated: true,
          minIntervalMs: 33,
          tick: (timeSec) => {
            const key = computeDisplayFrameKey({
              cols: 12,
              rows: 6,
              timeSec,
              blinkOffset,
              status: 'idle',
              displayMode: 'eyes',
              eyeStyle: 'blocks',
              workStyle: 'scan',
              gazeX: 0,
              gazeY: 0,
            });
            if (key === lastKey) return false;
            lastKey = key;
            return true;
          },
        }),
      );
    }

    expect(pixelBotScheduler.getStats().registered).toBe(30);

    // Step 120 frames (~4 seconds at 33ms/frame): first frame draws all 30, steady frames skip ~95%
    let totalDraws = 0;
    let totalSkipped = 0;
    for (let f = 1; f <= 120; f++) {
      const step = pixelBotScheduler.stepForTest(f * 34);
      totalDraws += step.draws;
      totalSkipped += step.skipped;
    }
    expect(totalDraws).toBeGreaterThan(30);
    expect(totalSkipped / (totalDraws + totalSkipped)).toBeGreaterThan(0.85);

    pixelBotScheduler.setReducedMotionForTest(true);
    expect(pixelBotScheduler.getStats().rafRunning).toBe(false);
    pixelBotScheduler.setReducedMotionForTest(false);

    pixelBotScheduler.setDocumentHiddenForTest(true);
    expect(pixelBotScheduler.getStats().rafRunning).toBe(false);
    pixelBotScheduler.setDocumentHiddenForTest(false);

    for (const unsub of unsubs) unsub();
    expect(pixelBotScheduler.getStats().registered).toBe(0);
    expect(pixelBotScheduler.getStats().rafRunning).toBe(false);
  });
});
