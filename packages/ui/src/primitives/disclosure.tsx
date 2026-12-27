'use client';

import { DisclosureInPlaceContext } from '../lib/disclosure-in-place';
import { cn } from '../lib/utils';
import { AnimatePresence, m, MotionConfig, Transition, Variant, Variants } from 'motion/react';
import * as React from 'react';
import { createContext, useCallback, useContext, useId, useMemo, useRef, useState } from 'react';

export const DISCLOSURE_TRANSITION = { duration: 0.15, ease: 'easeOut' } as const;

const BASE_DISCLOSURE_VARIANTS: Variants = {
  expanded: {
    height: 'auto',
    opacity: 1,
  },
  collapsed: {
    height: 0,
    opacity: 0,
  },
};

export type DisclosureContextType = {
  open: boolean;
  toggle: () => void;
  /**
   * Minted once per disclosure so the trigger can point `aria-controls` at the
   * region it expands. `DisclosureContent` stamps the same id on its element —
   * a locally-minted id there could not be reached by the trigger, which is why
   * the attribute was missing entirely.
   */
  contentId: string;
  variants?: { expanded: Variant; collapsed: Variant };
};

const DisclosureContext = createContext<DisclosureContextType | undefined>(undefined);

/**
 * What activating the trigger should do. Extracted as a pure function so the
 * contract has something to test: `apps/web` has no browser test harness (only
 * `renderToStaticMarkup`), so a click cannot be simulated, and this is the exact
 * decision that was wrong before.
 *
 * `nextOpen` negates the value the disclosure is CURRENTLY RENDERING. The old
 * implementation negated a private copy of it instead, which is how a click
 * could resolve to the state the disclosure was already in and appear to do
 * nothing at all.
 */
export function resolveDisclosureToggle(state: { open: boolean; isControlled: boolean }): {
  nextOpen: boolean;
  /** Only an uncontrolled disclosure owns state. A controlled one holds none —
   *  keeping a copy is what produced the two-sources-of-truth bug. */
  writesInternalState: boolean;
} {
  return { nextOpen: !state.open, writesInternalState: !state.isControlled };
}

export type DisclosureProviderProps = {
  children: React.ReactNode;
  /** Controlled. Omit entirely (not `false`) for an uncontrolled disclosure. */
  open?: boolean;
  /** Uncontrolled starting value. Ignored when `open` is provided. */
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  variants?: { expanded: Variant; collapsed: Variant };
};

/**
 * Controlled OR uncontrolled, with exactly one source of truth for `open` —
 * the same contract every `@kortix/ui` primitive uses.
 *
 * This replaces a mirrored-state design that copied `open` into internal state
 * and reconciled the two in a `useEffect`. That shape produced the reported
 * "click does nothing, then it opens by itself" flakiness through four separate
 * defects, all of which are structural rather than incidental:
 *
 *  1. `toggle` computed `!internalCopy`, not `!open`. Any moment the copy and
 *     the prop disagreed, a click moved the disclosure the wrong way — or
 *     landed on the value it already had, so nothing visibly happened.
 *  2. The prop → copy sync ran in a PASSIVE effect, i.e. after paint. A
 *     prop-driven open animated a frame late and looked spontaneous, and in an
 *     exclusive accordion (session-scope-control.tsx) both sections were open
 *     together for that frame.
 *  3. `onOpenChange` was called from inside the `setState` updater. React
 *     requires updaters to be pure and is free to invoke them more than once;
 *     a parent whose handler toggles (`onOpenChange={() => toggleThing()}` —
 *     what both session lists pass) then nets to zero and never moves.
 *  4. `open` defaulted to `false`, so "controlled and closed" and "uncontrolled"
 *     were indistinguishable and no caller could opt out of being controlled.
 *
 * Here `open` is read straight from whichever source owns it, so a controlled
 * parent's change lands in the same commit as its own render, and `toggle`
 * always derives from the value actually on screen.
 */
function DisclosureProvider({
  children,
  open: openProp,
  defaultOpen = false,
  onOpenChange,
  variants,
}: DisclosureProviderProps) {
  const isControlled = openProp !== undefined;
  const contentId = useId();
  const [uncontrolledOpen, setUncontrolledOpen] = useState<boolean>(defaultOpen);
  const open = isControlled ? openProp : uncontrolledOpen;

  const openRef = useRef(open);
  openRef.current = open;
  const isControlledRef = useRef(isControlled);
  isControlledRef.current = isControlled;
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;

  const toggle = useCallback(() => {
    const { nextOpen, writesInternalState } = resolveDisclosureToggle({
      open: openRef.current,
      isControlled: isControlledRef.current,
    });
    if (writesInternalState) setUncontrolledOpen(nextOpen);
    // In the event handler, once — never inside a state updater.
    onOpenChangeRef.current?.(nextOpen);
  }, []);

  /**
   * A fresh object here re-rendered every `useDisclosure()` consumer on every
   * render of this provider, whether or not `open` had changed — and a session
   * transcript nests two to three disclosures per tool row (the chain step, the
   * tool's own collapsible, sometimes a group), so the churn multiplied by every
   * row on screen.
   */
  const value = useMemo(
    () => ({ open, toggle, contentId, variants }),
    [open, toggle, contentId, variants],
  );

  return <DisclosureContext.Provider value={value}>{children}</DisclosureContext.Provider>;
}

function useDisclosure() {
  const context = useContext(DisclosureContext);
  if (!context) {
    throw new Error('useDisclosure must be used within a DisclosureProvider');
  }
  return context;
}

export type DisclosureProps = {
  /**
   * Controlled value. Pass it WITH `onOpenChange`, or the disclosure is frozen
   * — there is no internal copy to fall back on any more, by design.
   * For "starts open, then the user decides", use `defaultOpen`.
   */
  open?: boolean;
  /** Uncontrolled starting value. Ignored when `open` is provided. */
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  children: React.ReactNode;
  className?: string;
  variants?: { expanded: Variant; collapsed: Variant };
  transition?: Transition;
  variant?: 'default' | 'outline';
};

function DisclosureRoot({
  className,
  children,
}: {
  className?: string;
  children: React.ReactNode;
}) {
  const { open } = useDisclosure();
  return (
    <div className={className} data-state={open ? 'open' : 'closed'}>
      {children}
    </div>
  );
}

export function Disclosure({
  open: openProp,
  defaultOpen,
  onOpenChange,
  children,
  className,
  transition = DISCLOSURE_TRANSITION,
  variants,
  variant = 'default',
}: DisclosureProps) {
  const childArray = React.Children.toArray(children);
  return (
    <MotionConfig transition={transition}>
      <DisclosureProvider
        open={openProp}
        defaultOpen={defaultOpen}
        onOpenChange={onOpenChange}
        variants={variants}
      >
        <DisclosureRoot
          className={cn(
            variant === 'outline' && 'group border-border w-full rounded-lg border shadow-none',
            className,
          )}
        >
          {childArray[0]}
          {childArray[1]}
        </DisclosureRoot>
      </DisclosureProvider>
    </MotionConfig>
  );
}

export function DisclosureTrigger({
  children,
  className,
  variant = 'default',
}: {
  children: React.ReactNode;
  className?: string;
  variant?: 'default' | 'outline';
}) {
  const { toggle, open, contentId } = useDisclosure();

  return (
    <>
      {React.Children.map(children, (child) => {
        if (!React.isValidElement(child)) return child;

        // Type the child element more specifically
        type ButtonLikeProps = {
          onClick?: React.MouseEventHandler;
          role?: string;
          'aria-expanded'?: boolean;
          'aria-controls'?: string;
          tabIndex?: number;
          onKeyDown?: React.KeyboardEventHandler;
          className?: string;
        };

        const typedChild = child as React.ReactElement<ButtonLikeProps>;
        const childClassName = typedChild.props.className;
        // Composed, never replaced: a tooltip around the trigger closes on its
        // own onClick. A keyboard toggle is an activation (a native button's
        // Enter is a click), so it runs the child's onClick too.
        const activate = (event: React.SyntheticEvent) => {
          typedChild.props.onClick?.(event as React.MouseEvent);
          toggle();
        };

        return React.cloneElement(typedChild, {
          onClick: activate,
          role: 'button',
          'aria-expanded': open,
          // The region is unmounted or hidden while collapsed, so only promise an
          // id that is actually on the page. A trigger whose content lives outside
          // `DisclosureContent` declares the prop itself, even as `undefined`
          // when no ids exist (`TurnWorkFold`), and that wins.
          'aria-controls': !open ? undefined : 'aria-controls' in typedChild.props ? typedChild.props['aria-controls'] : contentId,
          tabIndex: 0,
          onKeyDown: (e: React.KeyboardEvent) => {
            typedChild.props.onKeyDown?.(e);
            if (e.defaultPrevented) return;
            if (e.key === 'Enter' || e.key === ' ') {
              // Activate before preventing the default: a composed handler
              // (a tooltip trigger's) may skip a prevented event.
              activate(e);
              e.preventDefault();
            }
          },
          className: cn(
            className,
            'select-none',
            childClassName,
            variant === 'outline' &&
              'group-data-[state=open]:rounded-b-none group-data-[state=open]:border-b-0',
          ),
        });
      })}
    </>
  );
}

type DisclosureContentProps = {
  children: React.ReactNode;
  className?: string;
  contentClassName?: string;
  variant?: 'default' | 'outline';
};

/**
 * Content that takes its whole height in one layout and fades in. Once opened it stays mounted
 * and `hidden` while closed: opening it again highlights nothing anew, and a row inside it keeps
 * its own open state and scroll position. It still renders with its parent, so a body closed while
 * its work runs settles when the work does (its rows are memoized: an unchanged one is skipped).
 */
function InPlaceContent({ children, className, contentClassName, variant }: DisclosureContentProps) {
  const { open, contentId } = useDisclosure();
  const [mounted, setMounted] = useState(open);
  // Content that is open when it mounts was already there: only an opening fades in.
  const [fades, setFades] = useState(!open);
  if (open && !mounted) setMounted(true);
  if (!open && !fades) setFades(true);
  return (
    <div className={cn('overflow-hidden', variant === 'outline' && 'group-data-[state=open]:rounded-b-lg', className)}>
      {mounted && (
        <div
          id={contentId}
          hidden={!open}
          className={cn(fades && 'animate-in fade-in-0 duration-normal ease-out', contentClassName)}
        >
          {children}
        </div>
      )}
    </div>
  );
}

export function DisclosureContent(props: DisclosureContentProps) {
  return useContext(DisclosureInPlaceContext) ? <InPlaceContent {...props} /> : <AnimatedContent {...props} />;
}

function AnimatedContent({ children, className, contentClassName, variant = 'default' }: DisclosureContentProps) {
  const { open, variants, contentId } = useDisclosure();

  const combinedVariants = useMemo<Variants>(
    () =>
      variants
        ? {
            expanded: { ...BASE_DISCLOSURE_VARIANTS.expanded, ...variants.expanded },
            collapsed: { ...BASE_DISCLOSURE_VARIANTS.collapsed, ...variants.collapsed },
          }
        : BASE_DISCLOSURE_VARIANTS,
    [variants],
  );

  return (
    <div
      className={cn(
        'overflow-hidden',
        variant === 'outline' && 'group-data-[state=open]:rounded-b-lg',
        className,
      )}
    >
      <AnimatePresence initial={false}>
        {open && (
          <m.div
            id={contentId}
            initial="collapsed"
            animate="expanded"
            exit="collapsed"
            variants={combinedVariants}
            className={contentClassName}
          >
            {children}
          </m.div>
        )}
      </AnimatePresence>
    </div>
  );
}

export type DisclosureBodyProps = {
  children: React.ReactNode;
  className?: string;
};

export function DisclosureBody({ children, className }: DisclosureBodyProps) {
  return <div className={cn('p-3 pt-0', className)}>{children}</div>;
}

export default {
  Disclosure,
  DisclosureBody,
  DisclosureProvider,
  DisclosureTrigger,
  DisclosureContent,
};
