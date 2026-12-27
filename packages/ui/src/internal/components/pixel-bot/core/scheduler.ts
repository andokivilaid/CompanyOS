/**
 * Single shared `requestAnimationFrame` scheduler for all mounted Sculptured Pixel Bots.
 *
 * Performance guarantees:
 *   - Exactly ONE `rAF` loop runs regardless of whether 1 or 50 avatars are mounted.
 *   - Automatically stops the `rAF` loop when 0 animated avatars are visible, or
 *     when `document.hidden === true`, or when `prefers-reduced-motion: reduce`.
 *   - Uses a single shared `IntersectionObserver` (`rootMargin: '48px'`) to pause
 *     offscreen rows automatically.
 *   - Caps compact avatars (<= 40px) at ~30fps while keeping interactive/hero avatars at 60fps.
 *   - Exposes live metrics via `getPixelBotSchedulerStats()` for profiling & evidence.
 */

export interface PixelBotTickEntry {
  /** Element observed by `IntersectionObserver` for offscreen pausing. */
  element: Element | null;
  /** Whether this avatar needs periodic ticks (false for static thumbnails / archived). */
  animated: boolean;
  /** Minimum interval between ticks in ms (`0` = 60fps, `33` = ~30fps for compact rows). */
  minIntervalMs: number;
  /** Return `true` if the canvas was actually redrawn, `false` if skipped via dirty-key check. */
  tick: (timeSec: number) => boolean;
}

interface InternalEntry extends PixelBotTickEntry {
  visible: boolean;
  lastTickMs: number;
}

export interface PixelBotSchedulerStats {
  registered: number;
  visible: number;
  activeAnimating: number;
  rafRunning: boolean;
  reducedMotion: boolean;
  documentHidden: boolean;
  totalFrames: number;
  totalDraws: number;
  skippedIdleDraws: number;
  lastFrameMs: number;
  avgFrameMs: number;
}

class PixelBotScheduler {
  private readonly entries = new Set<InternalEntry>();
  private readonly elementToEntry = new Map<Element, InternalEntry>();
  private io: IntersectionObserver | null = null;
  private rafId: number | null = null;
  private listenersBound = false;
  private reducedMotion = false;
  private documentHidden = false;

  // Rolling perf telemetry
  private totalFrames = 0;
  private totalDraws = 0;
  private skippedIdleDraws = 0;
  private lastFrameMs = 0;
  private avgFrameMs = 0;

  private ensureBrowserListeners(): void {
    if (this.listenersBound || typeof window === 'undefined') return;
    this.listenersBound = true;

    if (typeof document !== 'undefined') {
      this.documentHidden = document.hidden;
      document.addEventListener('visibilitychange', this.onVisibilityChange);
    }

    if (typeof window.matchMedia === 'function') {
      const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
      this.reducedMotion = mq.matches;
      const onMotion = (e: MediaQueryListEvent) => {
        this.reducedMotion = e.matches;
        this.syncLoop();
      };
      if (typeof mq.addEventListener === 'function') mq.addEventListener('change', onMotion);
    }

    if (typeof IntersectionObserver !== 'undefined') {
      this.io = new IntersectionObserver(
        (records) => {
          for (const rec of records) {
            const entry = this.elementToEntry.get(rec.target);
            if (entry) entry.visible = rec.isIntersecting;
          }
          this.syncLoop();
        },
        { rootMargin: '48px' },
      );
    }
  }

  private readonly onVisibilityChange = (): void => {
    this.documentHidden = typeof document !== 'undefined' ? document.hidden : false;
    this.syncLoop();
  };

  register(entry: PixelBotTickEntry): () => void {
    this.ensureBrowserListeners();
    const internal: InternalEntry = {
      ...entry,
      // Default to visible when IntersectionObserver is unavailable (e.g., SSR/tests)
      visible: this.io === null || entry.element === null ? true : true,
      lastTickMs: 0,
    };
    this.entries.add(internal);
    if (entry.element && this.io) {
      this.elementToEntry.set(entry.element, internal);
      this.io.observe(entry.element);
    }
    this.syncLoop();

    return () => {
      this.entries.delete(internal);
      if (internal.element) {
        this.elementToEntry.delete(internal.element);
        this.io?.unobserve(internal.element);
      }
      this.syncLoop();
    };
  }

  private hasActiveEntries(): boolean {
    if (this.documentHidden || this.reducedMotion) return false;
    for (const entry of this.entries) {
      if (entry.animated && entry.visible) return true;
    }
    return false;
  }

  private syncLoop(): void {
    const shouldRun = this.hasActiveEntries();
    if (shouldRun && this.rafId === null && typeof requestAnimationFrame === 'function') {
      this.rafId = requestAnimationFrame(this.frame);
    } else if (!shouldRun && this.rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  private readonly frame = (nowMs: number): void => {
    this.rafId = null;
    if (!this.hasActiveEntries()) return;

    const t0 = typeof performance !== 'undefined' ? performance.now() : nowMs;
    const timeSec = nowMs * 0.001;

    for (const entry of this.entries) {
      if (!entry.animated || !entry.visible) continue;
      if (entry.minIntervalMs > 0 && nowMs - entry.lastTickMs < entry.minIntervalMs) continue;
      entry.lastTickMs = nowMs;
      const didDraw = entry.tick(timeSec);
      if (didDraw) this.totalDraws++;
      else this.skippedIdleDraws++;
    }

    const elapsed = (typeof performance !== 'undefined' ? performance.now() : nowMs) - t0;
    this.totalFrames++;
    this.lastFrameMs = elapsed;
    this.avgFrameMs =
      this.totalFrames === 1 ? elapsed : this.avgFrameMs * 0.92 + elapsed * 0.08;

    if (this.hasActiveEntries()) {
      this.rafId = requestAnimationFrame(this.frame);
    }
  };

  /** Manually advance one tick (for deterministic benchmarks & unit tests). */
  stepForTest(nowMs: number): { draws: number; skipped: number; elapsedMs: number } {
    const t0 = typeof performance !== 'undefined' ? performance.now() : nowMs;
    const timeSec = nowMs * 0.001;
    let draws = 0;
    let skipped = 0;
    for (const entry of this.entries) {
      if (!entry.animated || !entry.visible) continue;
      if (entry.minIntervalMs > 0 && nowMs - entry.lastTickMs < entry.minIntervalMs) continue;
      entry.lastTickMs = nowMs;
      if (entry.tick(timeSec)) draws++;
      else skipped++;
    }
    const elapsedMs = (typeof performance !== 'undefined' ? performance.now() : nowMs) - t0;
    this.totalFrames++;
    this.totalDraws += draws;
    this.skippedIdleDraws += skipped;
    this.lastFrameMs = elapsedMs;
    this.avgFrameMs = this.totalFrames === 1 ? elapsedMs : this.avgFrameMs * 0.92 + elapsedMs * 0.08;
    return { draws, skipped, elapsedMs };
  }

  setReducedMotionForTest(enabled: boolean): void {
    this.reducedMotion = enabled;
    this.syncLoop();
  }

  setDocumentHiddenForTest(hidden: boolean): void {
    this.documentHidden = hidden;
    this.syncLoop();
  }

  getStats(): PixelBotSchedulerStats {
    let visible = 0;
    let activeAnimating = 0;
    for (const entry of this.entries) {
      if (entry.visible) visible++;
      if (entry.visible && entry.animated) activeAnimating++;
    }
    return {
      registered: this.entries.size,
      visible,
      activeAnimating,
      rafRunning: this.rafId !== null,
      reducedMotion: this.reducedMotion,
      documentHidden: this.documentHidden,
      totalFrames: this.totalFrames,
      totalDraws: this.totalDraws,
      skippedIdleDraws: this.skippedIdleDraws,
      lastFrameMs: Number(this.lastFrameMs.toFixed(3)),
      avgFrameMs: Number(this.avgFrameMs.toFixed(3)),
    };
  }

  resetStats(): void {
    this.totalFrames = 0;
    this.totalDraws = 0;
    this.skippedIdleDraws = 0;
    this.lastFrameMs = 0;
    this.avgFrameMs = 0;
  }
}

export const pixelBotScheduler = new PixelBotScheduler();

export function getPixelBotSchedulerStats(): PixelBotSchedulerStats {
  return pixelBotScheduler.getStats();
}
