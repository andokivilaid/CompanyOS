// This file must import the `react` module namespace rather than rely on the
// ambient UMD `React` global: two `@types/react` copies are in this program, and
// the UMD global binds to the older one. The explicit import pins every
// `React.*` type here to the copy the JSX checker uses.
import { cva, type VariantProps } from 'class-variance-authority';
import * as React from 'react';

import { Slot } from '../lib/base-ui-compat';
import { Separator } from './separator';
import { cn } from '../lib/utils';

// A ButtonGroup's members touch, the corners between them are square, and neighbours
// share one border. "First" and "last" skip the focus-guard spans Base UI inserts beside
// an open menu or popover trigger (`data-base-ui-focus-guard`). Counted as members,
// they made an open trigger lose its outer corners.
const buttonGroupVariants = cva(
  "group/button-group flex w-fit items-stretch *:focus-visible:relative *:focus-visible:z-10 has-[>[data-slot=button-group]]:gap-2 has-[select[aria-hidden=true]:last-child]:[&>[data-slot=select-trigger]:last-of-type]:rounded-r-lg [&>[data-slot=select-trigger]:not([class*='w-'])]:w-fit [&>input]:flex-1",
  {
    variants: {
      orientation: {
        horizontal:
          '[&>:not([data-base-ui-focus-guard])~*]:rounded-l-none [&>:not([data-base-ui-focus-guard])~*]:border-l-0 [&>*:has(~:not([data-base-ui-focus-guard]))]:rounded-r-none [&>[data-slot]:not(:has(~[data-slot]))]:rounded-r-lg!',
        vertical:
          'flex-col [&>:not([data-base-ui-focus-guard])~*]:rounded-t-none [&>:not([data-base-ui-focus-guard])~*]:border-t-0 [&>*:has(~:not([data-base-ui-focus-guard]))]:rounded-b-none [&>[data-slot]:not(:has(~[data-slot]))]:rounded-b-lg!',
      },
    },
    defaultVariants: {
      orientation: 'horizontal',
    },
  },
);

function ButtonGroup({
  className,
  orientation,
  ...props
}: React.ComponentProps<'div'> & VariantProps<typeof buttonGroupVariants>) {
  return (
    <div
      role="group"
      data-slot="button-group"
      data-orientation={orientation}
      className={cn(buttonGroupVariants({ orientation }), className)}
      {...props}
    />
  );
}

function ButtonGroupText({
  className,
  asChild = false,
  ...props
}: React.ComponentProps<'div'> & {
  asChild?: boolean;
}) {
  const Comp = asChild ? Slot : 'div';

  return (
    <Comp
      className={cn(
        "bg-muted flex items-center gap-2 rounded-lg border px-2.5 text-sm font-medium [&_svg]:pointer-events-none [&_svg:not([class*='size-'])]:size-4",
        className,
      )}
      {...props}
    />
  );
}

function ButtonGroupSeparator({
  className,
  orientation = 'vertical',
  ...props
}: React.ComponentProps<typeof Separator>) {
  return (
    <Separator
      data-slot="button-group-separator"
      orientation={orientation}
      className={cn(
        'bg-input relative self-stretch data-[orientation=horizontal]:mx-px data-[orientation=horizontal]:w-auto data-[orientation=vertical]:my-px data-[orientation=vertical]:h-auto',
        className,
      )}
      {...props}
    />
  );
}

export { ButtonGroup, ButtonGroupSeparator, ButtonGroupText, buttonGroupVariants };
