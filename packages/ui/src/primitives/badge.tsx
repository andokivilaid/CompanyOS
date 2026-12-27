import { Slot } from '../lib/base-ui-compat';
import { cva, type VariantProps } from 'class-variance-authority';
import * as React from 'react';

import { cn } from '../lib/utils';

// No border on any variant: a badge is a tinted fill only.
const badgeVariants = cva(
  'inline-flex shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-md px-1.5 py-[0.1rem] font-mono text-[0.8rem] font-medium tracking-tight [overflow-wrap:anywhere] has-[>svg]:gap-0.5 has-[>[data-slot=status-dot]]:gap-1 [&>svg]:block [&>svg]:!size-[0.75em] [&>svg]:shrink-0 [&>svg]:pointer-events-none [&>[data-slot=status-dot]]:shrink-0 [&>[data-slot=status-dot]]:!size-[0.45em] uppercase',
  {
    variants: {
      variant: {
        solid: 'bg-foreground/15 text-foreground',
        default: 'bg-foreground/10 text-foreground',
        secondary:
          'bg-secondary/80 text-secondary-foreground normal-case',
        accent: 'bg-foreground/5 text-foreground',
        destructive: 'bg-destructive/10 text-destructive',
        success:
          'bg-kortix-green/15 text-foreground [&>svg]:text-kortix-green',
        badgeSuccess:
          'bg-kortix-green/15 text-foreground [&>svg]:text-kortix-green',
        update:
          'bg-kortix-orange/15 text-foreground [&>svg]:text-kortix-orange',
        kortix: 'bg-foreground/10 text-foreground',
        warning:
          'bg-kortix-orange/15 text-foreground [&>svg]:text-kortix-orange',
        outline: 'bg-foreground/5 text-foreground normal-case',
        new: 'bg-primary/10 text-primary',
        beta: 'bg-primary/10 text-primary',
        highlight: 'bg-primary/10 text-primary',
        info: 'bg-kortix-blue/15 text-foreground normal-case [&>svg]:text-kortix-blue',
        muted: 'bg-muted/50 text-muted-foreground normal-case',
        transparent: 'bg-transparent text-foreground normal-case',
        // The owner tier of the role badge hierarchy (decisions.md, R1).
        royal: 'bg-kortix-purple/15 text-foreground normal-case',
      },
      size: {
        default: 'px-1.5',
        sm: '',
        xs: '',
        tabular: 'min-w-5 gap-0 px-1 tabular-nums tracking-normal',
      },
    },
    defaultVariants: {
      variant: 'default',
      size: 'xs',
    },
  },
);

function Badge({
  className,
  variant = 'solid',
  size,
  asChild = false,
  ...props
}: React.ComponentProps<'span'> &
  VariantProps<typeof badgeVariants> & { asChild?: boolean }) {
  const Comp = asChild ? Slot : 'span';

  return (
    <Comp
      data-slot="badge"
      className={cn(badgeVariants({ variant, size }), className)}
      {...props}
    />
  );
}

export { Badge, badgeVariants };
