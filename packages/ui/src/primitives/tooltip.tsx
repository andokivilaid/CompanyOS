'use client';

import { Tooltip as TooltipPrimitive } from '@base-ui/react/tooltip';
import * as React from 'react';

import {
  asChildRender,
  FLOATING_LAYER_ATTR,
  splitPosition,
  stateRender,
  type LegacyPositionProps,
} from '../lib/base-ui-compat';
import { withPortalContainer } from '../lib/portal-container';
import { cn } from '../lib/utils';

const TooltipPortal = withPortalContainer(TooltipPrimitive.Portal);

// `delayed-open` is the open value Radix gave a tooltip that opened on hover.
const tooltipState = (s: { open?: boolean }) => (s.open ? 'delayed-open' : 'closed');

/** The hover delay, set on `Tooltip` (per tooltip) or `TooltipProvider` (for a subtree). */
const TooltipDelayContext = React.createContext<number | undefined>(undefined);

/** True under a `TooltipProvider`: its tooltips share one delay group. */
const TooltipGroupContext = React.createContext(false);

/**
 * Milliseconds the pointer must rest on a trigger before the first tooltip opens.
 * Base UI restarts this timer on every mouse move, so the felt delay is longer
 * than the number: 300 read as about one second. 80 stays under the ~100 ms
 * that reads as instant and still skips a pointer that sweeps past.
 */
export const TOOLTIP_OPEN_DELAY = 80;

/** After a tooltip closes, other tooltips in its group open with no delay for this long. */
export const TOOLTIP_SKIP_DELAY = 400;

/** True when a `TooltipProvider` is above, so a new tooltip joins its group. */
export function useInTooltipGroup(): boolean {
  return React.useContext(TooltipGroupContext);
}

function TooltipProvider({
  delayDuration,
  skipDelayDuration,
  children,
}: {
  delayDuration?: number;
  skipDelayDuration?: number;
  /** Accepted for Radix parity; Base UI popups are hoverable unless the root disables it. */
  disableHoverableContent?: boolean;
  children?: React.ReactNode;
}) {
  return (
    <TooltipPrimitive.Provider
      delay={delayDuration ?? TOOLTIP_OPEN_DELAY}
      timeout={skipDelayDuration ?? TOOLTIP_SKIP_DELAY}
    >
      <TooltipGroupContext.Provider value>
        <TooltipDelayContext.Provider value={delayDuration}>
          {children}
        </TooltipDelayContext.Provider>
      </TooltipGroupContext.Provider>
    </TooltipPrimitive.Provider>
  );
}

export interface TooltipProps {
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  delayDuration?: number;
  disableHoverableContent?: boolean;
  children?: React.ReactNode;
}

/** @deprecated In feature code use `Hint` (`@kortix/ui/hint`). `Tooltip` is the primitive `Hint` builds on. */
function Tooltip({
  open,
  defaultOpen,
  onOpenChange,
  delayDuration,
  disableHoverableContent,
  children,
}: TooltipProps) {
  const inherited = React.useContext(TooltipDelayContext);
  return (
    <TooltipPrimitive.Root
      open={open}
      defaultOpen={defaultOpen}
      onOpenChange={onOpenChange ? (next) => onOpenChange(next) : undefined}
      disableHoverablePopup={disableHoverableContent}
    >
      <TooltipDelayContext.Provider value={delayDuration ?? inherited}>
        {children}
      </TooltipDelayContext.Provider>
    </TooltipPrimitive.Root>
  );
}

const TooltipTrigger = React.forwardRef<
  HTMLButtonElement,
  React.ComponentPropsWithoutRef<'button'> & { asChild?: boolean }
>(({ asChild, children, ...props }, ref) => {
  const delay = React.useContext(TooltipDelayContext);
  const slot = asChildRender(asChild, children);
  return (
    <TooltipPrimitive.Trigger
      ref={ref}
      delay={delay ?? TOOLTIP_OPEN_DELAY}
      {...props}
      render={stateRender('button', tooltipState, slot.render)}
    >
      {slot.children}
    </TooltipPrimitive.Trigger>
  );
});
TooltipTrigger.displayName = 'TooltipTrigger';

/** @deprecated In feature code use `Hint` (`@kortix/ui/hint`). */
const TooltipContent = React.forwardRef<
  HTMLDivElement,
  React.ComponentPropsWithoutRef<'div'> &
    LegacyPositionProps & { asChild?: boolean; forceMount?: true }
>(({ className, sideOffset = 4, asChild, forceMount, children, ...rest }, ref) => {
  const { positioner, rest: props } = splitPosition({ sideOffset, ...rest });
  const slot = asChildRender(asChild, children);
  return (
    <TooltipPortal keepMounted={forceMount}>
      {/* Above every dialog level (`dialogContentZ` is 9999 + 20 per nested dialog): a tooltip
          inside a nested dialog drew under it at 9999. */}
      <TooltipPrimitive.Positioner {...positioner} {...FLOATING_LAYER_ATTR} className="z-[100000]">
        <TooltipPrimitive.Popup
          ref={ref}
          data-slot="tooltip-content"
          // No enter/exit animation, the same as the dropdown, select and popover
          // panels: the tooltip paints on the frame it mounts and unmounts on the
          // frame it closes. The hover delay lives on `TooltipProvider`, not here.
          className={cn(
            'bg-foreground text-background ring-foreground/5 overflow-hidden rounded-md p-1 px-2 text-[length:var(--text-xs,0.8125rem)] ring-[1px]',
            className,
          )}
          {...props}
          render={stateRender('div', tooltipState, slot.render)}
        >
          {slot.children}
        </TooltipPrimitive.Popup>
      </TooltipPrimitive.Positioner>
    </TooltipPortal>
  );
});
TooltipContent.displayName = 'TooltipContent';

export { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger };
