'use client';

import { cva, type VariantProps } from 'class-variance-authority';
import * as React from 'react';

import { Button } from './button';
import { Input, InputProps, inputSurfaceClasses, inputTransitionClasses } from './input';
import { Textarea, type AutosizeTextAreaProps } from './textarea';
import { Close } from '../icons/close';
import { cn } from '../lib/utils';
import { useUiStrings } from '../providers/ui-provider';

// An InputGroup holds a field with its addons, buttons and text. The surface and the
// focus ring are `Input`'s (`inputSurfaceClasses`), so a group and a bare field look the same.
function InputGroup({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="input-group"
      role="group"
      className={cn(
        'group/input-group relative flex h-8 w-full min-w-0 items-center outline-none',
        inputSurfaceClasses,
        inputTransitionClasses,
        'has-[>[data-align=block-end]]:h-auto has-[>[data-align=block-end]]:flex-col has-[>[data-align=block-start]]:h-auto has-[>[data-align=block-start]]:flex-col has-[>textarea]:h-auto',
        'has-disabled:[&:not(:has([popover]_:disabled))]:opacity-50',
        // Input's focus ring, drawn on the group so the add-ons sit inside it.
        'has-[[data-slot=input-group-control]:focus]:[&:not(:has([popover]_[data-slot=input-group-control]:focus))]:border-ring has-[[data-slot=input-group-control]:focus]:[&:not(:has([popover]_[data-slot=input-group-control]:focus))]:ring-3 has-[[data-slot=input-group-control]:focus]:[&:not(:has([popover]_[data-slot=input-group-control]:focus))]:ring-ring/15',
        'has-[[data-slot][aria-invalid=true]]:[&:not(:has([popover]_[data-slot][aria-invalid=true]))]:border-destructive has-[[data-slot][aria-invalid=true]]:[&:not(:has([popover]_[data-slot][aria-invalid=true]))]:ring-3 has-[[data-slot][aria-invalid=true]]:[&:not(:has([popover]_[data-slot][aria-invalid=true]))]:ring-destructive/20 dark:has-[[data-slot][aria-invalid=true]]:[&:not(:has([popover]_[data-slot][aria-invalid=true]))]:ring-destructive/40',
        'has-[>[data-align=block-end]]:[&>input]:pt-3 has-[>[data-align=block-start]]:[&>input]:pb-3 has-[>[data-align=inline-end]]:[&>input]:pr-1.5 has-[>[data-align=inline-start]]:[&>input]:pl-1.5',
        className,
      )}
      {...props}
    />
  );
}

const inputGroupAddonVariants = cva(
  "text-muted-foreground flex h-auto cursor-text items-center justify-center gap-2 py-1.5 text-sm font-medium select-none group-data-[disabled=true]/input-group:opacity-50 [&>kbd]:rounded-sm [&>svg:not([class*='size-'])]:size-4",
  {
    variants: {
      align: {
        'inline-start': 'order-first pl-2 has-[>button]:ml-[-0.3rem] has-[>kbd]:ml-[-0.15rem]',
        'inline-end': 'order-last pr-2 has-[>button]:mr-[-0.3rem] has-[>kbd]:mr-[-0.15rem]',
        'block-start':
          'order-first w-full justify-start px-2.5 pt-2 group-has-[>input]/input-group:pt-2 [.border-b]:pb-2',
        'block-end':
          'order-last w-full justify-start px-2.5 pb-2 group-has-[>input]/input-group:pb-2 [.border-t]:pt-2',
      },
    },
    defaultVariants: {
      align: 'inline-start',
    },
  },
);

function InputGroupAddon({
  className,
  align = 'inline-start',
  ...props
}: React.ComponentProps<'div'> & VariantProps<typeof inputGroupAddonVariants>) {
  return (
    <div
      role="group"
      data-slot="input-group-addon"
      data-align={align}
      className={cn(inputGroupAddonVariants({ align }), className)}
      onClick={(e) => {
        if ((e.target as HTMLElement).closest('button')) {
          return;
        }
        e.currentTarget.parentElement?.querySelector<HTMLElement>('input, textarea')?.focus();
      }}
      {...props}
    />
  );
}

const inputGroupButtonVariants = cva('flex items-center gap-2 text-sm shadow-none', {
  variants: {
    size: {
      xs: "h-6 gap-1 rounded-md px-1.5 [&>svg:not([class*='size-'])]:size-3.5",
      sm: '',
      'icon-xs': 'size-6 rounded-md p-0 has-[>svg]:p-0',
      'icon-sm': 'size-8 p-0 has-[>svg]:p-0',
    },
  },
  defaultVariants: {
    size: 'xs',
  },
});

function InputGroupButton({
  className,
  type = 'button',
  variant = 'ghost',
  size = 'xs',
  ...props
}: Omit<React.ComponentProps<typeof Button>, 'size'> &
  VariantProps<typeof inputGroupButtonVariants>) {
  return (
    <Button
      type={type}
      data-size={size}
      variant={variant}
      className={cn(inputGroupButtonVariants({ size }), className)}
      {...props}
    />
  );
}

function InputGroupText({ className, ...props }: React.ComponentProps<'span'>) {
  return (
    <span
      className={cn(
        "text-muted-foreground flex items-center gap-2 text-sm [&_svg]:pointer-events-none [&_svg:not([class*='size-'])]:size-4",
        className,
      )}
      {...props}
    />
  );
}

function InputGroupInput({ className, ...props }: InputProps) {
  return (
    <Input
      data-slot="input-group-control"
      className={cn(
        'flex-1 rounded-none border-0 bg-transparent shadow-none ring-0 focus:ring-0 focus-visible:ring-0 disabled:bg-transparent aria-invalid:ring-0 dark:bg-transparent dark:disabled:bg-transparent',
        className,
      )}
      {...props}
    />
  );
}

function InputGroupTextarea({ className, ...props }: AutosizeTextAreaProps) {
  return (
    <Textarea
      data-slot="input-group-control"
      className={cn(
        'flex-1 resize-none rounded-none border-0 bg-transparent py-2 shadow-none ring-0 focus:ring-0 focus-visible:ring-0 disabled:bg-transparent aria-invalid:ring-0 dark:bg-transparent dark:disabled:bg-transparent',
        className,
      )}
      {...props}
    />
  );
}

function InputGroupSearch({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div data-slot="input-group-search" className={cn('relative w-full', className)} {...props} />
  );
}

function InputGroupSearchIcon({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="input-group-search-icon"
      aria-hidden="true"
      className={cn(
        'text-muted-foreground pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 [&_svg:not([class*="size-"])]:size-4',
        className,
      )}
      {...props}
    />
  );
}

function InputGroupSearchInput({
  className,
  variant = 'transparent',
  size = 'sm',
  ...props
}: InputProps) {
  return (
    <Input
      data-slot="input-group-search-control"
      variant={variant}
      size={size}
      className={cn('peer placeholder:text-muted-foreground pl-9', className)}
      {...props}
    />
  );
}

function InputGroupSearchClear({
  className,
  variant = 'ghost',
  size = 'icon',
  ...props
}: Omit<React.ComponentProps<typeof Button>, 'children'>) {
  const { clear } = useUiStrings();
  return (
    <Button
      type="button"
      variant={variant}
      size={size}
      aria-label={clear}
      data-slot="input-group-search-clear"
      className={cn(
        // InputGroupButton's `icon-xs`: 22px, the radius less 3px.
        'absolute inset-y-0 right-2 my-auto size-6 rounded-md opacity-0 peer-focus:opacity-100 focus-visible:opacity-100',
        className,
      )}
      {...props}
    >
      <Close className="text-muted-foreground size-4" />
    </Button>
  );
}

export {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  InputGroupText,
  InputGroupTextarea,
  InputGroupSearch,
  InputGroupSearchClear,
  InputGroupSearchIcon,
  InputGroupSearchInput,
};
