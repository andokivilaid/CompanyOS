import * as React from 'react';

import { cn } from '../lib/utils';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
  useInTooltipGroup,
} from './tooltip';

export type HintProps = {
  label?: React.ReactNode;
  children?: React.ReactNode;
  side?: 'top' | 'right' | 'bottom' | 'left';
  align?: 'start' | 'center' | 'end';
  sideOffset?: number;
  alignOffset?: number;
  className?: string;
  content?: React.ReactNode;
  /** False: the hint stays on `side` even when it does not fit there (a rail, where a flip would cover the next item). */
  avoidCollisions?: boolean;
  /**
   * Why the button under this hint does nothing right now ("Nothing to download yet"). The button looks
   * disabled and takes no press, but hover and focus still reach it, so the hint can say why. Null: it works.
   */
  disabledReason?: string | null;
} & React.ComponentProps<typeof Tooltip>;

const blockPress = (event: React.SyntheticEvent) => {
  event.preventDefault();
  event.stopPropagation();
};

/** The same button, off but reachable: a truly disabled one takes no hover and no focus. */
function reachable(children: React.ReactNode): React.ReactNode {
  if (!React.isValidElement<React.ComponentProps<'button'>>(children)) return children;
  return React.cloneElement(children, {
    disabled: false,
    'aria-disabled': true,
    onClick: blockPress,
    className: cn(children.props.className, 'cursor-default opacity-50 active:scale-100'), // cursor-default: a disabled control keeps the default cursor.
  });
}

const Hint = ({
  label,
  children,
  className,
  side = 'right',
  align = 'center',
  sideOffset = 10,
  alignOffset = 10,
  content,
  avoidCollisions,
  disabledReason,
  ...props
}: HintProps) => {
  const tooltip = (
    <Tooltip {...props}>
      <TooltipTrigger asChild>{disabledReason ? reachable(children) : children}</TooltipTrigger>
      <TooltipContent
        side={side}
        align={align}
        sideOffset={sideOffset}
        alignOffset={alignOffset}
        avoidCollisions={avoidCollisions}
        className={className}
      >
        {disabledReason || label || content}
      </TooltipContent>
    </Tooltip>
  );
  // Join the nearest provider's delay group, so that once one hint is open the
  // next one opens with no delay. A provider of its own would make every hint a
  // group of one and wait the full delay each time. Outside any provider (SSR
  // tests, a host without the app shell) the hint brings its own.
  return useInTooltipGroup() ? tooltip : <TooltipProvider>{tooltip}</TooltipProvider>;
};

export { Hint };
export default Hint;
