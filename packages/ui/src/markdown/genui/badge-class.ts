import { cn } from '../../lib/utils';

// An informational chip: the hue is the /15 tint, the label stays ink (color.md D5).
export const BADGE_TONE = { neutral: 'neutral', good: 'success', warn: 'warning', bad: 'destructive' } as const;
export type BadgeTone = (typeof BADGE_TONE)[keyof typeof BADGE_TONE];

export const badgeTone = (tone: unknown): BadgeTone => BADGE_TONE[(tone ?? 'neutral') as keyof typeof BADGE_TONE] ?? 'neutral';

// The tone paints the /15 tint; the 12px label stays ink, as GenuiCallout does (D5): an accent never paints text.
const BADGE_CLASS: Record<BadgeTone, string> = {
  neutral: 'bg-muted text-foreground',
  success: 'bg-kortix-green/15 text-foreground',
  warning: 'bg-kortix-orange/15 text-foreground',
  destructive: 'bg-kortix-red/15 text-foreground',
};

/** The badge's classes, for a host chip that must look exactly like a genui badge. */
export const genuiBadgeClass = (tone: BadgeTone) =>
  cn('inline-flex w-fit items-center rounded-lg px-2 py-0.5 text-xs font-medium whitespace-nowrap', BADGE_CLASS[tone]);
