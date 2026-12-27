'use client';

import { CheckIcon, XIcon } from '@phosphor-icons/react';
import { useEffect, useRef } from 'react';

import { isDarkDocument, useIsDark } from '../../../hooks/use-is-dark';
import { useTranslations } from '../../../i18n';
import { useReducedMotion } from '../../../lib/reduced-motion';
import { cn } from '../../../lib/utils';
import { Button } from '../../../primitives/button';
import Hint from '../../../primitives/hint';
import Loading from '../../../primitives/loading';
import type { ComposerDictation } from './use-composer-dictation';
import { DICTATION_BARS } from './dictation-state';

/** One meter bar: 2 px wide with a 2 px gap. */
const BAR_WIDTH = 2;
const BAR_STEP = 4;
/** Below this level a bar is silence and draws at the baseline's opacity. */
const SILENCE = 0.04;
/** The opacity of silence: the muted dotted baseline. */
const QUIET_ALPHA = 0.3;
/**
 * Height curve: the meter level saturates on loud speech, so drawn linearly
 * most bars hit the ceiling and read as a flat block. Raising it to this power
 * spreads mid levels out, so a phrase keeps its shape and only peaks reach
 * full height.
 */
const HEIGHT_CURVE = 1.8;
/** Transcribing: one soft light crosses the frozen waveform every 1.6 s. */
const SWEEP_MS = 1600;
/** Half-width (px) of the sweep's light. */
const SWEEP_BAND = 72;
/** A bar's opacity outside the sweep while transcribing. */
const SWEEP_FLOOR = 0.25;

/** A new bar every 60 ms; between samples the waveform glides, it never jumps. */
const BAR_INTERVAL_MS = 60;
/**
 * How much of a new sample a bar takes (the rest is the bar before it): the
 * raw level flickers between 60 ms windows, and this softens it into a voice's
 * contour without lagging behind it.
 */
const LEVEL_SMOOTHING = 0.6;

/**
 * The live level as bars across the whole width, newest on the right. Before
 * the take has history, the empty slots are a dotted baseline, so the bar
 * reads as "listening" from the first frame. While the clip transcribes the
 * bars freeze and dim, and a soft light sweeps across them (`processing`):
 * the words being worked on are the progress, so no label is needed.
 *
 * Performance: the meter samples the microphone itself on an animation frame
 * and keeps its history in refs, so a take re-renders no React tree. A new
 * bar lands every 60 ms, and between samples the whole waveform slides left
 * by a fraction of a bar each frame, so it moves at the display's frame rate.
 */
function LevelMeter({
  live,
  sample,
  processing,
  sweep,
}: {
  /** Recording: sample and scroll. Off, the waveform holds still. */
  live: boolean;
  /** The microphone level now, 0..1. */
  sample: () => number;
  processing: boolean;
  /** Animate (the scroll and the processing light); off under reduced motion. */
  sweep: boolean;
}) {
  const dark = useIsDark();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const levelsRef = useRef<number[]>([]);
  /** 0..1: how far the waveform has slid toward the next bar. */
  const progressRef = useRef(0);
  /** The text colour, resolved once per theme, not on every frame. */
  const inkRef = useRef<string>('#000000');
  const processingRef = useRef(processing);
  /** Where the processing light is (px from the left), or null for none. */
  const sweepRef = useRef<number | null>(null);
  const drawRef = useRef<() => void>(() => {});
  const sampleRef = useRef(sample);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const draw = () => {
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      const ratio = window.devicePixelRatio || 1;
      const width = canvas.clientWidth;
      const height = canvas.clientHeight;
      if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
        canvas.width = Math.round(width * ratio);
        canvas.height = Math.round(height * ratio);
      }
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      ctx.clearRect(0, 0, width, height);
      const ink = inkRef.current;
      // Reduced motion has no sweep while transcribing: the frozen bars dim instead.
      const dim = processingRef.current && sweepRef.current === null ? 0.5 : 1;
      // One slot more than fits, so the slot sliding in from the right is drawn.
      const slots = Math.floor((width + BAR_STEP - BAR_WIDTH) / BAR_STEP) + 1;
      const history = levelsRef.current;
      const shift = progressRef.current * BAR_STEP;
      const offset = width - (slots * BAR_STEP - (BAR_STEP - BAR_WIDTH)) + BAR_STEP - shift;
      const light = sweepRef.current;
      for (let i = 0; i < slots; i++) {
        const level = history[history.length - slots + i];
        const x = offset + i * BAR_STEP;
        if (x < -BAR_WIDTH || x > width) continue;
        // 1 outside processing; under the sweep's light, up to 1 from the floor.
        const lit =
          light === null ? 1 : SWEEP_FLOOR + (1 - SWEEP_FLOOR) * Math.exp(-(((x - light) / SWEEP_BAND) ** 2));
        // Silence (and slots before the take) is the muted dotted baseline.
        if (level === undefined || level < SILENCE) {
          ctx.fillStyle = ink;
          ctx.globalAlpha = QUIET_ALPHA * lit * dim;
          ctx.beginPath();
          ctx.roundRect(x, height / 2 - 1, BAR_WIDTH, 2, 1);
          ctx.fill();
          continue;
        }
        // A voiced bar: one constant colour, its height how loud it was.
        ctx.fillStyle = ink;
        ctx.globalAlpha = lit * dim;
        const bar = Math.max(2, Math.round(Math.min(1, level) ** HEIGHT_CURVE * height));
        ctx.beginPath();
        ctx.roundRect(x, (height - bar) / 2, BAR_WIDTH, bar, 1);
        ctx.fill();
      }
    };
    drawRef.current = draw;
    draw();
    const observer = new ResizeObserver(draw);
    observer.observe(canvas);
    return () => observer.disconnect();
  }, []);

  // Theme and phase: resolve the colour once, then redraw.
  useEffect(() => {
    const canvas = canvasRef.current;
    sampleRef.current = sample;
    processingRef.current = processing;
    if (canvas) {
      // The token resolves to a modern color syntax (oklch, color-mix). A canvas
      // that cannot parse it keeps the sentinel: fall back to plain black or white.
      const probe = canvas.getContext('2d');
      if (probe) {
        probe.fillStyle = '#010203';
        probe.fillStyle = getComputedStyle(canvas).color;
        inkRef.current = probe.fillStyle === '#010203' ? (isDarkDocument() ? '#ffffff' : '#000000') : probe.fillStyle;
      }
    }
    drawRef.current();
  }, [sample, processing, dark]);

  // Recording: sample every 60 ms and slide between samples on every frame.
  useEffect(() => {
    if (!live) return;
    levelsRef.current = [];
    let frame = 0;
    let lastSample = performance.now();
    let smoothed = 0;
    const push = () => {
      const level = sampleRef.current();
      smoothed = smoothed + (level - smoothed) * LEVEL_SMOOTHING;
      levelsRef.current.push(smoothed);
      if (levelsRef.current.length > DICTATION_BARS) {
        levelsRef.current.shift();
      }
    };
    const tick = (now: number) => {
      // Catch up after a slow frame or a background tab, one bar per window.
      let behind = 0;
      while (now - lastSample >= BAR_INTERVAL_MS && behind < 8) {
        lastSample += BAR_INTERVAL_MS;
        push();
        behind++;
      }
      if (now - lastSample >= BAR_INTERVAL_MS) lastSample = now;
      progressRef.current = sweep ? Math.min(1, (now - lastSample) / BAR_INTERVAL_MS) : 0;
      drawRef.current();
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(frame);
      // Freeze on a whole bar, so transcribing starts from a still waveform.
      progressRef.current = 0;
      drawRef.current();
    };
  }, [live, sweep]);

  // The processing light: one pass left to right per SWEEP_MS, from off the
  // left edge to off the right edge, then again until the text arrives.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!processing || !sweep || !canvas) return;
    let frame = 0;
    const startedAt = performance.now();
    const tick = (now: number) => {
      const span = canvas.clientWidth + SWEEP_BAND * 2;
      sweepRef.current = -SWEEP_BAND + (((now - startedAt) % SWEEP_MS) / SWEEP_MS) * span;
      drawRef.current();
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(frame);
      sweepRef.current = null;
    };
  }, [processing, sweep]);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden
      className={cn(
        'h-7 min-w-0 flex-1',
        // Both ends fade instead of being cut: the oldest bars on the left,
        // the newest into Done on the right.
        '[mask-image:linear-gradient(to_right,transparent,black_3rem,black_calc(100%-2rem),transparent)]',
        // The ink: voiced bars at full strength, silence as faint dots.
        'text-foreground',
      )}
    />
  );
}

/**
 * A dictation take in progress. It takes the composer's whole toolbar row:
 * Discard, the live waveform across the full width, and Done. No clock and no
 * status text: the moving waveform says "recording", the light sweeping the
 * frozen waveform says "transcribing", and Done's spinner answers the click.
 * Done (or Enter) puts the words at the caret; Escape discards.
 */
export function DictationBar({ dictation }: { dictation: ComposerDictation }) {
  const t = useTranslations('dictation');
  const reduceMotion = useReducedMotion();
  const transcribing = dictation.phase === 'transcribing';

  return (
    <div
      role="group"
      aria-label={t('recording')}
      className="animate-in fade-in-0 flex w-full min-w-0 items-center gap-2 duration-(--duration-normal) motion-reduce:animate-none"
    >
      <Hint side="top" label={t('discard')}>
        <span className="inline-flex">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="rounded-full"
            aria-label={t('discard')}
            onClick={dictation.cancel}
          >
            <XIcon className="size-4" />
          </Button>
        </span>
      </Hint>
      {/* Reduced motion keeps the live level: it is the only sign the mic hears you. */}
      <LevelMeter
        live={dictation.phase === 'recording'}
        sample={dictation.level}
        processing={transcribing}
        sweep={!reduceMotion}
      />
      {/* Off screen: the change to transcribing is announced, never shown. */}
      <span role="status" className="sr-only">
        {transcribing ? t('transcribing') : ''}
      </span>
      {transcribing ? (
        <Button
          type="button"
          size="icon"
            className="rounded-full"
          aria-label={t('transcribing')}
          disabled
        >
          <Loading className="size-3.5 shrink-0" />
        </Button>
      ) : (
        <Hint side="top" label={t('finish')}>
          <span className="inline-flex">
            <Button
              type="button"
              size="icon"
            className="rounded-full"
              aria-label={t('finish')}
              onClick={dictation.finish}
            >
              <CheckIcon weight="bold" className="size-4" />
            </Button>
          </span>
        </Hint>
      )}
    </div>
  );
}
