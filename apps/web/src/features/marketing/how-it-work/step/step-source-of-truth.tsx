'use client';

import { cn } from '@kortix/ui';
import { useLocalizedUiCatalog } from '@kortix/ui/i18n';
import { useReducedMotion } from '@kortix/ui/internal/hooks/use-reduced-motion';
import { BotMarkTile } from '@kortix/ui/internal/components/bot-mark';
import { BookOpenIcon, CpuIcon, LightningIcon, PlugIcon, ShieldIcon, SparkleIcon } from '@phosphor-icons/react';
import { useEffect, useLayoutEffect, useRef, useState, type ComponentType, type ReactNode } from 'react';

import { usePanelActivity } from '../use-step-showcase';

/**
 * Layer 01 — the repo is the company, drawn as its activity feed (Paper
 * "Kortix 2", source of truth v2, Q26).
 *
 * Four changes stacked newest first, each one fainter and narrower than the
 * one above it, over the line "Every change lands in acme-co". While the
 * panel is on screen a new change arrives at the top every few seconds and
 * the oldest falls off the bottom, so the repo reads as something that keeps
 * moving, not a settings page.
 *
 * ACCURACY GATE — every change is something that verifiably lives in the repo:
 *   - Skills, agents and memory are folders at the repo root.
 *   - Rules, triggers, connectors and the machine are declared in `kortix.yaml`.
 * `acme-co` is a placeholder, not a customer.
 *
 * MOTION. Rows slide down from the place they held, the new row drops in from
 * above, the old one fades out where it stood. Reduced motion shows the first
 * four changes and never cycles.
 */

type Kind = 'skills' | 'rules' | 'triggers' | 'agents' | 'memory' | 'connectors' | 'machine';

const ICONS: Record<Exclude<Kind, 'agents'>, ComponentType<{ className?: string }>> = {
  skills: SparkleIcon,
  rules: ShieldIcon,
  triggers: LightningIcon,
  memory: BookOpenIcon,
  connectors: PlugIcon,
  machine: CpuIcon,
};

/** The feed, newest first. Rows past the fourth arrive one by one. */
const CHANGES: { id: string; kind: Kind; title: string; label: string }[] = [
  { id: 'skill', kind: 'skills', title: 'New skill: weekly report', label: 'Skills' },
  { id: 'rule', kind: 'rules', title: 'Finance can read billing', label: 'Rules' },
  { id: 'trigger', kind: 'triggers', title: 'Runs every Monday at 9:00', label: 'Triggers' },
  { id: 'agent', kind: 'agents', title: 'Support agent added', label: 'Agents' },
  { id: 'memory', kind: 'memory', title: 'Three notes from a refund thread', label: 'Memory' },
  { id: 'connector', kind: 'connectors', title: 'Linear connected', label: 'Connectors' },
  { id: 'machine', kind: 'machine', title: 'Machine image updated', label: 'Machine' },
];

const COPY = { caption: 'Every change lands in', repo: 'acme-co' };

const VISIBLE = 4;
/** Relative time per slot, newest first. */
const AGES = ['now', '2m', '1h', '3h'];
/** Each slot down the stack: fainter, and a little narrower. */
const OPACITY = [1, 0.8, 0.6, 0.4];
const WIDTH = ['max-w-98', 'max-w-92', 'max-w-87', 'max-w-81'];
/** Long enough to read one row, short enough to feel live. */
const TICK_MS = 2800;

const EASE_OUT = 'cubic-bezier(0.22, 1, 0.36, 1)';
/** `duration-slow`, for the slide the script plays beside the CSS transitions. */
const MOVE_MS = 300;

export function StepSourceOfTruth(): ReactNode {
  const changes = useLocalizedUiCatalog(CHANGES);
  const copy = useLocalizedUiCatalog(COPY);
  const reduced = useReducedMotion();
  const { ref: rootRef, visible: onScreen, drawn: entered } = usePanelActivity();
  const feedRef = useRef<HTMLUListElement>(null);
  const canSlide = useRef(true);
  // `head` is the index of the newest change; the feed shows the four from it,
  // walking backwards through the list so the next arrival is always new.
  const [head, setHead] = useState(0);
  // The first four stagger in once; later arrivals do not.
  const [ticked, setTicked] = useState(false);

  useEffect(() => {
    if (reduced || !onScreen) return;
    const id = window.setInterval(
      () => {
        setTicked(true);
        setHead((h) => (h - 1 + CHANGES.length) % CHANGES.length);
      },
      TICK_MS,
    );
    return () => window.clearInterval(id);
  }, [reduced, onScreen]);

  // An arrival moves every row one place down: slide each from the place above.
  useLayoutEffect(() => {
    const [first, ...rest] = feedRef.current?.querySelectorAll('li') ?? [];
    if (!ticked || !first || !canSlide.current) return;
    const place = rest[0].offsetTop - first.offsetTop;
    try {
      for (const row of rest.slice(0, VISIBLE - 1)) {
        row.animate([{ transform: `translateY(${-place}px)` }, { transform: 'none' }], {
          duration: MOVE_MS,
          easing: EASE_OUT,
        });
      }
    } catch (error) {
      // A patched or synthetic DOM can throw here, as in the hero (KRTX-4513).
      // The slide is an enhancement: without it each row takes its new place at once.
      canSlide.current = false;
      console.warn('[marketing] activity feed slide unavailable', error);
    }
  }, [head, ticked]);

  // After the first arrival a fifth row is drawn: the one that just fell off, fading out.
  const rows = Array.from(
    { length: ticked ? VISIBLE + 1 : VISIBLE },
    (_, slot) => changes[(head + slot) % changes.length],
  );

  return (
    <div
      ref={rootRef}
      className="flex h-full min-h-0 w-full flex-col items-center justify-center gap-2"
    >
      <ul ref={feedRef} className="relative flex w-full flex-col items-center gap-2">
        {rows.map((change, slot) => {
          const Icon = change.kind === 'agents' ? null : ICONS[change.kind];
          const leaving = slot === VISIBLE;
          return (
            <li
              key={change.id}
              aria-hidden={leaving || undefined}
              style={{
                opacity: entered && !leaving ? OPACITY[slot] : 0,
                transitionDelay: ticked ? undefined : `${slot * 60}ms`,
              }}
              className={cn(
                'bg-background border-border flex w-full items-center gap-3 rounded-2xl border px-4 py-3 transition-[opacity,max-width,translate] ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none',
                WIDTH[Math.min(slot, VISIBLE - 1)],
                slot === 0 && 'shadow-sm',
                slot === 0 && ticked && 'starting:-translate-y-3 starting:opacity-0!',
                leaving
                  ? 'duration-moderate pointer-events-none absolute inset-x-0 bottom-0 mx-auto'
                  : 'duration-slow',
              )}
            >
              <span className="bg-card text-foreground flex size-8 shrink-0 items-center justify-center rounded-xl">
                {Icon ? (
                  <Icon className="size-4" />
                ) : (
                  <BotMarkTile bot={{ bot_id: 'support' }} tile={30} animated={false} className="rounded-md" />
                )}
              </span>
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="text-foreground truncate text-sm font-medium">{change.title}</span>
                <span className="text-muted-foreground text-xs">{change.label}</span>
              </span>
              <span className="text-muted-foreground shrink-0 text-xs tabular-nums">
                {AGES[Math.min(slot, VISIBLE - 1)]}
              </span>
            </li>
          );
        })}
      </ul>

      <p
        className={cn(
          'text-muted-foreground pt-3 text-sm transition-opacity delay-300 duration-slow ease-out motion-reduce:transition-none',
          !entered && 'opacity-0',
        )}
      >
        {copy.caption} <span className="text-foreground font-mono">{copy.repo}</span>
      </p>
    </div>
  );
}
