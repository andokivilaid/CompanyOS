'use client';

import { cn } from '@kortix/ui';
import { Button } from '@kortix/ui/button';
import { CountBadge } from '@kortix/ui/count-badge';
import { ProgressRing } from '@kortix/ui/progress-ring';
import {
  ArrowUpIcon,
  CaretDownIcon,
  CaretUpDownIcon,
  DotsThreeIcon,
  FolderSimpleIcon,
  GaugeIcon,
  GlobeSimpleIcon,
  MagnifyingGlassIcon,
  NavigationArrowIcon,
  PaperclipIcon,
  ShareIcon,
  SquaresFourIcon,
  TerminalIcon,
} from '@phosphor-icons/react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { CustomizeGlyph } from './customize-glyph';

import { SessionStatusMark } from './session-status-mark';

/**
 * The Kortix session screen, rebuilt as live DOM for the landing hero (Paper
 * "Kortix 2", HVL-0). It is drawn once at the board's size, 1264 × 860, and
 * scaled to the column, so it reads as the product at
 * every width instead of reflowing into something the product never shows.
 *
 * Every name and number is a synthetic "Arcadia" fixture.
 */

export const W = 1264;
export const H = 860;

const TODAY = [
  'Monday revenue report',
  'Triage support tickets',
  'Review change request',
  'Q4 board deck',
];

// Mostly live work, in the sidebar's own glyphs (session-status-mark.tsx):
//   running      the agent is working: green arc with a fading trail
//   done         the agent is idle, ready for a prompt: green dot ring
//   needs-you    waiting on you: blue question (answer) or diff (review)
//   stopped      asleep: gray ring
type RowStatus =
  | { status: 'running' | 'done' | 'stopped' }
  | { status: 'needs-you'; waitingOn: 'answer' | 'review' };
const STATUS: Record<string, RowStatus> = {
  'Quiet deals follow-up': { status: 'running' },
  'Monday revenue report': { status: 'running' },
  'Triage support tickets': { status: 'running' },
  'Review change request': { status: 'needs-you', waitingOn: 'review' },
  'Q4 board deck': { status: 'done' },
  'Renewal emails': { status: 'needs-you', waitingOn: 'answer' },
  'Onboard a new hire': { status: 'running' },
  'Weekly pipeline summary': { status: 'done' },
  'Clean up the vendor list': { status: 'stopped' },
  'Fix the onboarding docs': { status: 'running' },
};

function RowStatusMark({ row }: { row: RowStatus }) {
  return (
    <span className="flex size-4 shrink-0 items-center justify-center">
      <SessionStatusMark {...row} />
    </span>
  );
}
const THIS_WEEK = [
  'Renewal emails',
  'Onboard a new hire',
  'Weekly pipeline summary',
  'Clean up the vendor list',
  'Fix the onboarding docs',
];

/** Fits the fixed-size board to its column. */
export function useFitScale(frame: React.RefObject<HTMLElement | null>) {
  const [scale, setScale] = useState(1);
  useEffect(() => {
    const el = frame.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => {
      if (entry) setScale(entry.contentRect.width / W);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [frame]);
  return scale;
}

function SessionRow({
  label,
  count,
  active,
  onSelect,
}: {
  label: string;
  count?: number;
  active: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-current={active || undefined}
      className={cn(
        'focus-visible:ring-kortix-base flex h-9 w-full shrink-0 items-center justify-between rounded-lg px-2 text-left outline-none focus-visible:ring-1',
        active ? 'bg-active' : 'hover:bg-hover',
      )}
    >
      <span className="flex items-center gap-2.5">
        <RowStatusMark row={STATUS[label] ?? { status: 'stopped' }} />
        <span className="text-sm whitespace-nowrap">{label}</span>
      </span>
      {count ? <CountBadge count={count} /> : null}
    </button>
  );
}

function Sidebar({ session }: { session?: string }) {
  const today = session ? [session, ...TODAY.slice(0, -1)] : TODAY;
  const [active, setActive] = useState<string>(today[0]);
  return (
    <aside className="bg-sidebar border-sidebar-border flex w-68 shrink-0 flex-col border-r">
      <div className="flex h-15 shrink-0 items-center justify-between pr-4 pl-4">
        <div className="flex items-center gap-2">
          <span className="bg-foreground text-background flex size-6 items-center justify-center rounded-md text-xs font-semibold">
            A
          </span>
          <span className="text-sm font-medium">Arcadia</span>
          <CaretUpDownIcon className="text-muted-foreground size-3.5 shrink-0" />
        </div>
        <MagnifyingGlassIcon className="size-4" />
      </div>

      <div className="flex flex-col gap-0.5 px-2 pt-1 pb-4">
        <div className="flex h-9 items-center gap-2.5 px-2">
          <NavigationArrowIcon className="size-4 shrink-0 rotate-90" />
          <span className="text-sm">New session</span>
        </div>
        <div className="flex h-9 items-center justify-between rounded-lg px-2">
          <span className="flex items-center gap-2.5">
            <CustomizeGlyph className="size-4 shrink-0" />
            <span className="text-sm">Customize</span>
          </span>
          <CountBadge count={4} />
        </div>
        <div className="flex h-9 items-center gap-2.5 px-2">
          <FolderSimpleIcon className="size-4 shrink-0" />
          <span className="text-sm">Drive</span>
        </div>
        <div className="flex h-9 items-center gap-2.5 px-2">
          <SquaresFourIcon className="size-4 shrink-0" />
          <span className="text-sm">Apps</span>
        </div>
      </div>

      <div className="text-muted-foreground flex h-8 items-center justify-between px-4 text-sm">
        <span>Sessions</span>
        <DotsThreeIcon aria-hidden className="size-4" />
      </div>
      <nav aria-label="Sessions" className="flex flex-col px-2">
        <p className="text-muted-foreground h-8 px-2 pt-1.5 text-sm">Today</p>
        {today.map((label) => (
          <SessionRow
            key={label}
            label={label}
            count={label === 'Review change request' ? 1 : undefined}
            active={active === label}
            onSelect={() => setActive(label)}
          />
        ))}
        <p className="text-muted-foreground h-8 px-2 pt-2.5 text-sm">This week</p>
        {THIS_WEEK.map((label) => (
          <SessionRow
            key={label}
            label={label}
            active={active === label}
            onSelect={() => setActive(label)}
          />
        ))}
      </nav>
    </aside>
  );
}

/**
 * The composer, built from the same parts and classes as the app's
 * ComposerCard: the card (editor + toolbar with the model and effort pickers
 * and the round send button), then the underbar (attach, agent, context ring).
 */
export function Composer({ text }: { text: string }) {
  return (
    <div className="bg-background absolute bottom-0 left-1/2 flex w-152 -translate-x-1/2 flex-col pt-4">
      <div className="bg-background border-border relative w-full rounded-2xl border pt-3">
        <div className="flex min-w-0 flex-col px-2 pb-2">
          <div className="relative min-w-0 cursor-text px-1 pb-9 text-sm">
            {text ? (
              <p className="text-foreground">
                {text}
                <span
                  aria-hidden
                  className="bg-foreground ml-px inline-block h-4 w-px align-middle"
                />
              </p>
            ) : (
              <p className="text-muted-foreground truncate">
                Type / for skills, commands, and files
              </p>
            )}
          </div>
          <div className="flex items-center justify-between gap-1">
            <div className="flex min-w-0 items-center gap-1">
              <Button
                type="button"
                variant="ghost"
                className="text-muted-foreground rounded-xl"
              >
                <span className="max-w-30 truncate">Sonnet 5.5</span>
                <CaretDownIcon className="size-3" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                className="text-muted-foreground gap-1.5 rounded-xl"
              >
                <GaugeIcon className="size-4 shrink-0" />
                <span>Auto</span>
                <CaretDownIcon className="size-3 opacity-50" />
              </Button>
            </div>
            <Button
              type="button"
              size="icon"
              aria-label="Send message"
              disabled={!text}
              className="duration-slow shrink-0 rounded-full p-0 transition-[color,background-color,opacity,scale] ease-out active:scale-[0.96]"
            >
              <ArrowUpIcon className="size-4" />
            </Button>
          </div>
        </div>
      </div>
      <div className="flex items-center justify-between gap-2 px-px pt-1.5 pb-2">
        <div className="flex min-w-0 items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Attach files"
            className="text-muted-foreground"
          >
            <PaperclipIcon className="size-4 shrink-0" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            className="text-muted-foreground rounded-xl"
          >
            <span className="max-w-[100px] truncate">Kortix</span>
            <CaretDownIcon className="size-3" />
          </Button>
        </div>
        <span className="flex size-8 items-center justify-center" aria-hidden>
          <ProgressRing value={18} progressClassName="text-kortix-blue" className="size-4" />
        </span>
      </div>
    </div>
  );
}

const DEV_TOOLS = [
  { id: 'terminal', label: 'Terminal', Icon: TerminalIcon },
  { id: 'browser', label: 'Browser', Icon: GlobeSimpleIcon },
  { id: 'files', label: 'Files', Icon: FolderSimpleIcon },
] as const;

/**
 * The session header's tools, as in session-site-header.tsx: ghost icon
 * buttons with a tooltip, then Share. Here a click marks the tool open (the
 * window has no panel to show), so the controls answer like the real ones.
 */
export function HeaderTools({ sharing }: { sharing: boolean }) {
  const [picked, setOpen] = useState<string | null>(null);
  const open = sharing ? 'share' : picked;
  const toggle = (id: string) => setOpen((current) => (current === id ? null : id));
  return (
    <div className="flex items-center gap-1.5">
      {DEV_TOOLS.map(({ id, label, Icon }) => (
        <span key={id} className="group/tool relative flex">
          <Button
            variant="ghost"
            size="icon"
            aria-label={label}
            aria-pressed={open === id}
            onClick={() => toggle(id)}
            className="text-foreground aria-pressed:bg-active cursor-pointer transition-colors active:scale-[0.96]"
          >
            <Icon className="size-4" />
          </Button>
          {/* The app's hint, in CSS: the button carries the name, so this is for the eye only. */}
          <span
            aria-hidden
            className="bg-foreground text-background pointer-events-none invisible absolute top-full left-1/2 z-10 mt-1 -translate-x-1/2 rounded-md px-2.5 py-1 text-sm leading-normal whitespace-nowrap group-hover/tool:visible group-hover/tool:transition-[visibility] group-hover/tool:duration-fast group-hover/tool:delay-80 group-has-focus-visible/tool:visible"
          >
            {label}
          </span>
        </span>
      ))}
      <Button
        variant="ghost"
        aria-pressed={open === 'share'}
        onClick={() => toggle('share')}
        className="aria-pressed:bg-active cursor-pointer rounded-lg active:scale-[0.96]"
      >
        <ShareIcon />
        Share
      </Button>
    </div>
  );
}

/**
 * The app's chrome at board size, scaled to the column: the glass ring, the
 * sidebar, then the page.
 */
export function AppBoard({
  session,
  framed = true,
  children,
}: {
  /** A session to list first under Today, selected. */
  session?: string;
  /** false: no glass ring or border, for a host that draws the frame itself. */
  framed?: boolean;
  children: ReactNode;
}) {
  const frame = useRef<HTMLDivElement>(null);
  const scale = useFitScale(frame);
  const app = (
    <div
      className={cn(
        'bg-background text-foreground relative flex size-full overflow-hidden',
        framed && 'rounded-2xl border',
      )}
    >
      <Sidebar session={session} />
      {children}
    </div>
  );
  return (
    <div ref={frame} className="relative w-full" style={{ aspectRatio: `${W} / ${H}` }}>
      <div
        className="absolute top-0 left-0 origin-top-left"
        style={{ width: W, height: H, transform: `scale(${scale})` }}
      >
        {/* Glass ring: an 8px lip of the band showing through, then the app. */}
        {framed ? (
          <div className="bg-background/20 ring-border flex size-full rounded-3xl p-2 ring-1">
            {app}
          </div>
        ) : (
          app
        )}
      </div>
    </div>
  );
}
