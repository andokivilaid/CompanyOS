import { cn } from '../lib/utils';
import * as React from 'react';

/**
 * The one field surface every text input on the web shares — `Input`,
 * `InputGroup`, `Textarea`, and the search field all read these, so a field
 * looks the same on a white page, a gray card, or inside a modal.
 *
 * `bg-popover` is the top surface in both themes (white / #141414), so the well
 * lifts off any substrate instead of sinking into a `bg-card` panel the way the
 * old `bg-input` fill did. The corner is `rounded-lg`, the radius of `Button`. The focus
 * ring is a `ring` border plus a 3px halo at 15%.
 */
const inputSurfaceClasses = 'bg-popover border-border rounded-lg border';
const inputFocusClasses = 'focus:border-ring focus:ring-ring/15 focus:ring-3 focus:outline-none';
const inputInvalidClasses =
  'aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40 aria-invalid:motion-safe:animate-shake';
/** Border and halo change on every focus move, so they swap fast and never move layout. */
const inputTransitionClasses =
  'transition-[border-color,box-shadow] duration-(--duration-fast) ease-out motion-reduce:transition-none';

export type InputProps = Omit<React.ComponentProps<'input'>, 'size'> & {
  /**
   * @deprecated Every input renders the same surface. Kept so existing
   * callers compile; the value is ignored.
   */
  variant?: 'default' | 'secondary' | 'transparent' | 'popover';
  /** The heights of `Button` under the same names: `sm` 29px (the default), `md` 33px, `lg` 37px; `xl` 40px and `2xl` 44px for auth and marketing. */
  size?: 'sm' | 'md' | 'lg' | 'xl' | '2xl';
};

function Input({ className, type, variant: _variant, size = 'sm', ...props }: InputProps) {
  return (
    <input
      type={type}
      data-slot="input"
      className={cn(
        inputSurfaceClasses,
        inputFocusClasses,
        inputInvalidClasses,
        inputTransitionClasses,
        'text-foreground file:text-foreground placeholder:text-muted-foreground selection:bg-primary selection:text-primary-foreground flex h-10 w-full min-w-0 px-3 py-1 text-base md:text-sm file:inline-flex file:h-7 file:border-0 file:bg-transparent file:text-sm file:font-medium disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50',
        type === 'search' &&
          '[&::-webkit-search-cancel-button]:appearance-none [&::-webkit-search-decoration]:appearance-none [&::-webkit-search-results-button]:appearance-none [&::-webkit-search-results-decoration]:appearance-none',
        type === 'file' &&
          'text-muted-foreground file:border-border file:text-foreground p-0 pr-3 italic file:me-3 file:h-full file:border-0 file:border-r file:border-solid file:bg-transparent file:px-3 file:text-sm file:font-medium file:not-italic',
        // 16px on a phone (no zoom on focus), 14px from `md` up.
        size === 'sm' && 'h-8',
        size === 'md' && 'h-9',
        size === 'lg' && 'h-10',
        size === 'xl' && 'h-11',
        size === '2xl' && 'h-12 md:text-base',
        className,
      )}
      {...props}
    />
  );
}

export {
  Input,
  inputFocusClasses,
  inputInvalidClasses,
  inputSurfaceClasses,
  inputTransitionClasses,
};
