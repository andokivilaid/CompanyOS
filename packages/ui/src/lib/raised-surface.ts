/**
 * A surface that floats a little over the page (the main chat inputs, the
 * review bar): the popover fill, a 1px ring in place of the border, and a small
 * shadow even on all sides. Dark only strengthens the ring and the shadow, which
 * the near-black page would hide.
 */
export const RAISED_SURFACE_CLASS =
  'bg-popover border-transparent ring-1 ring-border/60 shadow-xs dark:ring-foreground/15 dark:shadow-[0_0_4px_rgb(0_0_0/0.4)]';
